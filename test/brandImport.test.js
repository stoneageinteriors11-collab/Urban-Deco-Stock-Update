// Import new brand — pure logic on a small real CFS export (Kelston House, 2 products)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { parse } = require('csv-parse/sync');
const B = require('../utils/brandImport');

const rows = parse(fs.readFileSync(path.join(__dirname, 'fixtures/brand-import-kelston.csv'), 'utf8'),
  { columns: true, bom: true, skip_empty_lines: true, relax_column_count: true, relax_quotes: true });
let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`  ✓ ${name}`); };

// ── CFS export page ──
t('export link + brand read from the CFS page', () => {
  const html = '<title>Shopify Export — Kelston House (ID: 249)</title> <a href="https://www.choicefurnituresuperstore.co.uk/exports/shopify_export-kelston-house-249-1764500000.csv">Download</a>';
  assert.strictEqual(B.exportLinkFrom(html), 'https://www.choicefurnituresuperstore.co.uk/exports/shopify_export-kelston-house-249-1764500000.csv');
  assert.strictEqual(B.brandFromPage(html).name, 'Kelston House');
  assert.strictEqual(B.exportLinkFrom('<p>still building</p>'), null);
  assert.strictEqual(B.fileInfo('shopify_export-kelston-house-249-1764500000.csv').id, 249);
});
t('brand found by name (exact and close)', () => {
  const list = [{ id: 249, vendor: 'Kelston House' }, { id: 368, vendor: 'Modum' }];
  assert.strictEqual(B.matchBrand('kelston house', list).exact.id, 249);
  assert.strictEqual(B.matchBrand('Kelston', list).close[0].id, 249);
  assert.strictEqual(B.brandCode('Kelston House'), 'KH');
  assert.strictEqual(B.brandCode('Giner y Colomer'), 'GC');
});

// ── File checks ──
t('file checks: right brand passes, wrong brand / missing columns refused', () => {
  assert.deepStrictEqual(B.checkFile(rows, { vendor: 'Kelston House' }), []);
  assert(B.checkFile(rows, { vendor: 'Modum' }).join(' ').match(/Kelston House/));
  assert(B.checkFile(rows.map(r => { const c = { ...r }; delete c['Variant SKU']; return c; }), {}).join(' ').match(/Variant SKU/));
  assert(B.checkFile([], {}).length);
});

const products = B.groupProducts(rows);
const bed = products.find(p => /bed/.test(p.handle)), chest = products.find(p => /chest/.test(p.handle));
t('rows grouped into products with variants + photos', () => {
  assert.strictEqual(products.length, 2);
  assert.strictEqual(bed.variants.length, 3);
  assert.deepStrictEqual(bed.optionNames, ['Color', 'Size']);
  assert(bed.images.length > 0);
  assert.strictEqual(bed.range, 'Kelston House Solana');
});

// ── Categories / tags ──
t('Shopify category from the type; main CFS categories become tags; seasonal never used', () => {
  assert.strictEqual(B.categoryFor(bed.type, B.categoryOrder(bed)).id, 'gid://shopify/TaxonomyCategory/fr-2-2');
  assert(B.categoryFor(chest.type, B.categoryOrder(chest)), 'blank type → category from the CFS category names');
  assert(B.tagsFor(bed).includes('Beds'));
  assert(B.isSeasonal('Black Friday Deals')); assert(B.isSeasonal('Sale Beds'));
  assert(!B.tagsFor({ ...bed, categories: ['Black Friday Deals', ...bed.categories] }).includes('Black Friday Deals'));
});

// ── "Default" colour fix ──
const fixes = B.fixDefaults(products, {});
t('"Default" colour replaced with a real colour; staff edit wins', () => {
  const r = fixes.get(chest.handle).renames[0];
  assert.strictEqual(r.from, 'Default'); assert.strictEqual(r.to, 'Lime White');
  const f2 = B.fixDefaults(products, { edits: { [chest.handle]: { Color: 'Antique White' } } });
  assert.strictEqual(f2.get(chest.handle).renames[0].to, 'Antique White');
  assert.strictEqual(f2.get(chest.handle).renames[0].source, 'typed by staff');
});
t('product with no colour clue → "Needs a colour" error', () => {
  const bare = { ...chest, handle: 'bare', title: 'Plain Chest', tags: [], metafields: {}, variants: chest.variants.map(v => ({ ...v, values: ['Default'] })) };
  const f = B.fixDefaults([bare], {}).get('bare');
  assert(f.needs.length);
  assert(B.checkProduct(bare, { fix: f }).errors.some(e => /^Needs a colour/.test(e)));
});

// ── Duplicate rule ──
t('already in the store by handle or by own SKU → error, other SKUs ignored', () => {
  const fix = fixes.get(bed.handle);
  assert(B.checkProduct(bed, { fix, existsHandles: new Set([bed.handle]) }).errors.some(e => /^Already in the store/.test(e)));
  assert(B.checkProduct(bed, { fix, existsSkus: new Set([bed.variants[0].sku]) }).errors.some(e => /^Already in the store/.test(e)));
  assert.deepStrictEqual(B.checkProduct(bed, { fix, existsSkus: new Set(['UD-1-2']) }).errors, []);
  assert.deepStrictEqual(B.ownSkus(bed), bed.variants.map(v => v.sku));
});

// ── Barcodes ──
t('barcodes: valid GTIN kept, bad ones refused with a reason', () => {
  assert.deepStrictEqual(B.checkBarcode('5056000000002').ok, true);
  assert.strictEqual(B.checkBarcode('5056000000002').type, 'EAN');
  assert.strictEqual(B.checkBarcode('5.056E+12').ok, false);
  assert.strictEqual(B.checkBarcode('5056000000007').ok, false);   // wrong check digit
  assert.strictEqual(B.checkBarcode('0000000000000').ok, false);
  assert(B.checkBarcode('').empty);
});

// ── Metafields ──
t('metafield values converted to the definition type; unknown keys skipped', () => {
  assert.strictEqual(B.convertMetafield('12', 'number_integer').value, '12');
  assert.strictEqual(B.convertMetafield('yes', 'boolean').value, 'true');
  assert.strictEqual(B.convertMetafield('a, b', 'list.single_line_text_field').value, JSON.stringify(['a', 'b']));
  const p = { ...bed, metafields: { 'custom.color': 'White', 'nope.key': 'x', 'mm-google-shopping.condition': 'new' } };
  const r = B.productMetafields(p, new Map([['custom.color', 'single_line_text_field']]));
  assert(r.metafields.some(m => m.key === 'color' && m.value === 'White'));
  assert(r.metafields.some(m => m.namespace === 'mm-google-shopping' && m.key === 'condition' && m.value === 'New'));
  assert(r.skipped.some(s => s.key === 'nope.key'));
});

// ── productSet payload ──
const input = B.productSetInput(chest, { fix: fixes.get(chest.handle), category: B.categoryFor(chest.type, B.categoryOrder(chest)), metafields: [],
  stock: B.stockFor(chest, new Map([['UD-1282233', { qty: 3, status: 'IN STOCK', due: '' }]])), locationId: 'gid://shopify/Location/1', currency: 'GBP',
  collections: ['gid://shopify/Collection/9'], vendor: 'Kelston House', barcodesField: 'barcode', record: { runId: 'run-x' } });
t('product is always DRAFT, price exact, compare-at only in the metafield', () => {
  assert.strictEqual(input.status, 'DRAFT');
  const v = input.variants[0];
  assert.strictEqual(v.price, chest.variants[0].price);
  assert.strictEqual(v.compareAtPrice, undefined);
  const ca = v.metafields.find(m => m.key === 'cfs_compare_at_price');
  assert.strictEqual(ca.type, 'money');
  assert.deepStrictEqual(JSON.parse(ca.value), { amount: Number(chest.variants[0].compareAt).toFixed(2), currency_code: 'GBP' });
  assert.strictEqual(v.optionValues[0].name, 'Lime White', '"Default" fixed in the payload');
  assert.deepStrictEqual(input.collections, ['gid://shopify/Collection/9']);
  assert(input.metafields.some(m => m.namespace === 'ud_brand_import' && m.key === 'record'));
  assert.strictEqual(input.handle, chest.handle);
});
t('CSV Status / Published columns ignored', () => {
  const live = B.groupProducts(rows.map(r => ({ ...r, Status: 'active', Published: 'TRUE' })));
  assert.strictEqual(B.productSetInput(live[0], { fix: B.fixDefaults(live, {}).get(live[0].handle), metafields: [], currency: 'GBP', vendor: 'Kelston House' }).status, 'DRAFT');
});

// ── Collections ──
t('collections: range manual, brand-category smart (tag + vendor), existing found', () => {
  const store = [{ id: 'gid://shopify/Collection/1', title: 'Beds', handle: 'beds', smart: true, tags: ['Beds'], vendors: [] }];
  const cols = B.planCollections(products, { vendor: 'Kelston House', code: 'KH', store });
  const range = cols.find(c => c.kind === 'range');
  assert.strictEqual(range.title, 'Urban Deco Solana'); assert.strictEqual(range.smart, false);
  assert.strictEqual(cols.find(c => c.kind === 'category' && c.title === 'Beds').status, 'exists');
  assert(!cols.some(c => c.kind === 'brand-category'), 'a real range is not a brand-category group');
  // CFS "range" that is really a category ("Kelston House Beds") → smart brand + category collection
  const bc = B.planCollections([{ ...bed, range: 'Kelston House Beds' }], { vendor: 'Kelston House', code: 'KH', store }).find(c => c.kind === 'brand-category');
  assert.strictEqual(bc.title, 'Urban Deco KH Beds');
  assert.deepStrictEqual(bc.rule, { tags: ['Beds'], vendor: 'Kelston House' });
  assert(!cols.some(c => B.isSeasonal(c.title)));
  // range name owned by another brand → brand appended
  const store2 = [...store, { id: 'gid://shopify/Collection/2', title: 'Urban Deco Solana', handle: 'urban-deco-solana', smart: false, tags: [], vendors: [] }];
  const cols2 = B.planCollections(products, { vendor: 'Kelston House', code: 'KH', store: store2, rangeOwners: new Map([[B.normTitle('Urban Deco Solana'), new Set(['Urban Deco'])]]) });
  assert.strictEqual(cols2.find(c => c.kind === 'range').title, 'Urban Deco Solana Kelston House');
});

// ── Photos from the export (when the CFS photo feed doesn't have the product) ──
t('export photos turned into feed records only for products missing from the feed', () => {
  const recs = B.exportPhotoRecords(bed, fixes.get(bed.handle), ['642060']);
  assert(recs.get('642060').mainImage);
  assert.strictEqual(recs.get('642060').fromExport, true);
  assert.strictEqual(B.exportPhotoRecords(bed, fixes.get(bed.handle), []).size, 0);
});

console.log(`\nbrandImport: ${n} passed`);
