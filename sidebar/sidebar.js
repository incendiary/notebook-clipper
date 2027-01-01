/**
 * Notebook Clipper - side panel UI.
 *
 * Two views: Configure (notebook management) and Send (review and dispatch the
 * extracted markdown). State lives in chrome.storage.sync.
 */
const LOG = '[NotebookClipper]';
const PREVIEW_CHARS = 500;
const TITLE_CHARS = 80;
// Longer than the tab load and every injector step put together.
const SEND_TIMEOUT_MS = 120000;
const NOTEBOOK_ID = /^[A-Za-z0-9_-]+$/;

const el = (id) => document.getElementById(id);

const state = {
  notebooks: [],
  defaultNotebookId: '',
  content: null,
  windowId: undefined,
  /** Ties a result to the send it answers; null once another clip is shown. */
  clipId: null,
  /** Title and timeout of each send by clip ID, so a late failure can name its clip. */
  sent: new Map(),
};

/* ---------------------------------------------------------------- storage */

async function loadState() {
  const stored = await chrome.storage.sync.get({ notebooks: [], defaultNotebookId: '' });
  state.notebooks = Array.isArray(stored.notebooks) ? stored.notebooks : [];
  state.defaultNotebookId = stored.defaultNotebookId || '';
}

/** Writes to storage and only then updates the panel. Resolves false on failure. */
async function saveState(notebooks, defaultNotebookId) {
  try {
    await chrome.storage.sync.set({ notebooks, defaultNotebookId });
  } catch (err) {
    console.error(LOG, 'save failed', err);
    toast(`Could not save: ${err && err.message ? err.message : String(err)}`);
    return false;
  }
  state.notebooks = notebooks;
  state.defaultNotebookId = defaultNotebookId;
  return true;
}

/* ------------------------------------------------------------------- util */

function toast(message) {
  const node = el('toast');
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    node.hidden = true;
  }, 2500);
}

function setStatus(message, kind) {
  const node = el('status');
  node.textContent = message;
  node.className = kind ? `status ${kind}` : 'status';
}

/** Accepts a bare ID or a full NotebookLM URL and returns the bare ID. */
function normaliseNotebookId(raw) {
  const value = (raw || '').trim();
  const match = value.match(/notebook\/([^/?#]+)/);
  return match ? match[1] : value;
}

function fillSelect(select, selectedId) {
  select.textContent = '';
  for (const notebook of state.notebooks) {
    const option = document.createElement('option');
    option.value = notebook.id;
    option.textContent = notebook.name;
    select.appendChild(option);
  }
  if (selectedId) select.value = selectedId;
}

/* --------------------------------------------------------- configure view */

function renderNotebooks() {
  const list = el('notebook-list');
  list.textContent = '';

  for (const notebook of state.notebooks) {
    const item = document.createElement('li');

    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = notebook.name;
    name.title = notebook.id;

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = 'Remove';
    remove.addEventListener('click', () => removeNotebook(notebook.id));

    item.append(name, remove);
    list.appendChild(item);
  }

  el('notebook-empty').hidden = state.notebooks.length > 0;
  el('back-to-clip').hidden = !state.content;

  const defaultSelect = el('default-notebook');
  fillSelect(defaultSelect, state.defaultNotebookId);
  if (!state.notebooks.some((n) => n.id === state.defaultNotebookId)) {
    state.defaultNotebookId = state.notebooks[0] ? state.notebooks[0].id : '';
    defaultSelect.value = state.defaultNotebookId;
  }
}

async function addNotebook(event) {
  event.preventDefault();
  const id = normaliseNotebookId(el('notebook-id').value);
  if (!id) {
    toast('Enter a notebook ID.');
    return;
  }
  if (!NOTEBOOK_ID.test(id)) {
    toast('That does not look like a notebook ID.');
    return;
  }

  // Another window's panel may have saved since this one last read.
  await loadState();
  if (state.notebooks.some((n) => n.id === id)) {
    renderNotebooks();
    toast('That notebook is already saved.');
    return;
  }

  const name = el('notebook-name').value.trim() || id;
  const notebooks = [...state.notebooks, { id, name }];
  if (!(await saveState(notebooks, state.defaultNotebookId || id))) return;

  el('notebook-name').value = '';
  el('notebook-id').value = '';
  renderNotebooks();
}

async function removeNotebook(id) {
  await loadState();
  const notebooks = state.notebooks.filter((n) => n.id !== id);
  let { defaultNotebookId } = state;
  if (defaultNotebookId === id) defaultNotebookId = notebooks[0] ? notebooks[0].id : '';

  if (!(await saveState(notebooks, defaultNotebookId))) return;
  renderNotebooks();
  if (state.content) refillPicker();
}

async function changeDefault(event) {
  const chosen = event.target.value;
  await loadState();
  await saveState(state.notebooks, chosen);
  renderNotebooks();
}

function setMode(mode) {
  const markdown = mode === 'markdown';
  el('mode-markdown').classList.toggle('active', markdown);
  el('mode-markdown').setAttribute('aria-pressed', String(markdown));
  el('mode-pdf').classList.toggle('active', false);
  el('mode-pdf').setAttribute('aria-pressed', 'false');
  if (!markdown) toast('PDF mode: coming soon');
}

/* -------------------------------------------------------------- send view */

function currentMarkdown() {
  const editor = el('markdown-editor');
  return editor.hidden ? state.content.markdown : editor.value;
}

function renderPreview() {
  const markdown = state.content.markdown;
  const head = markdown.slice(0, PREVIEW_CHARS);
  el('markdown-preview').textContent =
    markdown.length > PREVIEW_CHARS ? `${head}\n… (${markdown.length} chars total)` : markdown;
}

function showSendView(content) {
  state.content = content;
  state.clipId = null;
  el('send-button').disabled = false;

  const title = content.title || '(untitled)';
  el('send-title').textContent =
    title.length > TITLE_CHARS ? `${title.slice(0, TITLE_CHARS)}…` : title;
  el('send-title').title = title;
  el('send-url').textContent = content.sourceUrl || '';

  fillSelect(el('send-notebook'), state.defaultNotebookId);

  const editor = el('markdown-editor');
  editor.value = content.markdown;
  editor.hidden = true;
  el('markdown-preview').hidden = false;
  el('edit-button').textContent = 'Edit Markdown';
  renderPreview();

  setStatus('');
  el('view-config').hidden = true;
  el('view-send').hidden = false;
}

function showConfigView() {
  el('view-send').hidden = true;
  el('view-config').hidden = false;
  renderNotebooks();
}

/** Refreshes the clip's notebook picker, keeping the choice if it still exists. */
function refillPicker() {
  const picker = el('send-notebook');
  const chosen = state.notebooks.some((n) => n.id === picker.value)
    ? picker.value
    : state.defaultNotebookId;
  fillSelect(picker, chosen);
}

/** Returns to the current clip without resetting what has been edited. */
function backToClip(event) {
  event.preventDefault();
  refillPicker();
  el('view-config').hidden = true;
  el('view-send').hidden = false;
}

function toggleEditor() {
  const editor = el('markdown-editor');
  const preview = el('markdown-preview');

  if (editor.hidden) {
    editor.hidden = false;
    preview.hidden = true;
    el('edit-button').textContent = 'Done editing';
    editor.focus();
    return;
  }

  state.content.markdown = editor.value;
  editor.hidden = true;
  preview.hidden = false;
  el('edit-button').textContent = 'Edit Markdown';
  renderPreview();
}

function send() {
  if (state.notebooks.length === 0) {
    // The status line lives in the send view, which we are about to hide.
    showConfigView();
    toast('No notebook configured — add one in settings');
    el('add-notebook-form').scrollIntoView({ behavior: 'smooth', block: 'center' });
    el('notebook-id').focus();
    return;
  }

  const notebookId = el('send-notebook').value;
  if (!notebookId) {
    setStatus('Select a notebook first.', 'error');
    return;
  }

  const markdown = currentMarkdown();
  state.content.markdown = markdown;

  setStatus('Sending…', 'busy');
  el('send-button').disabled = true;

  const clipId = crypto.randomUUID();
  state.clipId = clipId;
  const timer = setTimeout(() => {
    const warning = 'No reply from NotebookLM. Check the notebook before sending again.';
    if (state.clipId !== clipId) {
      reportEarlier(clipId, warning);
      return;
    }
    el('send-button').disabled = false;
    setStatus(warning, 'error');
  }, SEND_TIMEOUT_MS);
  state.sent.set(clipId, { title: state.content.title || '(untitled)', timer });

  chrome.runtime
    .sendMessage({
      type: 'INJECT_NOTEBOOKLM',
      payload: { clipId, notebookId, title: state.content.title, markdown },
    })
    .catch((err) => handleInjectResult({ clipId, success: false, error: err.message }));
}

/** Adds to a list of its own, so the current clip's status cannot overwrite it. */
function reportEarlier(clipId, problem) {
  const line = document.createElement('div');
  line.textContent = `“${state.sent.get(clipId).title}”: ${problem}`;
  el('earlier').appendChild(line);
}

function handleInjectResult(message) {
  const sent = state.sent.get(message.clipId);
  if (!sent) return;
  clearTimeout(sent.timer);

  if (state.clipId !== message.clipId) {
    // A success for an earlier clip stays quiet; it must not look like this one's.
    if (!message.success) {
      reportEarlier(message.clipId, `was not added: ${message.error || 'Injection failed.'}`);
    }
    return;
  }
  el('send-button').disabled = false;
  if (message.success) {
    const note = message.truncated ? ' Text over the 500,000 character limit was cut.' : '';
    setStatus(`Success — source added to NotebookLM.${note}`, 'success');
  } else {
    setStatus(message.error || 'Injection failed.', 'error');
  }
}

/* --------------------------------------------------------------- messages */

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  try {
    if (!message || typeof message.type !== 'string') return;

    if (message.type === 'CONTENT_READY') {
      // Each window has its own panel. Replying tells the worker this one took it.
      if (message.windowId !== state.windowId) return;
      sendResponse({ received: true });
      if (message.payload && message.payload.error) {
        showConfigView();
        toast(message.payload.error);
        return;
      }
      showSendView(message.payload);
      return;
    }

    if (message.type === 'INJECT_RESULT') {
      handleInjectResult(message);
    }
  } catch (err) {
    console.error(LOG, 'sidebar message handler failed', err);
  }
});

/* ------------------------------------------------------------------- init */

async function init() {
  try {
    await loadState();
    renderNotebooks();

    el('add-notebook-form').addEventListener('submit', addNotebook);
    el('default-notebook').addEventListener('change', changeDefault);
    el('mode-markdown').addEventListener('click', () => setMode('markdown'));
    el('mode-pdf').addEventListener('click', () => setMode('pdf'));
    el('send-button').addEventListener('click', send);
    el('edit-button').addEventListener('click', toggleEditor);
    el('back-to-config').addEventListener('click', (event) => {
      event.preventDefault();
      showConfigView();
    });
    el('back-to-clip').addEventListener('click', backToClip);

    // The panel usually opens after the extraction has already finished, so ask
    // the service worker for any content it is holding for us.
    state.windowId = (await chrome.windows.getCurrent()).id;
    const pending = await chrome.runtime.sendMessage({
      type: 'GET_PENDING_CONTENT',
      windowId: state.windowId,
    });
    if (pending && pending.payload) {
      if (pending.payload.error) {
        toast(pending.payload.error);
      } else {
        showSendView(pending.payload);
      }
    }
  } catch (err) {
    console.error(LOG, 'sidebar init failed', err);
  }
}

init();
