// Import new brand — pure logic on a small real CFS export (Kelston House, 2 products)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { parse } = require('csv-parse/sync');
const B = require('../utils/brandImport');

const rows = parse(fs.readFileSync(path.join(__dirname, 'fixtures/brand-import-kelston.txt'), 'utf8'),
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

t('repeated option values: the error says how many variants share which value', () => {
  const twin = { ...bed, variants: bed.variants.map(v => ({ ...v, values: v.values.map(() => 'Same') })) };
  const chk = B.checkProduct(twin, { fix: undefined, existsHandles: new Set(), existsSkus: new Set() });
  const e = chk.errors.find(x => /^Repeated option values/.test(x));
  assert(e && new RegExp(`${bed.variants.length} variants would all be "Same`).test(e) && /different value/.test(e), e);
});

t('Finish + Style: one colour sold in several CFS styles is split into two options', () => {
  const mkv = (sku, value, price) => ({ ...bed.variants[0], sku, values: [value], price, compareAt: '' });
  const p = { ...bed, handle: 'volare', title: 'Volare Italian Venetian Grey Sideboard', optionNames: ['Color'],
    variants: [mkv('UD-1280681', 'Grey', '1308.99'), mkv('UD-166480-17228105', 'Default', '1308.99'), mkv('UD-166480-17228106', 'Default', '207.89'), mkv('UD-166480-17228107', 'Default', '1516.89')] };
  const fix = { renames: { 0: { from: 'Default', to: 'Walnut Buffet', source: 'cfs-name', confidence: 'medium' } }, needs: [] };
  const names = { 'UD-166480-17228105': 'Buffet Sideboard Only', 'UD-166480-17228106': 'Mirror Only', 'UD-166480-17228107': 'Buffet Sideboard with Mirror' };
  const styleOf = sku => names[sku] || null;
  assert(B.checkProduct(p, { fix }).errors.some(e => /^Repeated/.test(e)), 'clashes as it is');
  const L = B.styleLayout(p, fix, { styleOf });
  assert.deepStrictEqual(L.optionNames, ['Finish', 'Style']);
  assert.deepStrictEqual(L.values, [['Grey', 'Buffet Sideboard Only'], ['Walnut', 'Buffet Sideboard Only'], ['Walnut', 'Mirror Only'], ['Walnut', 'Buffet Sideboard with Mirror']]);
  assert.strictEqual(L.rows[0].source, 'same price');
  const pp = B.applyLayout(p, L);
  assert.deepStrictEqual(B.checkProduct(pp, {}).errors.filter(e => /Repeated|Needs a colour/.test(e)), []);
  const input = B.productSetInput(pp, { fix: null, metafields: [], currency: 'GBP', vendor: 'Modum' });
  assert.deepStrictEqual(input.productOptions.map(o => o.name), ['Finish', 'Style']);
  assert.strictEqual(input.variants.length, 4);
  assert.deepStrictEqual(B.styleLayout(p, fix, { styleOf, styleEdits: { 'UD-1280681': 'Sideboard' } }).values[0], ['Grey', 'Sideboard'], 'staff edit wins');
  assert.deepStrictEqual(B.styleLayout(p, fix).values.slice(1).map(v => v[1]), ['Style 1', 'Style 2', 'Style 3'], 'no names in the feed → placeholders');
  assert.strictEqual(B.styleLayout(p, fix, { styleOf: () => 'Same' }), null, 'same style twice → stays an error');
  assert.strictEqual(B.styleLayout({ ...p, variants: p.variants.map(v => ({ ...v, price: '100' })) }, fix), null, 'no names + same prices → stays an error');
  assert.strictEqual(B.styleLayout({ ...p, optionNames: ['Color', 'Size'], variants: p.variants.map(v => ({ ...v, values: [v.values[0], 'One'] })) }, fix, { styleOf }), null, 'already two options');
  assert.strictEqual(B.styleLayout(bed, undefined, { styleOf }), null, 'normal product untouched');
  // own colour "Grey" + CFS finish name "Venetian Grey" → Venetian Grey; staff can change any finish
  const vg = { ...p, metafields: { ...p.metafields, 'custom.iproductid': '1280681', 'custom.finish': 'Venetian Grey' } };
  const L2 = B.styleLayout(vg, fix, { styleOf });
  assert.deepStrictEqual(L2.values[0], ['Venetian Grey', 'Buffet Sideboard Only']); assert.strictEqual(L2.rows[0].finishFrom, 'CFS finish name');
  assert.deepStrictEqual(B.styleLayout(vg, fix, { styleOf, finishEdits: { 'UD-166480-17228106': 'Dark Walnut' } }).values[2], ['Dark Walnut', 'Mirror Only']);
});

t('no colour found: created without a colour option (only when no variant has a real colour)', () => {
  const one = { ...bed, optionNames: ['Color'], variants: [{ ...bed.variants[0], values: ['Default'] }] };
  const bare = B.dropUnknownColour(one, undefined);
  assert.deepStrictEqual(bare.optionNames, ['Title']); assert.deepStrictEqual(bare.variants[0].values, ['Default Title']);
  assert.deepStrictEqual(B.checkProduct(bare, {}).errors.filter(e => /colour/i.test(e)), []);
  assert.deepStrictEqual(B.productSetInput(bare, { fix: null, metafields: [], currency: 'GBP', vendor: 'X' }).productOptions.map(o => o.name), ['Title']);
  // Color + Size, colour unknown everywhere → keep Size only
  const sized = { ...bed, optionNames: ['Color', 'Size'], variants: bed.variants.map((v, i) => ({ ...v, values: ['Default', `Size ${i}`] })) };
  assert.deepStrictEqual(B.dropUnknownColour(sized, undefined).optionNames, ['Size']);
  // a typed / found colour → nothing dropped
  assert.strictEqual(B.dropUnknownColour(one, { renames: { 0: { from: 'Default', to: 'Oak' } } }), null);
  // other variants have real colours → still needs a colour
  const mixed = { ...bed, optionNames: ['Color'], variants: [{ ...bed.variants[0], values: ['Default'] }, { ...bed.variants[1], values: ['Grey'] }] };
  assert.strictEqual(B.dropUnknownColour(mixed, undefined), null);
});
t('range pictures: CFS ranges file → 600×600 picture link, Active range wins', () => {
  const idx = B.rangeImageIndex([
    { vTitle: 'Kelston House Solana', vImage: 'old.jpg', eStatus: 'Inactive' },
    { vTitle: 'Kelston House Solana', vImage: '1793699934Kelston-House-Solana.jpg', eStatus: 'Active' },
    { vTitle: 'Giner Y Colomer &amp; Co', vImage: 'x.jpg', eStatus: 'Active' }, { vTitle: 'No Picture', vImage: '', eStatus: 'Active' }]);
  assert.strictEqual(idx.get(B.normTitle('Kelston House Solana')).image, '1793699934Kelston-House-Solana.jpg');
  assert(idx.has(B.normTitle('Giner Y Colomer & Co'))); assert(!idx.has(B.normTitle('No Picture')));
  assert.strictEqual(B.rangeImageUrl(249, '1793699934Kelston-House-Solana.jpg'), 'https://images.choicefurnituresuperstore.co.uk/images/249/3-1793699934Kelston-House-Solana.jpg');
});

// ── Collections ──
t('collections: range smart (tag = brand range), brand-category smart (tag + vendor), existing found', () => {
  const store = [{ id: 'gid://shopify/Collection/1', title: 'Beds', handle: 'beds', smart: true, tags: ['Beds'], vendors: [] }];
  const cols = B.planCollections(products, { vendor: 'Kelston House', code: 'KH', store });
  const range = cols.find(c => c.kind === 'range');
  assert.strictEqual(range.title, 'Urban Deco Solana'); assert.strictEqual(range.smart, true);
  assert.deepStrictEqual(range.rule, { tags: [bed.range] }); assert.strictEqual(range.ticked, true);
  assert(B.tagsFor(bed).includes(bed.range), 'every product carries its range tag');
  assert.strictEqual(cols.find(c => c.kind === 'category' && c.title === 'Beds').status, 'exists');
  assert(!cols.some(c => c.kind === 'brand-category'), 'a real range is not a brand-category group');
  // CFS "range" that is really a category ("Kelston House Beds") → smart brand + category collection
  const bc = B.planCollections([{ ...bed, range: 'Kelston House Beds' }], { vendor: 'Kelston House', code: 'KH', store }).find(c => c.kind === 'brand-category');
  assert.strictEqual(bc.title, 'Urban Deco KH Beds');
  assert.deepStrictEqual(bc.rule, { tags: ['Kelston House Beds'] });
  assert(!cols.some(c => B.isSeasonal(c.title)));
  // range name owned by another brand → brand appended
  const store2 = [...store, { id: 'gid://shopify/Collection/2', title: 'Urban Deco Solana', handle: 'urban-deco-solana', smart: false, tags: [], vendors: [] }];
  const cols2 = B.planCollections(products, { vendor: 'Kelston House', code: 'KH', store: store2, rangeOwners: new Map([[B.normTitle('Urban Deco Solana'), new Set(['Urban Deco'])]]) });
  assert.strictEqual(cols2.find(c => c.kind === 'range').title, 'Urban Deco KH Solana');
  // our range already exists as a smart collection on our range tag → found, not created again
  const store3 = [...store, { id: 'gid://shopify/Collection/3', title: 'Urban Deco Solana', handle: 'urban-deco-solana', smart: true, rules: [{ column: 'TAG', relation: 'EQUALS', condition: bed.range }] }];
  const r3 = B.planCollections(products, { vendor: 'Kelston House', code: 'KH', store: store3 }).find(c => c.kind === 'range');
  assert.strictEqual(r3.status, 'exists'); assert.strictEqual(r3.ticked, false);
  // same title, but smart on ANOTHER brand's tag → brand appended
  const store4 = [...store, { id: 'gid://shopify/Collection/4', title: 'Urban Deco Solana', handle: 'urban-deco-solana', smart: true, rules: [{ column: 'TAG', relation: 'EQUALS', condition: 'Livingfurn Solana' }] }];
  assert.strictEqual(B.planCollections(products, { vendor: 'Kelston House', code: 'KH', store: store4 }).find(c => c.kind === 'range').title, 'Urban Deco KH Solana');
});

// ── Existing collection rules (real store rules) ──
const RULESTORE = [
  { title: 'Hall Cabinets', smart: true, rules: [{ column: 'TAG', relation: 'EQUALS', condition: 'Hall Cabinets' }] },
  { title: 'Home Decor', smart: true, disjunctive: true, rules: ['Mirrors', 'Clocks', 'Vases', 'Decorative Items'].map(c => ({ column: 'TAG', relation: 'EQUALS', condition: c })) },
  { title: 'Vases', smart: true, rules: [{ column: 'TAG', relation: 'EQUALS', condition: 'Vases' }] },
  { title: 'Mirror', smart: true, rules: [{ column: 'TITLE', relation: 'CONTAINS', condition: 'Mirror' }, { column: 'TITLE', relation: 'NOT_CONTAINS', condition: 'Mirrored' }, { column: 'TITLE', relation: 'NOT_CONTAINS', condition: 'Table' }] },
  { title: 'Bar Table and Stools', smart: true, disjunctive: true, rules: ['Bar Table and Stools', 'Barstools'].map(c => ({ column: 'TAG', relation: 'EQUALS', condition: c })) },
  { title: 'All Bedroom', smart: true, disjunctive: true, rules: ['Bed', 'Chest', 'Stool'].map(c => ({ column: 'TITLE', relation: 'CONTAINS', condition: c })) },
  { title: 'Best Sellers', smart: true, rules: [{ column: 'TAG', relation: 'EQUALS', condition: 'Best Sellers' }] },
  { title: 'Urban Deco KH Beds', smart: true, rules: [{ column: 'TAG', relation: 'EQUALS', condition: 'Hall Cabinets' }, { column: 'VENDOR', relation: 'EQUALS', condition: 'Kelston House' }] },
];
const mk = (title, categories, tags = []) => ({ title, categories, tags, range: '', vendor: 'Mindy Brownes', type: '' });
t('tags: other CFS names, title words and decor added only when an existing collection uses that tag', () => {
  const st = B.storeTagSet(RULESTORE);
  assert(!st.has('best sellers'), 'promotion tags never added'); assert(!st.has('kelston house') && st.has('hall cabinets'));
  assert(B.tagsFor(mk('Oak Cabinet', ['Hallway Furniture', 'Storage', 'Hall Cabinets', 'Shoe Racks']), { storeTags: st }).includes('Hall Cabinets'));
  assert(!B.tagsFor(mk('Oak Cabinet', ['Hallway Furniture', 'Storage', 'Shoe Racks']), { storeTags: st }).includes('Shoe Racks'), 'no collection uses it → not added');
  assert(B.tagsFor(mk('Ribbed Glass Vase', ['Decorative Items', 'Home Accessories']), { storeTags: st }).includes('Vases'));
  assert(B.tagsFor(mk('Round Wall Mirror', ['Mirrors & Wall Art']), { storeTags: st }).includes('Mirrors'));
  assert(!B.tagsFor(mk('Mirrored Bedside Table', ['Bedside Tables']), { storeTags: st }).includes('Mirrors'), 'same exclusions as the Mirror collection');
  assert(B.tagsFor(mk('Gold Serving Tray', ['Serving Trays', 'Kitchen']), { storeTags: st }).includes('Decorative Items'));
  assert(!B.tagsFor(mk('Oak Dining Table', ['Dining Tables', 'Dining Room Furniture']), { storeTags: st }).includes('Decorative Items'));
  // furniture CFS lists under "Decorative Items" (pouffes, trunks, coat racks, footstools) stays out of Home Decor — on every path
  assert(!B.tagsFor(mk('Round Pouffe', ['Pouffes', 'Decorative Items']), { storeTags: st }).includes('Decorative Items'), 'main name');
  assert(!B.tagsFor(mk('Grey 8 Hooks Coat Rack', ['Living Room Furniture', 'Coat Racks', 'Decorative Items']), { storeTags: st }).includes('Decorative Items'), 'other name');
  assert(!B.tagsFor(mk('Leather Footstool', ['Decorative Items', 'Footstools'])).includes('Decorative Items'), 'even without store rules');
  assert(B.tagsFor(mk('Bloom Table Runner', ['Decorative Items', 'Ready Assembled Furniture']), { storeTags: st }).includes('Decorative Items'), 'a table runner is decor');
  assert(!B.tagsFor(mk('Gold Serving Tray', ['Serving Trays']), { storeTags: B.storeTagSet(RULESTORE.filter(c => c.title !== 'Home Decor')) }).includes('Decorative Items'),
    'Decorative Items only while Home Decor uses it');
  assert.deepStrictEqual(B.tagsFor(mk('Gold Serving Tray', ['Serving Trays'])), ['Serving Trays'], 'without store rules: unchanged');
});
t('planner: real rules decide where a product goes (tag OR lists, title rules, promotions ignored)', () => {
  const h = (title, tags) => B.homesFor({ title, tags, vendor: 'Kelston House', type: '' }, RULESTORE);
  assert.deepStrictEqual(h('Solana Barstool', ['Barstools']).category, ['Bar Table and Stools']);
  assert.deepStrictEqual(h('Solana Wall Mirror', []).category, ['Mirror']);
  assert.deepStrictEqual(h('Solana Mirrored Chest', []).category, [], 'Mirrored excluded');
  assert.deepStrictEqual(h('Solana Dressing Stool', ['Best Sellers']), { category: [], room: ['All Bedroom'] }, 'room only, promotion ignored');
  assert.deepStrictEqual(h('Vase', ['Vases']).category, ['Home Decor', 'Vases']);
  // a NEW name whose tag an existing OR-collection already takes → shown as existing
  const cols = B.planCollections([{ ...bed, categories: ['Barstools', 'Dining Room Furniture'] }], { vendor: 'Kelston House', code: 'KH', store: RULESTORE });
  const bs = cols.find(c => c.kind === 'category' && c.title === 'Barstools');
  assert.strictEqual(bs.status, 'exists'); assert.strictEqual(bs.existing.title, 'Bar Table and Stools');
});

// ── Photos from the export (when the CFS photo feed doesn't have the product) ──
t('export photos turned into feed records only for products missing from the feed', () => {
  const recs = B.exportPhotoRecords(bed, fixes.get(bed.handle), ['642060']);
  assert(recs.get('642060').mainImage);
  assert.strictEqual(recs.get('642060').fromExport, true);
  assert.strictEqual(B.exportPhotoRecords(bed, fixes.get(bed.handle), []).size, 0);
});

// ── Collection sort order + brand ──
const col = (title, sort, extra = {}) => ({ id: 'c-' + title, title, sortOrder: sort == null ? null : String(sort), brand: sort == null ? null : 'Urban Deco', tags: [], vendors: [], record: null, ...extra });
const VEN = ['Kelston House', 'Modum'];
const rec = (v, kind = 'range') => ({ vendor: v, kind, runId: 'run-1' });
t('sort order is compared as a number, not text', () => {
  assert.strictEqual(B.sortNum(col('a', 99)), 99); assert.strictEqual(B.sortNum(col('a', null)), null); assert.strictEqual(B.sortNum({ sortOrder: 'abc' }), null);
  const cols = [col('x', 99, { tags: ['Kelston House X'] }), col('y', 100, { tags: ['Kelston House Y'] }), col('n', null, { record: rec('Kelston House') })];
  assert.strictEqual(B.sortPlan(cols, 'Kelston House', VEN).changes[0].to, 101);
});
t('a brand with no block yet continues after the store highest, ranges first then brand + category, A-Z', () => {
  const cols = [col('Old', 322), col('Z range', null, { record: rec('Kelston House') }), col('A cat', null, { record: rec('Kelston House', 'brand-category') }), col('A range', null, { record: rec('Kelston House') })];
  const p = B.sortPlan(cols, 'Kelston House', VEN);
  assert.deepStrictEqual(p.changes.map(c => [c.title, c.to, c.brandTo]), [['A range', 323, 'Urban Deco'], ['Z range', 324, 'Urban Deco'], ['A cat', 325, 'Urban Deco']]);
  assert(p.notices.length);
});
t('a new range joins the END of the brand block and everything after the block moves along', () => {
  const cols = [col('Before', 5), col('K1', 299, { record: rec('Kelston House') }), col('K2', 300, { record: rec('Kelston House') }), col('K3', 305, { tags: ['Kelston House K3'] }),
    col('After1', 306), col('After2', 320), col('Modum new', null, { record: rec('Modum') }), col('K new', null, { record: rec('Kelston House') })];
  const p = B.sortPlan(cols, 'Kelston House', VEN);
  assert.deepStrictEqual(p.changes.map(c => [c.title, c.from, c.to]), [['K new', null, 306], ['After1', '306', 307], ['After2', '320', 321]]);
  assert.deepStrictEqual(p.block, { count: 3, start: 299, end: 305, newEnd: 306 });
});
t('gaps are only closed when asked, and not when other collections sit inside the block', () => {
  const cols = [col('K1', 10, { record: rec('Kelston House') }), col('K2', 14, { record: rec('Kelston House') }), col('After', 20)];
  assert.strictEqual(B.sortPlan(cols, 'Kelston House', VEN).changes.length, 0);
  const closed = B.sortPlan(cols, 'Kelston House', VEN, { closeGaps: true });
  assert.deepStrictEqual(closed.changes.map(c => [c.title, c.to]), [['K2', 11], ['After', 17]]);
  const inside = B.sortPlan([...cols, col('Between', 12)], 'Kelston House', VEN, { closeGaps: true });
  assert.strictEqual(inside.changes.length, 0); assert(/Gaps left/.test(inside.notices[0]));
});
t('collections with no number are only placed when the app made them or staff tick them', () => {
  const cols = [col('K1', 10, { record: rec('Kelston House') }), col('Hidden', null, { tags: ['Kelston House Hidden'] }), col('Loose', null)];
  assert.strictEqual(B.sortPlan(cols, 'Kelston House', VEN).changes.length, 0);
  const p = B.sortPlan(cols, 'Kelston House', VEN, { extraIds: ['c-Hidden', 'c-Loose'] });
  assert.deepStrictEqual(p.changes.map(c => [c.title, c.to]), [['Hidden', 11], ['Loose', 12]]);
});

t('skipped collections get no number; newOnly leaves earlier app-made ones alone', () => {
  const cols = [col('Old', 10), col('A', null, { record: rec('Kelston House') }), col('B', null, { record: rec('Kelston House') }), col('New', null, { id: null, record: rec('Kelston House') })];
  assert.deepStrictEqual(B.sortPlan(cols, 'Kelston House', VEN, { skipIds: ['c-A'] }).changes.map(c => c.title), ['B', 'New']);
  assert.deepStrictEqual(B.sortPlan(cols, 'Kelston House', VEN, { newOnly: true }).changes.map(c => [c.title, c.to]), [['New', 11]]);
});

t('an empty manual collection with the range name is not taken over; staff names and earlier app-made ones are honoured', () => {
  const prods = [{ handle: 'h1', tags: [], categories: [], range: 'Eleonora Barstools', type: '', variants: [] }];
  const store = [{ id: 'c1', title: 'Urban Deco Barstools', handle: 'humz', smart: false, rules: [], record: null }];
  const base = { vendor: 'Eleonora', code: 'EL', store };
  const range = o => B.planCollections(prods, { ...base, ...o }).find(c => c.cfsRange);
  const empty = range({ rangeOwners: new Map([[B.normTitle('Urban Deco Barstools'), new Set()]]) });
  assert.strictEqual(empty.kind, 'range');
    assert.strictEqual(empty.title, 'Urban Deco EL Barstools'); assert.strictEqual(empty.status, 'new'); assert.strictEqual(empty.clashWith, 'Urban Deco Barstools');
  const named = range({ names: { [empty.key]: 'My Stools' } });
  assert(named, 'still planned');
  const k = range({}).key, n = range({ names: { [k]: 'My Stools' } });
  assert.strictEqual(n.title, 'My Stools'); assert.strictEqual(n.status, 'new'); assert.strictEqual(n.ticked, true);
  const made = B.planCollections(prods, { ...base, store: [...store, { id: 'c2', title: 'Renamed Later', handle: 'x', smart: true, rules: [], record: { vendor: 'Eleonora', key: k } }] }).find(c => c.key === k);
  assert.strictEqual(made.title, 'Renamed Later'); assert.strictEqual(made.status, 'exists'); assert.strictEqual(made.appMade, true);
});

t('one CFS range = one collection: a mixed range is not split, and matching finds what to keep, fix, create and remove', () => {
  const prod = (handle, range, categories) => ({ handle, tags: [], range, categories, type: '', variants: [] });
  const prods = [prod('a', 'Eleonora Assorted', ['Desks']), prod('b', 'Eleonora Assorted', ['Bookcase']), prod('c', 'Eleonora Coffee Tables', ['Coffee Tables'])];
  const planned = B.planCollections(prods, { vendor: 'Eleonora', code: 'EL', store: [] }).filter(c => c.group === 'range');
  assert.deepStrictEqual(planned.map(c => [c.title, c.rule.tags]), [['Urban Deco EL Assorted', ['Eleonora Assorted']], ['Urban Deco EL Coffee Tables', ['Eleonora Coffee Tables']]]);
  const made = (id, title, tag) => ({ id, title, handle: id, smart: true, rules: [{ column: 'TAG', relation: 'EQUALS', condition: tag }, { column: 'VENDOR', relation: 'EQUALS', condition: 'Eleonora' }], record: { vendor: 'Eleonora', kind: 'brand-category', key: 'old-' + id } });
  const store = [made('d', 'Urban Deco EL Desks', 'Desks'), made('k', 'Urban Deco EL Coffee Tables', 'Coffee Tables'), { id: 'x', title: 'Desks', handle: 'x', smart: true, rules: [], record: null }];
  const m = B.matchRanges(planned, store, 'Eleonora');
  assert.deepStrictEqual([m.create.map(x => x.e.title), m.rerule.map(x => x.c.id), m.remove.map(c => c.id), m.check.length], [['Urban Deco EL Assorted'], ['k'], ['d'], 0]);
});

t('products whose title starts with "Clearance" are recognised', () => {
  assert(B.isClearance('Clearance - Moda Smoke Smoked Mirrored 2 Drawer Dressing Table'));
  assert(B.isClearance('  CLEARANCE: Texas Oak Console Table') && B.isClearance('Clearance Wave TV Unit'));
  assert(!B.isClearance('Texas Oak Console Table') && !B.isClearance('') && !B.isClearance(null) && !B.isClearance('The Clearance Cabinet'));
});

t('Urban Deco own brand (code UD, Humz): no code in the names, an existing collection is used, not duplicated', () => {
  const humz = { ...bed, range: 'Humz Milan Beige Marble', vendor: 'Humz' };
  const manual = { id: 'gid://shopify/Collection/9', title: 'Urban Deco Milan Beige Marble', handle: 'urban-deco-milan-beige-marble', smart: false, tags: [], vendors: [] };
  const owners = new Map([[B.normTitle(manual.title), new Set(['Urban Deco'])]]);
  const a = B.planCollections([humz], { vendor: 'Humz', code: 'UD', store: [manual], rangeOwners: owners }).find(c => c.kind === 'range');
  assert.strictEqual(a.title, 'Urban Deco Milan Beige Marble'); assert.strictEqual(a.status, 'exists'); assert.strictEqual(a.ticked, true, 'new products are added to it');
  assert(!a.clashWith, 'no "another brand" clash');
  const b = B.planCollections([humz], { vendor: 'Humz', code: 'UD', store: [] }).find(c => c.kind === 'range');
  assert.strictEqual(b.title, 'Urban Deco Milan Beige Marble'); assert.strictEqual(b.status, 'new');
  // any other brand still gets its code when the name is taken
  const c = B.planCollections([humz], { vendor: 'Humz', code: 'HU', store: [manual], rangeOwners: owners }).find(c => c.kind === 'range');
  assert.strictEqual(c.title, 'Urban Deco HU Milan Beige Marble');
  assert.strictEqual(B.brandCode('Humz'), 'UD');
});

t('Urban Deco own brand order: Humz goes after the store own Urban Deco collections, the rest move along in the same order', () => {
  const mk = (title, n, rec) => ({ id: rec ? 'gid://c/' + title : 'gid://c/' + title, title, sortOrder: n == null ? null : String(n), brand: 'Urban Deco', tags: [], vendors: [], record: rec ? { vendor: rec, kind: 'range' } : null });
  const cols = [mk('UD Milan White', 1), mk('UD Milan Grey', 2), mk('UD Foster Sofa', 3), mk('HN Osaka', 4, 'House Nordic'), mk('HN Kyoto', 5, 'House Nordic'),
    mk('Urban Deco HU B', 10, 'Humz'), mk('Urban Deco HU A', 11, 'Humz'), { ...mk('Urban Deco HU New', null, 'Humz'), id: null, key: 'rg:new' }];
  const vendors = ['House Nordic', 'Humz'];
  const run = c => B.sortPlan(c, 'Humz', vendors, { own: true });
  const p = run(cols);
  const to = Object.fromEntries(p.changes.map(c => [c.title, c.to]));
  assert.deepStrictEqual(to, { 'Urban Deco HU A': 4, 'Urban Deco HU B': 5, 'Urban Deco HU New': 10, 'HN Osaka': 11, 'HN Kyoto': 12 });
  assert(p.notices[0].includes('1–3') && p.own);
  // second run on the result: nothing left to change
  const applied = cols.map(c => { const ch = p.changes.find(x => x.title === c.title); return ch ? { ...c, sortOrder: String(ch.to), id: c.id || 'gid://c/new' } : c; });
  assert.strictEqual(run(applied).changes.length, 0);
  // the typed end number is used; a wrong one that finds nothing falls back to the normal plan
  assert.strictEqual(B.sortPlan(cols, 'Humz', vendors, { own: true, ownEnd: 2 }).block.end, 2);
});

t('products of Urban Deco own brand (UD / Humz) get the vendor Urban Deco; other brands keep theirs', () => {
  assert.strictEqual(B.productVendor({ vendor: 'Humz', code: 'UD' }), 'Urban Deco');
  assert.strictEqual(B.productVendor({ vendor: 'Humz', code: 'ud' }), 'Urban Deco');
  assert.strictEqual(B.productVendor({ vendor: 'Kelston House', code: 'KH' }), 'Kelston House');
  assert.strictEqual(B.productVendor({ vendor: 'Humz' }), 'Humz');
});

t('Urban Deco block end is read from the vendors of the products in each collection', () => {
  const ud = ['Urban Deco', 'Humz'];
  const items = [{ n: 1, vendors: ['Urban Deco', 'Urban Deco'] }, { n: 2, vendors: [] }, { n: 3, vendors: ['Humz'] },
    { n: 62, vendors: ['Urban Deco'] }, { n: 63, vendors: ['House Nordic', 'House Nordic'] }, { n: 64, vendors: ['Urban Deco'] }];
  assert.deepStrictEqual(B.ownBlockEnd(items, ud), { end: 62, stopped: true });
  assert.deepStrictEqual(B.ownBlockEnd(items.slice(0, 4), ud), { end: 62, stopped: false });   // no other brand seen: not sure
  assert.deepStrictEqual(B.ownBlockEnd([{ n: 5, vendors: ['House Nordic'] }], ud), { end: null, stopped: true });
  // a mixed collection still counts as Urban Deco's own
  assert.strictEqual(B.ownBlockEnd([{ n: 1, vendors: ['House Nordic', 'Urban Deco'] }, { n: 2, vendors: ['Limelight'] }], ud).end, 1);
});

t('own brand (UD): CFS "Humz X" range and tags become "Urban Deco X"; other brands unchanged', () => {
  const p = { handle: 'a', range: 'Humz Emerie Grey Marble', tags: ['Humz Emerie Grey Marble', 'Marble'] };
  assert.deepStrictEqual(B.ownTags(p, { vendor: 'Humz', code: 'UD' }), { handle: 'a', range: 'Urban Deco Emerie Grey Marble', tags: ['Urban Deco Emerie Grey Marble', 'Marble'] });
  assert.strictEqual(B.ownTags(p, { vendor: 'Humz', code: 'HU' }), p);
  const out = B.planCollections([{ ...B.ownTags(p, { vendor: 'Humz', code: 'UD' }), categories: [], title: 'x' }], { vendor: 'Humz', code: 'UD' });
  const range = out.find(c => c.group === 'range');
  assert.strictEqual(range.title, 'Urban Deco Emerie Grey Marble');
  assert.deepStrictEqual(range.rule, { tags: ['Urban Deco Emerie Grey Marble'] });
});

t('"Dining Sets", "Covers" and "Lounge Sets" ranges use the collections already in the store', () => {
  const tag = condition => [{ column: 'TAG', relation: 'EQUALS', condition }];
  const store = [
    { id: '1', title: 'Urban Deco HN Dining Sets', handle: 'a', smart: true, rules: tag('Dining Sets') },
    { id: '2', title: 'Urban Deco HN Covers', handle: 'b', smart: true, rules: tag('House Nordic Covers') },
    { id: '3', title: 'Urban Deco Lounge Sets', handle: 'c', smart: true, rules: tag('House Nordic Lounge Sets') },
  ];
  const products = ['Dining Sets', 'Covers', 'Lounge Sets'].map((n, i) => ({ handle: 'p' + i, title: n, range: 'House Nordic ' + n, categories: [], tags: [], metafields: {} }));
  const out = B.planCollections(products, { vendor: 'House Nordic', code: 'HN', store }).filter(c => c.group === 'range');
  assert.deepStrictEqual(out.map(c => [c.status, c.title]), store.map(c => ['exists', c.title]));
});

console.log(`\nbrandImport: ${n} passed`);
