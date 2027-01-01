/**
 * Notebook Clipper - service worker.
 *
 * Owns the context menu, on-demand script injection, and the message relay
 * between the source page, the side panel, and NotebookLM.
 */
const LOG = '[NotebookClipper]';
const MENU_ID = 'notebook-clipper-send';
const NOTEBOOKLM_ORIGIN = 'https://notebooklm.google.com';
const TAB_LOAD_TIMEOUT_MS = 30000;
const NOTEBOOK_ID = /^[A-Za-z0-9_-]+$/;

/**
 * Content extracted but not yet collected by a side panel, by window ID. The
 * panel opens after extraction finishes, so it asks for this on load rather than
 * relying on a broadcast that may have no listener yet.
 */
const pendingContent = new Map();

chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((err) => console.error(LOG, 'could not set the panel behaviour', err));

function createMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: 'Send to NotebookLM',
      contexts: ['page', 'selection'],
    });
  });
}

chrome.runtime.onInstalled.addListener(createMenu);
chrome.runtime.onStartup.addListener(createMenu);

/** Broadcasts to the side panel, tolerating the panel not being open yet. */
function notifySidebar(message) {
  return chrome.runtime.sendMessage(message).catch(() => {
    /* no receiver: the panel picks the content up via GET_PENDING_CONTENT */
  });
}

/** Offers content to its window's panel and holds it until one takes it. */
async function deliver(windowId, content) {
  pendingContent.set(windowId, content);
  const reply = await notifySidebar({ type: 'CONTENT_READY', windowId, payload: content });
  if (reply && reply.received && pendingContent.get(windowId) === content) {
    pendingContent.delete(windowId);
  }
}

/* ------------------------------------------------------------- extraction */

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  try {
    if (info.menuItemId !== MENU_ID || !tab || tab.id === undefined) return;

    // Opening the panel must happen while the user gesture is still live.
    await chrome.sidePanel.open({ tabId: tab.id });

    const target = { tabId: tab.id };
    if (info.frameId) target.frameIds = [info.frameId];

    await chrome.scripting.executeScript({ target, files: ['lib/turndown.js'] });
    const [injection] = await chrome.scripting.executeScript({
      target,
      files: ['content/extractor.js'],
    });

    const result = injection && injection.result;
    if (!result || result.error) {
      deliver(tab.windowId, {
        error: (result && result.error) || 'Could not extract content from this page.',
      });
    } else {
      deliver(tab.windowId, result);
    }
  } catch (err) {
    console.error(LOG, 'context menu handler failed', err);
    const reason = err && err.message ? err.message : String(err);
    deliver(tab.windowId, {
      error: info.frameId
        ? 'Could not read that frame, often because it comes from another site. ' +
          'Open the frame in its own tab and clip it there.'
        : `Extraction failed: ${reason}`,
    });
  }
});

/* -------------------------------------------------------------- injection */

/**
 * Resolves with the tab once it reports status "complete". Listens first and then
 * reads the tab, so a load that finished in between is not missed.
 */
function waitForTabLoad(tabId) {
  return new Promise((resolve, reject) => {
    const finish = (settle, value) => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      settle(value);
    };
    const timer = setTimeout(
      () => finish(reject, new Error('Timed out waiting for the NotebookLM tab to load.')),
      TAB_LOAD_TIMEOUT_MS
    );
    const check = () =>
      chrome.tabs.get(tabId).then(
        (tab) => {
          if (tab.status === 'complete' && !tab.pendingUrl) finish(resolve, tab);
        },
        (err) => finish(reject, err)
      );

    function listener(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === 'complete') check();
    }

    chrome.tabs.onUpdated.addListener(listener);
    check();
  });
}

/** Focuses a tab already on the notebook, or opens one. Other tabs are left alone. */
async function openNotebookTab(notebookId) {
  if (!NOTEBOOK_ID.test(notebookId)) {
    throw new Error('That notebook ID is not valid. Remove the notebook and add it again.');
  }

  const url = `${NOTEBOOKLM_ORIGIN}/notebook/${notebookId}`;
  const tabs = await chrome.tabs.query({ url: `${NOTEBOOKLM_ORIGIN}/*` });
  let tab = tabs.find(
    (other) => ((other.url || '').match(/\/notebook\/([^/?#]+)/) || [])[1] === notebookId
  );

  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    tab = await chrome.tabs.create({ url, active: true });
  }

  // Without a host permission for where it ended up, the tab has no url here.
  const loaded = await waitForTabLoad(tab.id);
  if (!(loaded.url || '').startsWith(`${NOTEBOOKLM_ORIGIN}/`)) {
    throw new Error('Sign in to NotebookLM in this Chrome profile, then send again.');
  }

  return tab.id;
}

/**
 * Places the payload on the injected world's global. executeScript only accepts
 * `args` with `func`, so the payload cannot ride along with the file itself.
 */
function seedPayload(payload) {
  window.__notebookClipperPayload = payload;
}

/**
 * The injector reads the payload as it starts, so each seed must be followed by
 * its own run before the next seed.
 */
let injections = Promise.resolve();

async function injectNotebookLM(payload) {
  const tabId = await openNotebookTab(payload.notebookId);
  const target = { tabId };

  const run = injections.then(async () => {
    await chrome.scripting.executeScript({ target, func: seedPayload, args: [payload] });
    await chrome.scripting.executeScript({ target, files: ['content/notebooklm.js'] });
  });
  injections = run.catch(() => {});
  await run;
}

/* --------------------------------------------------------------- messages */

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  try {
    if (!message || typeof message.type !== 'string') return false;

    if (message.type === 'GET_PENDING_CONTENT') {
      sendResponse({ payload: pendingContent.get(message.windowId) || null });
      pendingContent.delete(message.windowId);
      return false;
    }

    if (message.type === 'INJECT_NOTEBOOKLM') {
      injectNotebookLM(message.payload).catch((err) => {
        console.error(LOG, 'injection failed', err);
        notifySidebar({
          type: 'INJECT_RESULT',
          success: false,
          error: err && err.message ? err.message : String(err),
          clipId: message.payload && message.payload.clipId,
        });
      });
      return false;
    }

    if (message.type === 'NOTEBOOKLM_RESULT') {
      notifySidebar({
        type: 'INJECT_RESULT',
        success: message.success,
        error: message.error || null,
        clipId: message.clipId,
        truncated: message.truncated,
      });
      return false;
    }
  } catch (err) {
    console.error(LOG, 'background message handler failed', err);
  }
  return false;
});
