// node test/rename.test.js
const assert = require('assert');
const N = require('../utils/rename/nameBook');
const { planProduct, planCollection } = require('../utils/rename/plan');
const { getWriter } = require('../utils/rename/writers');
const { renameInput, renameCollections } = require('../utils/rename/forImport');
const store = require('../utils/rename/store');
const P = require('../utils/rename/productSheet');

const rules = [
  { type: 'range', from: 'Milan', to: 'Monaco', vendor: '', productType: '' },
  { type: 'model', from: 'Diego', to: 'Rio', vendor: '', productType: '' },
];
const book = { rules, products: {}, useSheetText: false };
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
  assert.strictEqual(N.swapText('Milano MILAN milan', rules), 'Milano MONACO monaco');
  assert.strictEqual(N.swapHandle('milano-milan-chair', rules), 'milano-monaco-chair');

  // product plan: every text field renamed, links and picture addresses untouched
  const plan = await planProduct(milan(), book, writer);
  assert.strictEqual(plan.after.title, 'Monaco White Marble Dining Table - 160cm');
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
  const col = planCollection({ title: 'Urban Deco Milan', handle: 'urban-deco-milan', descriptionHtml: '', seo: {}, rules: [{ column: 'TITLE', relation: 'CONTAINS', condition: 'Milan' }] }, rules);
  assert.strictEqual(col.after.title, 'Urban Deco Monaco');
  assert.strictEqual(col.titleRules.length, 1);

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
  assert.strictEqual(calls[1].m[0].value, 'Milan range');   // metafields go back one at a time
  // the team's sheet: rules read from old vs new titles, "Humz" is Urban Deco, products found by CFS id
  const row = (id, from, to) => ({ 'Product Id': id, Brand: 'Humz', Range: 'Humz Milan White Marble', 'Product Name': from, 'Shopify Name': to, 'Shopify Name vShortDesc': `The ${to}.` });
  const sheet = P.parseProductSheet([row(1, 'Milan White Marble Dining Table', 'Rio White Marble Dining Table'),
    row(2, 'Milan White Marble 6 Seater Dining Set with Cadiz White Leather Dining Chairs', 'Rio White Marble 6 Seater Dining Set with Combe White Leather Dining Chairs')]);
  assert.deepStrictEqual(sheet.problems, []);
  assert.deepStrictEqual(sheet.rules.map(r => `${r.type}:${r.from}>${r.to}:${r.vendor}:${r.productType}`), ['range:Milan>Rio:Urban Deco:', 'model:Cadiz>Combe:Urban Deco:chair']);
  const table = { title: 'Milan Dining Table - White Marble', handle: 'milan-dining-table', vendor: 'Urban Deco', sku: 'UD-1', tags: [], descriptionHtml: '<p>Milan</p>' };
  assert.strictEqual((await planProduct(table, { ...sheet, useSheetText: false }, writer)).after.title, 'Rio White Marble Dining Table');
  const own = await planProduct(table, { ...sheet, useSheetText: true }, writer);
  assert.strictEqual(own.after.descriptionHtml, '<p>The Rio White Marble Dining Table.</p>');
  assert.strictEqual(own.writer, 'sheet');
  const set = await planProduct({ ...table, sku: 'UD-9', title: 'Milan White Marble Dining Set with Cadiz White Chairs' }, { ...sheet, useSheetText: false }, writer);
  assert.strictEqual(set.after.title, 'Rio White Marble Dining Set - Combe White Chairs');
  assert.strictEqual(await planProduct({ ...table, sku: 'UD-9', title: 'Cadiz Lamp', descriptionHtml: '' }, sheet, writer), null);

  // keywords come from the product's own text and size options
  const rich = await planProduct({ ...table, descriptionHtml: '<p>A modern, rectangular table. It is not extending.</p>', options: [{ name: 'Size', values: ['160cm Table', '180cm Table'] }] }, { ...sheet, useSheetText: false }, writer);
  assert.strictEqual(rich.after.title, 'Rio White Marble Dining Table - 160cm & 180cm');
  assert.strictEqual(rich.after.seo.title, 'Rio White Marble Dining Table - Kitchen Table | Urban Deco');
  // a listed product whose change is not a name swap still gets the team's name
  const added = { rules: [], products: { 1: { title: 'Milan Marble Dining Table', description: '' } }, useSheetText: false };
  assert.strictEqual((await planProduct({ ...table, title: 'Milan Dining Table' }, added, writer)).after.title, 'Milan Marble Dining Table');

  // preview reads only the file's products (by SKU); another product carrying a listed SKU is left out
  const asked = [];
  const node = (id, sku) => ({ id, title: 'Milan Dining Table', handle: `milan-${id}`, vendor: 'Urban Deco', tags: [], descriptionHtml: '', options: [], variants: { nodes: [{ sku }] }, metafields: { nodes: [] }, media: { nodes: [] } });
  const scanGql = async (c, q) => {
    asked.push(q.split('(')[0]);
    if (q.startsWith('query bySku')) return { productVariants: { pageInfo: {}, nodes: [{ product: { id: 'a' } }, { product: { id: 'b' } }] } };
    if (q.startsWith('query byIds')) return { nodes: [node('a', 'UD-1'), node('b', 'UD-77')] };
    if (q.startsWith('query c')) return { collections: { pageInfo: {}, nodes: [] } };
    return { menus: { nodes: [] } };
  };
  const seen = await store.scan(scanGql, {}, { ...sheet, products: { 1: sheet.products[1], 2: sheet.products[2] } }, writer);
  assert.deepStrictEqual(seen.products.map(p => p.id), ['a']);
  assert.deepStrictEqual([seen.found, seen.inFile, seen.missing.map(m => m.id)], [1, 2, ['2']]);
  assert(!asked.includes('query p'), 'whole store not read');

  // old "string" metafields are renamed, the SEO ones are left to the SEO fields
  const mf = await planProduct({ ...table, metafields: [{ namespace: 'mm-google-shopping', key: 'custom_label_2', type: 'string', value: 'Milan' }, { namespace: 'global', key: 'title_tag', type: 'string', value: 'Milan table' }] }, { ...sheet, useSheetText: false }, writer);
  assert.deepStrictEqual([mf.metafields.map(m => `${m.key}=${m.value}`), mf.manual], [['custom_label_2=Rio'], []]);
  // automated collection "title contains Milan": the condition follows the rename
  const sent = [];
  let members = [{ id: 'a', title: 'Milan Dining Table', vendor: 'Urban Deco' }], any = false;
  const picks = () => ({ id: 'c1', title: 'Marble picks', handle: 'marble-picks', descriptionHtml: '', seo: {}, ruleSet: { appliedDisjunctively: any, rules: [{ column: 'TITLE', relation: 'CONTAINS', condition: 'Milan' }] } });
  const ruleGql = async (c, q, v) => {
    if (q.startsWith('query bySku')) return { productVariants: { pageInfo: {}, nodes: [{ product: { id: 'a' } }] } };
    if (q.startsWith('query byIds')) return { nodes: [node('a', 'UD-1')] };
    if (q.startsWith('query members')) return { collection: { products: { pageInfo: {}, nodes: members } } };
    if (q.startsWith('query c')) return { collections: { pageInfo: {}, nodes: [picks()] } };
    if (q.startsWith('query oc')) return { collection: picks() };
    if (q.startsWith('mutation cu')) { sent.push(v.input); return { collectionUpdate: { userErrors: [] } }; }
    return { menus: { nodes: [] } };
  };
  const one = { ...sheet, products: { 1: sheet.products[1] } };
  const preview = async () => (await store.scan(ruleGql, {}, one, writer)).collections[0];
  const found = await preview();
  assert.deepStrictEqual(found.ruleChanges, [{ relation: 'CONTAINS', from: 'Milan', to: 'Rio', mode: 'replace' }]);
  const before = [];
  await store.applyCollection(ruleGql, {}, { id: 'c1', ruleChanges: found.ruleChanges }, one, { dryRun: false, onBefore: e => before.push(e) });
  assert.strictEqual(sent[0].ruleSet.rules[0].condition, 'Rio');
  assert(!('handle' in sent[0]) && sent[0].title === 'Marble picks');
  await store.undoEntry(ruleGql, {}, before[0]);
  assert.strictEqual(sent[1].ruleSet.rules[0].condition, 'Milan');
  members = [...members, { id: 'z', title: 'Milan Lamp', vendor: 'Urban Deco' }];   // one that keeps the old name
  assert(/left as it is/.test((await preview()).manual[0]));
  any = true;
  assert.strictEqual((await preview()).ruleChanges[0].mode, 'add');

  // after a live rename the same product is not rewritten a second time
  const renamed = { ...table, tags: ['Urban Deco Milan'], title: own.after.title, handle: own.after.handle, descriptionHtml: own.after.descriptionHtml, seo: own.after.seo };
  assert.strictEqual(await planProduct(renamed, { ...sheet, useSheetText: false }, writer), null);

  // edit a saved name: future imports use it, products already renamed follow, and nothing is rewritten twice
  const edited = N.editBook({ rules: sheet.rules, products: sheet.products }, sheet.rules[0], 'Nice');
  assert.deepStrictEqual([edited.rules[0].to, edited.rules[0].was], ['Nice', ['Rio']]);
  assert(edited.products[1].title.startsWith('Nice '));
  const after = await planProduct(renamed, { rules: N.expand(edited.rules), products: edited.products }, writer);
  assert.strictEqual(after.after.title, own.after.title.replace('Rio', 'Nice'));
  assert.strictEqual(after.after.handle, own.after.handle.replace('rio', 'nice'));
  assert.deepStrictEqual(after.problems, []);
  assert.throws(() => N.editBook({ rules: sheet.rules, products: {} }, sheet.rules[0], 'Combe'), /both become/);
  // remove: the name and its effect on listed products go
  const gone = N.editBook({ rules: sheet.rules, products: sheet.products }, sheet.rules[0], null);
  assert.deepStrictEqual([gone.rules.map(r => r.from), Object.keys(gone.products)], [['Cadiz'], ['2']]);
  assert(gone.products[2].title.startsWith('Milan ') && gone.products[2].title.includes('Combe'));

  // upload message: first time everything is new, the same file again is "already loaded"
  const empty = { rules: [], products: {} };
  assert.deepStrictEqual(P.compare(empty, sheet), { total: 2, added: 2, changed: 0, same: 0, unit: 'product' });
  assert.strictEqual(P.compare(sheet, sheet).same, 2);
  assert.strictEqual(P.compare({ rules, products: {} }, { rules: [{ ...rules[0], to: 'Nice' }], products: {} }).changed, 1);

  // a dining set stays short
  const long = await planProduct({ ...table, sku: 'UD-9', title: 'Milan Dining Set - 6 Seater - 160cm - White Marble - Cadiz Dining Chairs - White Leather' }, { ...sheet, useSheetText: false }, writer);
  assert.strictEqual(long.after.title, 'Rio White Marble 6 Seater Dining Set - Combe White Leather Chairs');
  const velvet = await planProduct({ ...table, sku: 'UD-9', title: 'Milan Dining Set - 6 Seater - 160cm - White Marble - Knocker Back Dining Chairs - Champagne Velvet Fabric - Black Wooden Legs' }, { ...sheet, useSheetText: false }, writer);
  assert.strictEqual(velvet.after.title, 'Rio White Marble 6 Seater Dining Set - Knocker Back Champagne Velvet Chairs');
  // a manual collection that was already renamed is used again, not created a second time
  const reused = renameCollections([{ title: 'Urban Deco Milan', status: 'new', ticked: true }], 'Urban Deco', book, [{ id: 'g', title: 'Urban Deco Monaco', handle: 'm', smart: false }]);
  assert.deepStrictEqual([reused[0].status, reused[0].existing.id, reused[0].ticked], ['exists', 'g', true]);

  // the pilot layout: UDUK columns, no Brand column (Humz), range names, collection text
  const pilot = [
    { 'Product Id': 1, 'Range Name': 'Humz Milan White Marble', 'Product Name': 'Milan White Marble Dining Table', 'Shopify SKU': 'UD-1', 'UDUK Name': 'Abbey Court White Marble Dining Table', 'UDUK vShortDesc': 'The Abbey Court table.', 'UDUK Range Name': 'Abbey Court White Marble', 'UDUK tDescription': '<p>Abbey Court range</p>', 'UDUK tMetaTitle': 'Abbey Court White Marble | Urban Deco UK', 'UDUK vMetaDescription': 'Browse Abbey Court.' },
    { 'Product Id': 2, 'Range Name': 'Humz Swivel Chairs', 'Product Name': 'Fixed Swivel Chair 6-8 Seater', 'Shopify SKU': 'UD-2', 'UDUK Name': 'Fixed Swivel Chair', 'UDUK vShortDesc': 'd', 'UDUK Range Name': 'Rotation Chairs', 'UDUK tDescription': '<p>Rotation</p>', 'UDUK tMetaTitle': 'Rotation', 'UDUK vMetaDescription': 'm' },
    { 'Product Id': 3, 'Range Name': 'Humz Alpha', 'Product Name': 'Alpha Table with Arctic Grey Dining Chairs', 'Shopify SKU': 'UD-3', 'UDUK Name': 'Field View Table with North Gate Grey Dining Chairs', 'UDUK vShortDesc': 'd', 'UDUK Range Name': 'Field View', 'UDUK tDescription': '<p>F</p>', 'UDUK tMetaTitle': 'F', 'UDUK vMetaDescription': 'm' },
    { 'Product Id': 4, 'Range Name': 'Humz Arctic', 'Product Name': 'Arctic Black Dining Table', 'Shopify SKU': 'UD-4', 'UDUK Name': 'Turnstone Row Black Dining Table', 'UDUK vShortDesc': 'd', 'UDUK Range Name': 'Turnstone Row', 'UDUK tDescription': '<p>T</p>', 'UDUK tMetaTitle': 'T', 'UDUK vMetaDescription': 'm' },
  ];
  assert(P.isProductSheet(pilot));
  const ps = P.parseProductSheet(pilot);
  assert.deepStrictEqual(ps.problems, []);
  // a renamed range word is a rule; a generic word in a collection name ("Swivel") is not; a chair named like a range is its own rule
  assert.deepStrictEqual(ps.rules.map(r => `${r.type}:${r.from}>${r.to}:${r.vendor}:${r.productType}`), ['range:Milan>Abbey Court:Urban Deco:', 'range:Alpha>Field View:Urban Deco:', 'range:Arctic>Turnstone Row:Urban Deco:', 'model:Arctic>North Gate:Urban Deco:chair']);
  assert.deepStrictEqual([ps.collections.length, ps.ownText, ps.collections[0].from, ps.collections[0].seoTitle], [4, true, 'Humz Milan White Marble', 'Abbey Court White Marble | Urban Deco UK']);
  // the chair rule wins on a chair, the range rule on the table
  const arctic = N.rulesFor({ title: 'Arctic Grey Swivel Dining Chair', vendor: 'Urban Deco' }, ps.rules);
  assert.strictEqual(N.swapText('Arctic Grey Swivel Dining Chair', arctic), 'North Gate Grey Swivel Dining Chair');
  // the same word renamed two ways is reported once, with the rows
  const twice = P.parseProductSheet([...pilot, { ...pilot[2], 'Product Id': 5, 'Shopify SKU': 'UD-5', 'UDUK Name': 'Field View Table with Turnstone Grey Dining Chairs' }]);
  assert(twice.problems.length === 1 && /"Arctic" becomes "Turnstone" in row 6/.test(twice.problems[0]));
  // the collection: the store calls it Urban Deco, the sheet Humz; the sheet's name, description and SEO text are used
  const colSheet = { rules: ps.rules, collections: ps.collections };
  const cp = planCollection({ title: 'Urban Deco Milan White Marble', handle: 'urban-deco-milan-white-marble', descriptionHtml: '<p>old</p>', seo: {}, rules: [] }, ps.rules, ps.collections);
  assert.deepStrictEqual([cp.after.title, cp.after.handle, cp.after.descriptionHtml, cp.after.seo.title, cp.after.seo.description], ['Urban Deco Abbey Court White Marble', 'abbey-court-white-marble', '<p>Abbey Court range</p>', 'Abbey Court White Marble | Urban Deco UK', 'Browse Abbey Court.']);
  assert.strictEqual(planCollection({ title: 'Abbey Court White Marble', handle: 'x', descriptionHtml: '', seo: {}, rules: [] }, ps.rules, ps.collections), null);
  // a new import of that collection uses the sheet's name, and finds it when it is already in the store
  const imp = renameCollections([{ title: 'Urban Deco Milan White Marble', status: 'new', ticked: true }], 'Urban Deco', { rules: ps.rules, collections: ps.collections }, [{ id: 'g9', title: 'Abbey Court White Marble', handle: 'a', smart: false }]);
  assert.deepStrictEqual([imp[0].title, imp[0].status, imp[0].existing.id], ['Urban Deco Abbey Court White Marble', 'exists', 'g9']);

  // the saved list is split into parts and read back whole
  const meta = {};
  const shopGql = async (c, q, v) => {
    if (v?.m) { for (const m of v.m) meta[m.key] = m.value; return { metafieldsSet: { userErrors: [] } }; }
    const key = q.match(/key: "([^"]+)"/)[1];
    return { shop: { id: 's', metafield: meta[key] && { value: meta[key] }, part: meta[key] && { value: meta[key] } } };
  };
  const big = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [i + 1, { title: 'T', description: 'x'.repeat(500) }]));
  const manyCollections = Array.from({ length: 120 }, (_, i) => ({ from: `Humz R${i}`, to: `N${i}`, descriptionHtml: 'd'.repeat(700), seoTitle: 't', seoDescription: 's' }));
  await store.saveBook(shopGql, {}, { rules, products: big, collections: manyCollections, useSheetText: true });
  assert(Object.keys(meta).length > 2 && Object.values(meta).every(v => v.length < 65000));
  const back = await store.loadBook(shopGql, {});
  assert.deepStrictEqual([back.products, back.rules, back.useSheetText, back.collections], [big, rules, true, manyCollections]);
  console.log('rename tests passed');
})().catch(e => { console.error(e); process.exit(1); });

// ── scan: leftover "Humz X" copy skipped; another brand's collection never renamed ──
(async () => {
  const col = (id, title, rules = []) => ({ id, title, handle: title.toLowerCase().replace(/ /g, '-'), descriptionHtml: '', seo: { title: '', description: '' }, ruleSet: { appliedDisjunctively: false, rules } });
  const nodes = [
    col('H', 'Humz Glacier Black Marble'),
    col('U', 'Urban Deco Glacier Black Marble'),
    col('L', 'Urban Deco London', [{ column: 'VENDOR', relation: 'EQUALS', condition: 'Royalcraft Garden Furniture' }, { column: 'TITLE', relation: 'CONTAINS', condition: 'London' }]),
    col('W', 'Urban Deco Windsor'),
  ];
  const fakeBook = { rules: [
    { type: 'range', from: 'Glacier', to: 'Frost Ridge', vendor: 'Urban Deco', productType: '' },
    { type: 'range', from: 'London', to: 'Parkside Retreat', vendor: 'Urban Deco', productType: '' },
    { type: 'range', from: 'Windsor', to: 'Hilltop Lodge', vendor: 'Urban Deco', productType: '' }], collections: [], products: {} };
  const vendors = { H: [], U: ['Urban Deco'], L: ['Royalcraft Garden Furniture'], W: ['Richmond Interiors'] };
  const fakeGql = async (_c, q, v) => {
    if (/collections\(first: 50/.test(q)) return { collections: { pageInfo: { hasNextPage: false }, nodes } };
    if (/members/.test(q)) return { collection: { products: { pageInfo: { hasNextPage: false }, nodes: vendors[v.id].map((vendor, i) => ({ id: v.id + i, title: 'London Garden Table', vendor })) } } };
    if (/products\(first: 8/.test(q)) return { products: { pageInfo: { hasNextPage: false }, nodes: [] } };
    if (/menus/.test(q)) return { menus: { nodes: [] } };
    return { shop: { name: 'x' } };
  };
  const out = await store.scan(fakeGql, {}, fakeBook, getWriter('templates'), () => {}, { wholeStore: true });
  const ids = out.collections.map(c => c.id);
  assert.deepStrictEqual(ids, ['U'], 'only the Urban Deco one is renamed: ' + ids);
  assert.deepStrictEqual(out.otherBrand.map(c => c.id).sort(), ['L', 'W']);
  console.log('rename scan collection tests passed');
})().catch(e => { console.error(e); process.exitCode = 1; });

// ── admin title keeps "Urban Deco", URL / SEO never do ──
{
  const named = [{ from: 'Humz Alpha', to: 'Field View', descriptionHtml: '<p>d</p>', seoTitle: 'Field View Furniture | Urban Deco UK', seoDescription: 'x' }];
  const col = { title: 'Urban Deco Alpha', handle: 'urban-deco-alpha', descriptionHtml: '', seo: {}, rules: [] };
  const hit = planCollection({ ...col, title: 'Humz Alpha' }, [], named);
  assert.deepStrictEqual([hit.after.title, hit.after.handle, hit.after.seo.title], ['Urban Deco Field View', 'field-view', 'Field View Furniture | Urban Deco UK']);
  const made = renameCollections([{ title: 'Humz Alpha', kind: 'range' }], 'Urban Deco', { rules: [], collections: named }, []);
  assert.deepStrictEqual([made[0].title, made[0].handleTitle], ['Urban Deco Field View', 'Field View']);
  assert.strictEqual(N.brandPrefix('Fern Gate'), '');
  console.log('collection prefix tests passed');
}

// ── new range with no line in the sheet: prefixed title, plain URL and SEO ──
{
  const book = { rules: [{ type: 'range', from: 'Amoura', to: 'Fern Gate', vendor: 'Urban Deco', productType: '' }], collections: [] };
  const [c] = renameCollections([{ title: 'Urban Deco Amoura Beige Marble', kind: 'range', status: 'new' }], 'Urban Deco', book, []);
  assert.deepStrictEqual([c.title, c.handleTitle, c.seo.title], ['Urban Deco Fern Gate Beige Marble', 'Fern Gate Beige Marble', 'Fern Gate Beige Marble Furniture | Urban Deco UK']);
  console.log('import collection SEO tests passed');
}
