// (TPT9621) The Create modal's History dialog (Objective History, showRecipesModal()) previews each
// saved first prompt as the user reads it — images left out, attached files by their label, the
// whitespace collapsed (sessionNameFromPrompt(), TPT9618) — instead of the prompt's raw first
// line, which for a prompt that starts with an attachment was the attachment's Markdown. Real
// recipe-sidebar.js in happy-dom with a canned /api/recipes answer.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';

const win = new Window({ url: 'http://localhost:4455/', width: 1280, height: 800 });
for (const key of ['window', 'document', 'MutationObserver', 'getComputedStyle', 'HTMLElement', 'Element', 'Node', 'Event', 'sessionStorage', 'localStorage']) {
  Object.defineProperty(globalThis, key, { value: key === 'window' ? win : win[key], configurable: true, writable: true });
}
globalThis.requestAnimationFrame = (cb) => { cb(); return 0; };
globalThis.cancelAnimationFrame = () => {};

const { recipeRowPreview, showRecipesModal, RECIPE_PREVIEW_MAX } = await import('./recipe-sidebar.js');

const IMAGE = '![img](https://web.tipatask.com/api/projects/2/images/539)';
const FILE = '[invoice-spec.pdf](https://web.tipatask.com/api/projects/2/files/77)';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
  win.happyDOM.abort();
  win.close();
});

test('recipeRowPreview: an image-first prompt reads its text, not the image Markdown', () => {
  assert.equal(recipeRowPreview(`${IMAGE} Let in-progress new objective chat button have same size`),
    'Let in-progress new objective chat button have same size');
  assert.equal(recipeRowPreview(`${IMAGE}\n\nLet it\n  have   room`), 'Let it have room');
});

test('recipeRowPreview: a file-first prompt reads the file label, then its text', () => {
  assert.equal(recipeRowPreview(`${FILE} Build the export this spec describes`),
    'invoice-spec.pdf Build the export this spec describes');
});

test('recipeRowPreview: an image-only prompt reads its attachment label', () => {
  assert.equal(recipeRowPreview(IMAGE), 'img');
  assert.equal(recipeRowPreview('![screenshot.png](https://x/y)'), 'screenshot.png');
});

test('recipeRowPreview: cut at 120 characters with an ellipsis; plain prompts unchanged', () => {
  assert.equal(recipeRowPreview('Add dark mode toggle'), 'Add dark mode toggle');
  const long = recipeRowPreview(`${IMAGE} ${'word '.repeat(60)}`);
  assert.equal(long.endsWith('…'), true);
  assert.equal(long.length <= RECIPE_PREVIEW_MAX + 1, true);
  assert.equal(long.includes('https://'), false);
  assert.equal(recipeRowPreview(''), '');
});

test('showRecipesModal: each History row previews the prompt as the user reads it', async () => {
  const recipes = [
    { filename: '0003_objective.md', content: IMAGE },
    { filename: '0002_let_inprogress_new_objective.md', content: `${IMAGE} Let in-progress new objective chat button have same size` },
    { filename: '0001_invoicespec_pdf_build_the.md', content: `${FILE} Build the export this spec describes` },
  ];
  globalThis.fetch = async (url) => {
    assert.equal(url, '/api/recipes');
    return { json: async () => ({ recipes }) };
  };
  showRecipesModal();
  for (let i = 0; i < 5; i++) await flush();
  const rows = [...document.querySelectorAll('.recipes-modal .recipe-item')];
  assert.deepEqual(rows.map((row) => row.querySelector('.recipe-item-name').textContent), recipes.map((r) => r.filename));
  assert.deepEqual(rows.map((row) => row.querySelector('.recipe-item-preview').textContent), [
    'img',
    'Let in-progress new objective chat button have same size',
    'invoice-spec.pdf Build the export this spec describes',
  ]);
  // Search still matches the saved content itself.
  const search = document.querySelector('.recipes-search');
  search.value = 'invoice';
  search.dispatchEvent(new win.Event('input'));
  assert.deepEqual(rows.map((row) => row.style.display), ['none', 'none', '']);
  document.querySelector('.modal-overlay').remove();
});
