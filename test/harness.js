/**
 * Runs the real extension files against a jsdom page or a bare VM context with
 * mock `chrome` objects. No browser and no network.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
/** Copies a value out of another realm so that deepStrictEqual can compare it. */
const plain = (value) => JSON.parse(JSON.stringify(value));

/* -------------------------------------------------------------- extractor */

function extract(body, { select, url = 'https://wiki.test/docs/page' } = {}) {
  const { window } = new JSDOM(`<!doctype html><title>T</title><body>${body}`, {
    url,
    runScripts: 'outside-only',
  });
  window.eval(read('lib/turndown.js'));
  if (select) {
    const range = window.document.createRange();
    select(window.document, range);
    window.getSelection().addRange(range);
  }
  return window.eval(read('content/extractor.js'));
}

/* --------------------------------------------------------------- injector */

const PICKER =
  '<div role="dialog" id="picker" data-off><button id="copied">Copied text</button></div>';
const PASTE =
  '<div role="dialog" id="paste" data-off><input type="text" id="title">' +
  '<textarea id="body"></textarea><button id="insert">Insert</button></div>';
const NOTEBOOK_PAGE = `<h2>Sources</h2><button id="add">Add source</button>${PICKER}${PASTE}`;

/**
 * Runs content/notebooklm.js on a virtual clock and resolves with the message it
 * reports. Elements inside `[data-off]` count as invisible. `wire` overrides the
 * click behaviour of the mock page.
 */
function inject({ payload = {}, page = NOTEBOOK_PAGE, url, wire, before } = {}) {
  const { window } = new JSDOM(`<!doctype html><body>${page}`, {
    url: url || 'https://notebooklm.google.com/notebook/nb-1',
    runScripts: 'outside-only',
  });
  const $ = (id) => window.document.getElementById(id);
  const show = (id) => $(id).removeAttribute('data-off');
  const hide = (id) => $(id).setAttribute('data-off', '');
  const clicks = [];
  let inserted = null;

  let now = 0;
  window.Date.now = () => now;
  window.setTimeout = (fn, ms) =>
    setImmediate(() => {
      now += ms;
      fn();
    });
  window.Element.prototype.getClientRects = function rects() {
    return this.closest('[data-off]') ? [] : [1];
  };
  window.Element.prototype.scrollIntoView = () => {};
  window.PointerEvent = window.MouseEvent;
  window.console.error = () => {};
  window.document.addEventListener('click', (event) => clicks.push(event.target.id));

  const handlers = {
    add: () => show('picker'),
    copied: () => {
      hide('picker');
      show('paste');
    },
    insert: () => hide('paste'),
    ...(wire && wire({ window, $, show, hide })),
  };
  for (const [id, handler] of Object.entries(handlers)) {
    if ($(id)) $(id).addEventListener('click', handler);
  }
  if ($('insert')) {
    $('insert').addEventListener('click', () => {
      inserted = $('body').value;
    });
  }

  return new Promise((resolve) => {
    window.chrome = {
      runtime: {
        sendMessage: (message) =>
          resolve({ result: message, clicks, window, inserted: () => inserted }),
      },
    };
    window.__notebookClipperPayload = {
      notebookId: 'nb-1',
      title: 'Title',
      markdown: 'BODY',
      ...payload,
    };
    if (before) before(window);
    window.eval(read('content/notebooklm.js'));
  });
}

/* ----------------------------------------------------------------- worker */

/**
 * Loads background.js. `tabs` is the mock tab strip. `finalUrl` is where a new
 * tab ends up, and `reply` is what a side panel answers to a broadcast.
 */
function worker({ tabs = [], finalUrl, reply, frameError, onFocus } = {}) {
  const listeners = {};
  const log = { scripts: [], broadcasts: [], created: [], updated: [], panel: [], opened: [] };
  const event = (name) => ({
    addListener: (fn) => (listeners[name] = [...(listeners[name] || []), fn]),
    removeListener: (fn) => (listeners[name] = listeners[name].filter((other) => other !== fn)),
  });
  const emit = (name, ...args) => (listeners[name] || []).forEach((fn) => fn(...args));
  const finish = (tab) => {
    tab.status = 'complete';
    emit('updated', tab.id, { status: 'complete' });
  };

  const chrome = {
    contextMenus: { onClicked: event('click'), create() {}, removeAll: (done) => done() },
    runtime: {
      onInstalled: event('installed'),
      onStartup: event('startup'),
      onMessage: event('message'),
      sendMessage: async (message) => {
        log.broadcasts.push(plain(message));
        if (reply === undefined) throw new Error('no receiver');
        return reply;
      },
    },
    sidePanel: {
      open: async (target) => log.opened.push(plain(target)),
      setPanelBehavior: async (behaviour) => log.panel.push(plain(behaviour)),
    },
    windows: { update: async () => onFocus && onFocus(tabs, finish) },
    tabs: {
      onUpdated: event('updated'),
      query: async () => tabs.map((tab) => ({ ...tab })),
      get: async (id) => ({ ...tabs.find((tab) => tab.id === id) }),
      create: async ({ url }) => {
        const tab = { id: 99, windowId: 1, url: finalUrl || url, status: 'loading' };
        tabs.push(tab);
        log.created.push(url);
        setTimeout(() => finish(tab), 5);
        return { ...tab };
      },
      update: async (id, change) => {
        log.updated.push({ id, ...change });
        if (change.url) {
          const tab = tabs.find((other) => other.id === id);
          tab.url = change.url;
          setTimeout(() => finish(tab), 5);
        }
      },
    },
    scripting: {
      executeScript: async ({ target, files }) => {
        log.scripts.push({ target: plain(target), file: files ? files[0] : 'payload' });
        if (frameError && target.frameIds)
          throw new Error('Cannot access contents of the frame');
        return [{ result: { title: 'A', markdown: 'm', sourceUrl: 'https://wiki.test/' } }];
      },
    },
  };

  const context = vm.createContext({
    chrome,
    console: { error() {}, log() {} },
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 200)),
    clearTimeout,
  });
  vm.runInContext(read('background.js'), context);

  return {
    log,
    finish,
    click: (info = {}, tab = { id: 5, windowId: 1 }) =>
      Promise.all(
        listeners.click.map((fn) => fn({ menuItemId: 'notebook-clipper-send', ...info }, tab))
      ),
    message: (message) => {
      let response;
      emit('message', message, {}, (value) => (response = value));
      return response && plain(response);
    },
  };
}

/* ------------------------------------------------------------- side panel */

/** Loads the side panel. Panels that share `store` share chrome.storage.sync. */
async function panel({
  store = { notebooks: [], defaultNotebookId: '' },
  windowId = 1,
  pending = null,
  rejectWrites = false,
} = {}) {
  const html = read('sidebar/sidebar.html').replace(/<script.*<\/script>/, '');
  const { window } = new JSDOM(html, { runScripts: 'outside-only' });
  const $ = (id) => window.document.getElementById(id);
  const listeners = [];
  const sent = [];
  const timers = [];
  const realTimeout = window.setTimeout.bind(window);

  Object.defineProperty(window, 'crypto', { value: webcrypto });
  const realClear = window.clearTimeout.bind(window);
  window.setTimeout = (fn, ms) => {
    if (ms < 10000) return realTimeout(fn, ms);
    return { long: timers.push(fn) - 1 };
  };
  window.clearTimeout = (id) => {
    if (id && typeof id === 'object') timers[id.long] = null;
    else realClear(id);
  };
  window.Element.prototype.scrollIntoView = () => {};
  window.console.error = () => {};
  window.chrome = {
    windows: { getCurrent: async () => ({ id: windowId }) },
    storage: {
      sync: {
        get: async () => plain(store),
        set: async (values) => {
          if (rejectWrites) throw new Error('QUOTA_BYTES_PER_ITEM quota exceeded');
          Object.assign(store, plain(values));
        },
      },
    },
    runtime: {
      onMessage: { addListener: (fn) => listeners.push(fn) },
      sendMessage: async (message) => {
        sent.push(plain(message));
        return message.type === 'GET_PENDING_CONTENT' ? { payload: pending } : undefined;
      },
    },
  };
  window.eval(read('sidebar/sidebar.js'));
  await tick();

  const say = (message) => {
    let response;
    listeners.forEach((fn) => fn(message, {}, (value) => (response = value)));
    return response && plain(response);
  };

  return {
    window,
    $,
    sent,
    say,
    /** Fires the long overall timers that the panel has set. */
    expire: () =>
      timers.forEach((fn, i) => {
        timers[i] = null;
        if (fn) fn();
      }),
    clip: (title, markdown, from = windowId) =>
      say({
        type: 'CONTENT_READY',
        windowId: from,
        payload: { title, markdown, sourceUrl: `https://wiki.test/${title}` },
      }),
    add: async (name, id) => {
      $('notebook-name').value = name;
      $('notebook-id').value = id;
      $('add-notebook-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
      await tick();
    },
    lastSend: () => sent.filter((m) => m.type === 'INJECT_NOTEBOOKLM').at(-1),
  };
}

module.exports = { extract, inject, worker, panel, tick, plain, NOTEBOOK_PAGE, PICKER, PASTE };
