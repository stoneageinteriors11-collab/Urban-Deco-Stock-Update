// node test/rename.test.js
const assert = require('assert');
const N = require('../utils/rename/nameBook');
const { planProduct, planCollection } = require('../utils/rename/plan');
const { getWriter } = require('../utils/rename/writers');
const { renameInput, renameCollections } = require('../utils/rename/forImport');
const store = require('../utils/rename/store');

const book = [
  { type: 'range', from: 'Milan', to: 'Monaco', vendor: '', productType: '' },
  { type: 'model', from: 'Diego', to: 'Rio', vendor: '', productType: '' },
];
const writer = getWriter('templates');
const milan = () => ({
  id: 'p1', updatedAt: 't1', status: 'ACTIVE', title: 'Milan Dining Table - White Marble - Sizes Available', handle: 'milan-dining-table-white-marble', vendor: 'Urban Deco',
  productType: 'Dining Tables', tags: ['Urban Deco Milan'], descriptionHtml: '<p>The Milan table. <a href="/collections/urban-deco-milan">See MILAN</a></p><img src="/milan.jpg" alt="Milan table">',
  seo: { title: null, description: null }, options: [{ name: 'Size', values: ['160cm'] }],
  metafields: [{ namespace: 'custom', key: 'subtitle', type: 'single_line_text_field', value: 'Milan range' }], media: [{ id: 'm1', alt: 'Milan table front' }],
});

(async () => {
  // Excel headings, clashes, whole words only
  const parsed = N.parseRows([{ 'Current Name': 'Milan', 'New Name': 'Monaco', Type: 'Collection' }, { 'Current Name': 'Diego', 'New Name': 'Rio', Type: 'Product' }]);
  assert.deepStrictEqual(parsed.problems, []);
  assert.deepStrictEqual(parsed.rules.map(r => r.type), ['range', 'model']);
  assert(N.parseRows([{ Foo: 'x' }]).problems.length);
  assert(N.checkRules([{ from: 'Milan', to: 'Milan Grande' }]).length);
  assert(N.checkRules([{ from: 'Milan', to: 'Diego' }, { from: 'Diego', to: 'Rio' }]).length);
  assert(N.checkRules([{ from: 'Milan', to: 'Monaco' }, { from: 'Roma', to: 'Monaco' }]).length);
  assert.strictEqual(N.swapText('Milano MILAN milan', book), 'Milano MONACO monaco');
  assert.strictEqual(N.swapHandle('milano-milan-chair', book), 'milano-monaco-chair');

  // product plan: every text field renamed, links and picture addresses untouched
  const plan = await planProduct(milan(), book, writer);
  assert.strictEqual(plan.after.title, 'Monaco White Marble Dining Table - Sizes Available');
  assert.strictEqual(plan.after.handle, 'monaco-dining-table-white-marble');
  assert.deepStrictEqual(plan.problems, []);
  assert(plan.after.descriptionHtml.includes('href="/collections/urban-deco-milan"'));
  assert(plan.after.descriptionHtml.includes('src="/milan.jpg" alt="Monaco table"'));
  assert(plan.after.seo.title.length <= 70 && plan.after.seo.description.length <= 160);
  assert.strictEqual(plan.metafields[0].value, 'Monaco range');
  assert.strictEqual(plan.media[0].alt, 'Monaco table front');

  // a future colour of a model is caught by its name; pack size stays in front
  const chair = await planProduct({ title: '4 x Diego Dining Chair - Swivel | Green Velvet | Black Legs', handle: '4-x-diego-dining-chair', vendor: 'Urban Deco', tags: [], descriptionHtml: '' }, book, writer);
  assert.strictEqual(chair.after.title, '4 x Rio Green Velvet Dining Chair - Swivel | Black Legs');
  assert.strictEqual(await planProduct({ title: 'Boden Chair', handle: 'boden', tags: [], descriptionHtml: '' }, book, writer), null);

  // collections: renamed by range; a title rule with the old name is reported
  const col = planCollection({ title: 'Urban Deco Milan', handle: 'urban-deco-milan', descriptionHtml: '', seo: {}, rules: [{ column: 'TITLE', relation: 'CONTAINS', condition: 'Milan' }] }, book);
  assert.strictEqual(col.after.title, 'Urban Deco Monaco');
  assert.strictEqual(col.manual.length, 1);

  // Brand Import: new product and new collection get the new name; SKUs are untouched
  const input = await renameInput({ title: 'Diego Chair - Blue Fabric', handle: 'diego-chair-blue', tags: [], descriptionHtml: '<p>Diego</p>', metafields: [],
    productOptions: [], variants: [{ sku: 'UD-1', metafields: [] }] }, { vendor: 'Urban Deco' }, book, writer);
  assert.strictEqual(input.handle, 'rio-chair-blue');
  assert(input.title.startsWith('Rio ') && input.variants[0].sku === 'UD-1');
  const cols = renameCollections([{ title: 'Urban Deco Milan', status: 'new' }, { title: 'Milan', status: 'exists' }], 'Urban Deco', book);
  assert.deepStrictEqual(cols.map(c => c.title), ['Urban Deco Monaco', 'Milan']);

  // apply: dry run writes nothing; live saves "before" first; undo puts it back with a redirect
  const calls = [];
  let current = milan();
  const gql = async (client, q, v) => {
    if (q.startsWith('query one')) return { product: { ...current, metafields: { nodes: current.metafields }, media: { nodes: current.media } } };
    if (q.startsWith('query h')) return { products: { nodes: [] } };
    calls.push(v);
    return { productUpdate: { userErrors: [] }, metafieldsSet: { userErrors: [] }, fileUpdate: { userErrors: [] } };
  };
  assert.strictEqual((await store.applyProduct(gql, {}, { id: 'p1' }, book, writer)).status, 'dry_run');
  assert.strictEqual(calls.length, 0);
  assert.strictEqual((await store.applyProduct(gql, {}, { id: 'p1', updatedAt: 'old' }, book, writer, { dryRun: false })).status, 'skipped');
  assert.strictEqual((await store.applyProduct(gql, {}, { id: 'p1', edits: { title: 'Milan again' } }, book, writer, { dryRun: false })).status, 'error');
  assert.strictEqual(calls.length, 0);
  const saved = [];
  const done = await store.applyProduct(gql, {}, { id: 'p1' }, book, writer, { dryRun: false, onBefore: e => saved.push([e, calls.length]) });
  assert.strictEqual(done.status, 'updated');
  assert.strictEqual(saved[0][1], 0);
  assert.strictEqual(calls[0].product.redirectNewHandle, true);
  current = { ...current, handle: calls[0].product.handle };
  calls.length = 0;
  await store.undoEntry(gql, {}, saved[0][0]);
  assert.strictEqual(calls[0].product.handle, 'milan-dining-table-white-marble');
  assert.strictEqual(calls[1].m[0].value, 'Milan range');
  console.log('rename tests passed');
})().catch(e => { console.error(e); process.exit(1); });
