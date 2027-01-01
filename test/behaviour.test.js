'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  extract,
  inject,
  worker,
  panel,
  tick,
  NOTEBOOK_PAGE,
  PICKER,
  PASTE,
} = require('./harness');

test('a page converts to Markdown', () => {
  const result = extract('<main><h1>Head</h1><p>Text</p></main>');
  assert.equal(result.markdown, '# Head\n\nText');
});

test('the injector fills the paste dialog and inserts', async () => {
  const run = await inject();
  assert.equal(run.result.success, true);
  assert.equal(run.inserted(), 'BODY');
});

test('a context menu click extracts the page and broadcasts it', async () => {
  const background = worker();
  await background.click();
  assert.deepEqual(background.log.opened, [{ tabId: 5 }]);
  assert.equal(background.log.broadcasts[0].type, 'CONTENT_READY');
});

test('a saved notebook is stored', async () => {
  const store = { notebooks: [], defaultNotebookId: '' };
  const ui = await panel({ store });
  await ui.add('Notes', 'nb-1');
  assert.deepEqual(store.notebooks, [{ id: 'nb-1', name: 'Notes' }]);
});

/* ------------------------------------------------------------- extraction */

const markdownOf = (body, options) => extract(body, options).markdown;
const contents = (id) => (doc, range) => range.selectNodeContents(doc.getElementById(id));

test('title, author and warning boxes inside an article are kept', () => {
  const markdown = markdownOf(
    '<article><header><h1>Heading</h1><p>Author</p></header><p>x</p><aside>Warning</aside></article>'
  );
  assert.match(markdown, /# Heading/);
  assert.match(markdown, /Author/);
  assert.match(markdown, /Warning/);
});

test('site chrome is still removed when falling back to body', () => {
  assert.equal(markdownOf('<nav>Menu</nav><p>Text</p><footer>Foot</footer>'), 'Text');
});

test('pre without code keeps its fence and characters', () => {
  assert.equal(
    markdownOf('<main><pre><span>my_list[0]</span><br>  b*c*</pre></main>'),
    '```\nmy_list[0]\n  b*c*\n```'
  );
});

test('the code language and embedded fences survive', () => {
  assert.equal(
    markdownOf('<main><pre><code class="language-md">```\nx\n```</code></pre></main>'),
    '````md\n```\nx\n```\n````'
  );
});

test('a selection inside a code block keeps its lines', () => {
  const markdown = markdownOf(
    '<main><pre><code id="c">def f(a_b):\n    return 1</code></pre></main>',
    { select: contents('c') }
  );
  assert.equal(markdown, '```\ndef f(a_b):\n    return 1\n```');
});

test('a selection of list items stays a list', () => {
  const markdown = markdownOf('<main><ol id="l"><li>one</li><li>two</li></ol></main>', {
    select: contents('l'),
  });
  assert.match(markdown, /^1\.\s+one\n2\.\s+two$/);
});

test('tables are kept as HTML without extra attributes or comments', () => {
  const markdown = markdownOf(
    '<main><table class="t" data-x="unseen"><tr><th>Port</th></tr>' +
      '<!-- unseen --><tr><td title="unseen"><a href="/svc">ssh</a></td></tr></table></main>'
  );
  assert.match(markdown, /^<table>.*<th>Port<\/th>.*<\/table>$/s);
  assert.match(markdown, /href="https:\/\/wiki\.test\/svc"/);
  assert.doesNotMatch(markdown, /unseen/);
});

test('a selection of table rows stays a table', () => {
  const markdown = markdownOf(
    '<main><table><tbody id="b"><tr><td>22</td></tr><tr><td>80</td></tr></tbody></table></main>',
    { select: contents('b') }
  );
  assert.match(markdown, /^<table>.*<td>22<\/td>.*<td>80<\/td>.*<\/table>$/s);
});

test('relative links and images resolve against the page', () => {
  const markdown = markdownOf(
    '<main><a href="setup">Setup</a> <img src="/i.png" alt="D"></main>'
  );
  assert.match(markdown, /\[Setup\]\(https:\/\/wiki\.test\/docs\/setup\)/);
  assert.match(markdown, /\[Image: D\]\(https:\/\/wiki\.test\/i\.png\)/);
});

test('text the page does not render is not clipped', () => {
  const body =
    '<style>.x { display: none }</style><main><p>Visible</p>' +
    '<div style="display:none">HIDDEN1</div><p hidden>HIDDEN2</p>' +
    '<span style="visibility:hidden">HIDDEN3</span><p class="x">HIDDEN4</p></main>';
  assert.equal(markdownOf(body), 'Visible');
  const selected = markdownOf(body, { select: (doc, r) => r.selectNodeContents(doc.body) });
  assert.equal(selected, 'Visible');
});

test('extraction leaves the page as it found it', () => {
  const { window } = new (require('jsdom').JSDOM)(
    '<body><main><p>a</p><p style="display:none">b</p></main>',
    { runScripts: 'outside-only' }
  );
  const fs = require('node:fs');
  const before = window.document.body.innerHTML;
  window.eval(fs.readFileSync(require.resolve('../lib/turndown.js'), 'utf8'));
  window.eval(fs.readFileSync(require.resolve('../content/extractor.js'), 'utf8'));
  assert.equal(window.document.body.innerHTML, before);
});

test('an empty or hidden main element is skipped', () => {
  assert.equal(markdownOf('<main></main><div id="content">real text</div>'), 'real text');
  assert.equal(
    markdownOf('<main style="display:none">no</main><div id="content">real text</div>'),
    'real text'
  );
});

test('a selection does not include script or style source', () => {
  const markdown = markdownOf(
    '<main id="m"><p>a</p><script>var s = 1</script><style>.y{}</style><p>b</p></main>',
    { select: contents('m') }
  );
  assert.equal(markdown, 'a\n\nb');
});

test('line wrappers in a bare pre stay on separate lines', () => {
  assert.equal(
    markdownOf('<main><pre><div>def f():</div><div>    return 1</div></pre></main>'),
    '```\ndef f():\n    return 1\n```'
  );
});

test('copy buttons are not glued onto code', () => {
  assert.equal(
    markdownOf('<main><pre><code>return 1</code><button>Copy</button></pre></main>'),
    '```\nreturn 1\n```'
  );
  assert.equal(
    markdownOf('<main><pre><code>return 1</code><span>Copy</span></pre></main>'),
    '```\nreturn 1\n```'
  );
});

test('a visible child of an invisible parent is kept', () => {
  const body =
    '<main style="visibility:hidden">UNSEEN1<a href="/u">UNSEEN2</a>' +
    '<p style="visibility:visible">Body</p></main>';
  assert.equal(markdownOf(body), 'Body');
});

test('inline image data in a table is not sent', () => {
  const markdown = markdownOf(
    '<main><table><tr><td><img src="data:image/png;base64,AAAA" alt="icon"></td></tr></table></main>'
  );
  assert.match(markdown, /alt="icon"/);
  assert.doesNotMatch(markdown, /base64/);
});

test('prose beside inline code in a pre is kept', () => {
  const markdown = markdownOf('<main><pre>Run <code>npm i</code> then reboot</pre></main>');
  assert.match(markdown, /Run npm i then reboot/);
});

test('a table used for layout is converted, not passed through', () => {
  const markdown = markdownOf(
    '<main><table><tr><td><h1>Head</h1><pre><code>a && b</code></pre></td></tr></table></main>'
  );
  assert.equal(markdown, '# Head\n\n```\na && b\n```');
});

test('collapsed text is not clipped', () => {
  assert.equal(
    markdownOf('<main><p>a</p><p style="visibility:collapse">UNSEEN</p></main>'),
    'a'
  );
});

test('a selection inside an invisible element leaves out its text', () => {
  const markdown = markdownOf(
    '<main><div id="d" style="visibility:hidden">UNSEEN<p style="visibility:visible">ok</p></div></main>',
    { select: contents('d') }
  );
  assert.equal(markdown, 'ok');
});

test('an indented fence inside code does not close the block', () => {
  assert.match(markdownOf('<main><pre>a\n  ```\nb</pre></main>'), /^````\n[^]*\n````$/);
});

/* -------------------------------------------------------------- injection */

test('an insert that NotebookLM rejects is not a success', async () => {
  const run = await inject({
    wire: ({ window }) => ({
      insert: () => {
        const alert = window.document.createElement('div');
        alert.setAttribute('role', 'alert');
        alert.textContent = 'Source limit reached';
        window.document.body.append(alert);
      },
    }),
  });
  assert.equal(run.result.success, false);
  assert.match(run.result.error, /Source limit reached/);
});

test('the result carries the clip ID', async () => {
  const run = await inject({ payload: { clipId: 'clip-7' } });
  assert.equal(run.result.clipId, 'clip-7');
});

test('a notebook ID must match the whole path segment', async () => {
  const run = await inject({ payload: { notebookId: 'notebook' } });
  assert.equal(run.result.success, false);
  assert.deepEqual(run.clicks, []);
});

test('nothing is inserted if the tab moves to another notebook mid-run', async () => {
  const run = await inject({
    wire: ({ window, show }) => ({
      add: () => {
        window.history.pushState({}, '', '/notebook/other');
        show('picker');
      },
    }),
  });
  assert.equal(run.result.success, false);
  assert.equal(run.inserted(), null);
});

test('a text box in the source picker is left alone', async () => {
  const page = `<h2>Sources</h2><button id="add">Add source</button>
    <div role="dialog" id="picker" data-off><textarea id="search"></textarea>
    <button id="copied">Copied text</button></div>${PASTE}`;
  const run = await inject({
    page,
    wire: ({ window, show, hide }) => ({
      // The paste dialog appears a moment after the option is chosen.
      copied: () =>
        window.setTimeout(() => {
          hide('picker');
          show('paste');
        }, 300),
    }),
  });
  assert.equal(run.result.success, true);
  assert.equal(run.window.document.getElementById('search').value, '');
  assert.equal(run.inserted(), 'BODY');
});

test('an existing source named "Pasted text" is not clicked', async () => {
  const page = `<h2>Sources</h2><button id="add">Add source</button>
    <button id="existing">Pasted text</button>${PICKER}${PASTE}`;
  const run = await inject({
    page,
    wire: ({ window, show }) => ({ add: () => window.setTimeout(() => show('picker'), 300) }),
  });
  assert.equal(run.result.success, true);
  assert.ok(!run.clicks.includes('existing'));
});

test('a truncated clip fits the limit and says so', async () => {
  const run = await inject({ payload: { markdown: 'x'.repeat(600000) } });
  assert.equal(run.inserted().length, 500000);
  assert.match(run.inserted(), /TRUNCATED/);
  assert.equal(run.result.truncated, true);
});

test('a refusal that disappears again is still reported', async () => {
  const run = await inject({
    page: `<div role="status">Ready</div>${NOTEBOOK_PAGE}`,
    wire: ({ window }) => ({
      insert: () => {
        const alert = window.document.createElement('div');
        alert.setAttribute('role', 'alert');
        alert.textContent = 'Source limit reached';
        window.document.body.append(alert);
        window.setTimeout(() => alert.remove(), 5000);
      },
    }),
  });
  assert.match(run.result.error, /Source limit reached/);
});

test('a second send to a busy tab is refused without touching the dialog', async () => {
  const run = await inject({ before: (window) => (window.__notebookClipperBusy = true) });
  assert.equal(run.result.success, false);
  assert.match(run.result.error, /still being added/);
  assert.deepEqual(run.clicks, []);
});

test('the tab is free again after a send', async () => {
  const run = await inject();
  await tick();
  assert.equal(run.window.__notebookClipperBusy, false);
});

/* ----------------------------------------------------------------- worker */

const SITE = 'https://notebooklm.google.com';
const notebookTab = (id, notebook, status = 'complete') => ({
  id,
  windowId: 1,
  url: `${SITE}/notebook/${notebook}`,
  status,
});
const send = (background, extra = {}) =>
  background.message({
    type: 'INJECT_NOTEBOOKLM',
    payload: { notebookId: 'nb-2', title: 'T', markdown: 'm', clipId: 'c1', ...extra },
  });
const injections = (background) =>
  background.log.scripts.filter((s) => s.file === 'content/notebooklm.js');

test('clicking the toolbar icon opens the panel', () => {
  const manifest = require('../manifest.json');
  assert.deepEqual(manifest.action, {});
  assert.deepEqual(worker().log.panel, [{ openPanelOnActionClick: true }]);
});

test('the manifest names the oldest Chrome it works on', () => {
  assert.equal(require('../manifest.json').minimum_chrome_version, '116');
});

test('a click inside a frame clips that frame', async () => {
  const background = worker();
  await background.click({ frameId: 7 });
  assert.deepEqual(
    background.log.scripts.map((s) => s.target.frameIds),
    [[7], [7]]
  );
});

test('a frame that cannot be read is an error, not the outer page', async () => {
  const background = worker({ frameError: true });
  await background.click({ frameId: 7 });
  const [message] = background.log.broadcasts;
  assert.match(message.payload.error, /frame/);
  assert.equal(message.windowId, 1);
});

test('a tab already on the target notebook is used', async () => {
  const background = worker({ tabs: [notebookTab(1, 'nb-1'), notebookTab(2, 'nb-2')] });
  send(background);
  await tick(50);
  assert.deepEqual(background.log.updated, [{ id: 2, active: true }]);
  assert.equal(injections(background)[0].target.tabId, 2);
});

test('a tab on another notebook is not redirected', async () => {
  const background = worker({ tabs: [notebookTab(1, 'nb-1')] });
  send(background);
  await tick(50);
  assert.deepEqual(background.log.updated, []);
  assert.deepEqual(background.log.created, [`${SITE}/notebook/nb-2`]);
  assert.equal(injections(background)[0].target.tabId, 99);
});

test('a tab that finishes loading while being focused does not time out', async () => {
  const background = worker({
    tabs: [notebookTab(2, 'nb-2', 'loading')],
    onFocus: (tabs, finish) => finish(tabs[0]),
  });
  send(background);
  await tick(50);
  assert.equal(injections(background).length, 1);
});

test('a signed-out tab asks the user to sign in', async () => {
  const background = worker({ finalUrl: 'https://accounts.google.com/signin' });
  send(background);
  await tick(50);
  const [result] = background.log.broadcasts;
  assert.match(result.error, /[Ss]ign in/);
  assert.equal(result.clipId, 'c1');
});

test('an invalid stored notebook ID opens nothing', async () => {
  const background = worker();
  send(background, { notebookId: '../x' });
  await tick(50);
  assert.deepEqual(background.log.created, []);
  assert.equal(background.log.broadcasts[0].success, false);
});

test('a delivered clip is not handed out again', async () => {
  const background = worker({ reply: { received: true } });
  await background.click();
  await tick();
  assert.deepEqual(background.message({ type: 'GET_PENDING_CONTENT', windowId: 1 }), {
    payload: null,
  });
});

test('an undelivered clip waits for the panel of its own window', async () => {
  const background = worker();
  await background.click();
  const ask = (windowId) =>
    background.message({ type: 'GET_PENDING_CONTENT', windowId }).payload;
  assert.equal(ask(2), null);
  assert.equal(ask(1).title, 'A');
  assert.equal(ask(1), null);
});

/* ------------------------------------------------------------- side panel */

const saved = () => ({
  notebooks: [{ id: 'nb-1', name: 'One' }],
  defaultNotebookId: 'nb-1',
});
const result = (ui, extra) =>
  ui.say({
    type: 'INJECT_RESULT',
    success: true,
    clipId: ui.lastSend().payload.clipId,
    ...extra,
  });

test('a result for an earlier clip does not mark the current one', async () => {
  const ui = await panel({ store: saved() });
  ui.clip('A', 'a');
  ui.$('send-button').click();
  ui.clip('B', 'b');
  assert.equal(ui.$('send-button').disabled, false);
  result(ui);
  assert.equal(ui.$('status').textContent, '');
});

test('a failure of an earlier clip is still shown, and names it', async () => {
  const ui = await panel({ store: saved() });
  ui.clip('A', 'a');
  ui.$('send-button').click();
  const { clipId } = ui.lastSend().payload;
  ui.clip('B', 'b');
  ui.say({ type: 'INJECT_RESULT', success: false, clipId, error: 'Source limit reached' });
  assert.match(ui.$('earlier').textContent, /“A”: was not added: Source limit reached/);
});

test('removing a notebook keeps the one chosen for the clip', async () => {
  const notebooks = ['a', 'b', 'c'].map((id) => ({ id, name: id }));
  const ui = await panel({ store: { notebooks, defaultNotebookId: 'a' } });
  ui.clip('A', 'a');
  ui.$('send-notebook').value = 'c';
  ui.$('back-to-config').click();
  ui.$('notebook-list').querySelectorAll('button')[1].click();
  await tick();
  assert.equal(ui.$('send-notebook').value, 'c');
});

test('a send with no reply re-enables the button and does not claim success', async () => {
  const ui = await panel({ store: saved() });
  ui.clip('A', 'a');
  ui.$('send-button').click();
  ui.expire();
  assert.equal(ui.$('send-button').disabled, false);
  assert.match(ui.$('status').textContent, /No reply/);
});

test('a truncated send is reported', async () => {
  const ui = await panel({ store: saved() });
  ui.clip('A', 'a');
  ui.$('send-button').click();
  result(ui, { truncated: true });
  assert.match(ui.$('status').textContent, /cut/);
});

test('edits survive configuring a notebook and going back', async () => {
  const ui = await panel();
  ui.clip('A', 'original');
  ui.$('edit-button').click();
  ui.$('markdown-editor').value = 'EDITED';
  ui.$('send-button').click();
  await ui.add('Notes', 'nb-1');
  ui.$('back-to-clip').click();
  assert.equal(ui.$('view-send').hidden, false);
  ui.$('send-button').click();
  assert.equal(ui.lastSend().payload.markdown, 'EDITED');
  assert.equal(ui.lastSend().payload.notebookId, 'nb-1');
});

test('there is no way back to a clip before there is one', async () => {
  const ui = await panel();
  assert.equal(ui.$('back-to-clip').hidden, true);
});

test('two panels do not overwrite each other’s notebooks', async () => {
  const store = { notebooks: [], defaultNotebookId: '' };
  const one = await panel({ store, windowId: 1 });
  const two = await panel({ store, windowId: 2 });
  await one.add('A', 'aaa');
  await two.add('B', 'bbb');
  assert.deepEqual(
    store.notebooks.map((n) => n.id),
    ['aaa', 'bbb']
  );
});

test('a clip from another window is ignored', async () => {
  const ui = await panel({ store: saved() });
  assert.deepEqual(ui.clip('mine', 'my text'), { received: true });
  assert.equal(ui.clip('theirs', 'other text', 2), undefined);
  assert.equal(ui.$('send-title').textContent, 'mine');
});

test('a clip that arrived before the panel opened is shown', async () => {
  const ui = await panel({
    store: saved(),
    windowId: 3,
    pending: { title: 'Early', markdown: 'm', sourceUrl: 'u' },
  });
  assert.equal(ui.$('send-title').textContent, 'Early');
  assert.deepEqual(ui.sent[0], { type: 'GET_PENDING_CONTENT', windowId: 3 });
});

test('a failed save says so and can be retried', async () => {
  const ui = await panel({ rejectWrites: true });
  await ui.add('Q', 'qqq');
  assert.match(ui.$('toast').textContent, /Could not save/);
  await ui.add('Q', 'qqq');
  assert.match(ui.$('toast').textContent, /Could not save/);
  assert.equal(ui.$('notebook-list').children.length, 0);
});

test('a notebook ID with other characters is refused', async () => {
  const store = { notebooks: [], defaultNotebookId: '' };
  const ui = await panel({ store });
  await ui.add('Bad', 'not an id');
  assert.deepEqual(store.notebooks, []);
});

test('two sends to a tab that is still loading each run their own payload', async () => {
  const tabs = [notebookTab(2, 'nb-2', 'loading')];
  const background = worker({ tabs });
  send(background, { clipId: 'a' });
  send(background, { clipId: 'b' });
  await tick(20);
  tabs[0].status = 'complete';
  background.finish(tabs[0]);
  await tick(50);
  assert.deepEqual(
    background.log.scripts.map((s) => s.file),
    ['payload', 'content/notebooklm.js', 'payload', 'content/notebooklm.js']
  );
});

test('an earlier clip keeps its own timeout and its failure stays on show', async () => {
  const ui = await panel({ store: saved() });
  ui.clip('A', 'a');
  ui.$('send-button').click();
  ui.clip('B', 'b');
  ui.$('send-button').click();
  ui.expire();
  assert.match(ui.$('earlier').textContent, /“A”.*No reply/);
  result(ui);
  assert.match(ui.$('earlier').textContent, /“A”/);
  assert.match(ui.$('status').textContent, /Success/);
});

test('the panel offers no mode that does not work', async () => {
  const ui = await panel();
  assert.equal(ui.window.document.getElementById('mode-pdf'), null);
});
