'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extract, inject, worker, panel } = require('./harness');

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
