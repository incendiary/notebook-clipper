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
