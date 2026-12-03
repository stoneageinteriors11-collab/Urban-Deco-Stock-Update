// Import new brand route — fake CFS + fake Shopify, end to end (nothing real is called)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
process.env.SHOPIFY_STORE = 'mock.myshopify.com'; process.env.SHOPIFY_ACCESS_TOKEN = 'x';
delete process.env.SHOPIFY_API_VERSION;

const G = require('../utils/shopifyGql');
G.sleep = async () => {};                                   // no real waiting on THROTTLED
const B = require('../utils/brandImport');
const brands = require('../utils/brands');

// ── fake CFS ──
const CSV = fs.readFileSync(path.join(__dirname, 'fixtures/brand-import-kelston.txt'));
const LINK = 'https://www.choicefurnituresuperstore.co.uk/exports/shopify_export-kelston-house-249-1764500000.csv';
let pageHtml = `<title>Shopify Export — Kelston House (ID: 249)</title><a href="${LINK}">Download CSV</a>`;
const stockFeed = [
  { productId: 642060, productName: 'Solana Bed', stockStatus: 'IN STOCK', onHand: 0, deliveryTime: '5-7 days', dueDate: '',
    variants: [{ variantId: 17484152, stockStatus: 'IN STOCK', onHand: 4 }, { variantId: 17484153, stockStatus: 'OUT OF STOCK', onHand: 0, dueDate: '2027-01-10' }, { variantId: 17484154, stockStatus: 'IN STOCK', onHand: 0 }] },
  { productId: 1282233, productName: 'Solana Chest', stockStatus: 'IN STOCK', onHand: 2, deliveryTime: '5-7 days', dueDate: '', variants: [] },
];
const gets = [];
axios.get = async (url, opts = {}) => {
  gets.push(url);
  if (url === B.EXPORT_PAGE(249)) return { data: pageHtml };
  if (url === LINK) return { data: opts.responseType === 'arraybuffer' ? CSV : CSV.toString() };
  if (/productVariantStockJsonCFS\.php\?brandId=249/.test(url)) return { data: stockFeed };
  throw new Error('unexpected GET ' + url);
};

// ── fake Shopify ──
const shop = {
  meta: null, products: [{ id: 'gid://shopify/Product/1', handle: 'old-thing', title: 'Old Thing', vendor: 'Urban Deco', status: 'ACTIVE', skus: ['UD-999'], record: null }],
  collections: [{ id: 'gid://shopify/Collection/1', title: 'Beds', handle: 'beds', ruleSet: { appliedDisjunctively: false, rules: [{ column: 'TAG', relation: 'EQUALS', condition: 'Beds' }] }, record: null }],
  scopes: ['read_products', 'write_products', 'write_publications'], variantDefs: [], next: 100, sets: [], published: [], deleted: [], statusChanges: [], throttleNextSet: 1, mfSets: [],
};
const ok = data => ({ data: { data } });
const throttled = () => ({ data: { errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }],
  extensions: { cost: { requestedQueryCost: 100, throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 0, restoreRate: 100 } } } } });
const recOf = x => (x.record ? { id: 'mf', value: JSON.stringify(x.record) } : null);
const parseOr = q => [...q.matchAll(/(handle|sku):'((?:[^'\\]|\\.)*)'/g)].map(m => [m[1], m[2]]);
const heads = [];
axios.head = async url => { heads.push(url); return /\/images\/249\/3-.*\.jpg$/.test(url) ? { status: 200, headers: { 'content-type': 'image/jpeg' } } : { status: 404, headers: {} }; };
axios.post = async (url, body) => {
  const q = body.query, v = body.variables || {};
  if (/shop \{ id metafield/.test(q)) return ok({ shop: { id: 'gid://shopify/Shop/1', metafield: shop.meta ? { value: shop.meta } : null } });
  if (/metafieldsSet/.test(q)) {
    for (const m of v.m) {
      if (m.ownerId === 'gid://shopify/Shop/1') shop.meta = m.value;
      else if (/Collection\//.test(m.ownerId)) { const c = shop.collections.find(x => x.id === m.ownerId); if (c) { if (m.key === 'sort_order') c.sortOrder = m.value; if (m.key === 'brand') c.brand = m.value; } }
      else { const p = shop.products.find(x => x.id === m.ownerId); if (p) p.record = JSON.parse(m.value); }
      shop.mfSets.push(m);
    }
    return ok({ metafieldsSet: { userErrors: [] } });
  }
  if (/metafieldsDelete/.test(q)) {
    for (const m of v.m) { const c = shop.collections.find(x => x.id === m.ownerId); if (c) { if (m.key === 'sort_order') c.sortOrder = null; if (m.key === 'brand') c.brand = null; } }
    return ok({ metafieldsDelete: { userErrors: [] } });
  }
  if (/query colDetail/.test(q)) { const c = shop.collections.find(x => x.id === v.id); return ok({ collection: { id: c.id, title: c.title, handle: c.handle, descriptionHtml: '', sortOrder: null, templateSuffix: null, image: null, resourcePublications: { nodes: (c.pubs || []).map(id => ({ publication: { id } })) }, products: { nodes: (c.productTags || []).map(tags => ({ tags })) } } }); }
  if (/urlRedirectCreate/.test(q)) { shop.redirects = [...(shop.redirects || []), v.urlRedirect]; return ok({ urlRedirectCreate: { urlRedirect: { id: 'gid://shopify/UrlRedirect/1' }, userErrors: [] } }); }
  if (/urlRedirectDelete/.test(q)) { shop.redirects = []; return ok({ urlRedirectDelete: { deletedUrlRedirectId: v.id, userErrors: [] } }); }
  if (/collectionUpdate\(input/.test(q) && v.input.ruleSet) { const c = shop.collections.find(x => x.id === v.input.id); c.ruleSet = v.input.ruleSet; return ok({ collectionUpdate: { userErrors: [] } }); }
  if (/collectionUpdate/.test(q)) { const c = shop.collections.find(x => x.id === v.input.id); if (c) c.title = v.input.title; return ok({ collectionUpdate: { userErrors: [] } }); }
  if (/productVendors/.test(q)) return ok({ productVendors: { pageInfo: { hasNextPage: false }, nodes: ['Urban Deco', 'Kelston'] } });
  if (/metafieldDefinitionCreate/.test(q)) { shop.variantDefs.push(v.d); return ok({ metafieldDefinitionCreate: { createdDefinition: { id: 'd1' }, userErrors: [] } }); }
  if (/metafieldDefinitions/.test(q)) {
    const nodes = v.owner === 'PRODUCT'
      ? [{ namespace: 'custom', key: 'color', type: { name: 'single_line_text_field' } }, { namespace: 'custom', key: 'finish', type: { name: 'single_line_text_field' } },
        { namespace: 'custom', key: 'inoutstock', type: { name: 'single_line_text_field' } }]
      : shop.variantDefs.map(d => ({ namespace: d.namespace, key: d.key, type: { name: d.type } }));
    return ok({ metafieldDefinitions: { pageInfo: { hasNextPage: false }, nodes } });
  }
  if (/productSet\(/.test(q)) {
    if (shop.throttleNextSet > 0) { shop.throttleNextSet--; return throttled(); }
    const i = v.input, id = `gid://shopify/Product/${shop.next++}`;
    shop.sets.push(i);
    shop.products.push({ id, handle: i.handle, title: i.title, vendor: i.vendor, status: i.status, skus: i.variants.map(x => x.sku),
      record: JSON.parse(i.metafields.find(m => m.namespace === 'ud_brand_import').value) });
    return ok({ productSet: { product: { id, handle: i.handle, variants: { nodes: i.variants.map((x, k) => ({ id: `gid://shopify/ProductVariant/${shop.next * 10 + k}`, sku: x.sku })) } }, userErrors: [] } });
  }
  if (/productVariants\(first: 250/.test(q)) {
    const want = new Set(parseOr(v.q).map(x => x[1]));
    return ok({ productVariants: { nodes: shop.products.flatMap(p => p.skus.filter(s => want.has(s)).map(sku => ({ sku, product: { id: p.id, handle: p.handle, vendor: p.vendor } }))) } });
  }
  if (/products\(first: 250, query/.test(q)) {
    const want = new Set(parseOr(v.q).map(x => x[1]));
    return ok({ products: { nodes: shop.products.filter(p => want.has(p.handle)).map(p => ({ id: p.id, handle: p.handle })) } });
  }
  if (/currentAppInstallation/.test(q)) return ok({ currentAppInstallation: { accessScopes: shop.scopes.map(handle => ({ handle })) } });
  if (/shop \{ currencyCode \}/.test(q)) return ok({ shop: { currencyCode: 'GBP' }, locations: { nodes: [{ id: 'gid://shopify/Location/7', name: 'Shop' }] } });
  if (/products\(first: 1, query/.test(q)) return ok({ products: { nodes: [{ resourcePublications: { nodes: [{ publication: { id: 'gid://shopify/Publication/1' } }, { publication: { id: 'gid://shopify/Publication/2' } }] } }] } });
  if (/collections\(first: 10, query/.test(q)) return ok({ collections: { nodes: [{ title: 'Sideboards', ruleSet: { rules: [{ column: 'TAG' }] }, resourcePublications: { nodes: [{ publication: { id: 'gid://shopify/Publication/1' } }] } }] } });
  if (/collections\(first: 250/.test(q)) return ok({ collections: { pageInfo: { hasNextPage: false }, nodes: shop.collections.map(c => ({ ...c, importRecord: recOf(c), sortMf: c.sortOrder != null ? { value: c.sortOrder } : null, brandMf: c.brand ? { value: c.brand } : null })) } });
  if (/collection\(id: \$id\) \{ id title sortMf/.test(q)) { const c = shop.collections.find(x => x.id === v.id); return ok({ collection: c ? { id: c.id, title: c.title, sortMf: c.sortOrder != null ? { value: c.sortOrder } : null, brandMf: c.brand ? { value: c.brand } : null } : null }); }
  if (/collection\(id/.test(q)) return ok({ collection: { products: { nodes: [] } } });
  if (/collectionCreate/.test(q)) {
    const id = `gid://shopify/Collection/${shop.next++}`;
    shop.collections.push({ id, title: v.input.title, handle: v.input.handle, ruleSet: v.input.ruleSet || null, record: JSON.parse(v.input.metafields[0].value), products: v.input.products || [], image: v.input.image || null,
      sortOrder: v.input.metafields.find(m => m.key === 'sort_order')?.value ?? null, brand: v.input.metafields.find(m => m.key === 'brand')?.value ?? null });
    return ok({ collectionCreate: { collection: { id, title: v.input.title, handle: v.input.handle }, userErrors: [] } });
  }
  if (/collectionDelete/.test(q)) { shop.collections = shop.collections.filter(c => c.id !== v.input.id); shop.deleted.push(v.input.id); return ok({ collectionDelete: { deletedCollectionId: v.input.id, userErrors: [] } }); }
  if (/publishablePublish/.test(q)) { shop.published.push(v.id); return ok({ publishablePublish: { userErrors: [] } }); }
  if (/publishableUnpublish/.test(q)) { shop.published = shop.published.filter(x => x !== v.id); return ok({ publishableUnpublish: { userErrors: [] } }); }
  if (/productDelete/.test(q)) { shop.products = shop.products.filter(p => p.id !== v.input.id); shop.deleted.push(v.input.id); return ok({ productDelete: { deletedProductId: v.input.id, userErrors: [] } }); }
  if (/productUpdate/.test(q)) { const p = shop.products.find(x => x.id === v.product.id); p.status = v.product.status; shop.statusChanges.push(v.product); return ok({ productUpdate: { product: { id: p.id, status: p.status }, userErrors: [] } }); }
  if (/product\(id/.test(q)) { const p = shop.products.find(x => x.id === v.id); return ok({ product: p ? { id: p.id, handle: p.handle, title: p.title, vendor: p.vendor, status: p.status, mediaCount: { count: p.photos ?? 3 }, importRecord: recOf(p) } : null }); }
  if (/products\(first: 100/.test(q)) {
    const vendor = (v.q.match(/vendor:'([^']+)'/) || [])[1];
    return ok({ products: { pageInfo: { hasNextPage: false }, nodes: shop.products.filter(p => p.vendor === vendor).map(p => ({ id: p.id, handle: p.handle, title: p.title, vendor: p.vendor,
      status: p.status, createdAt: '2026-12-01T10:00:00Z', totalInventory: 4, mediaCount: { count: 3 }, variantsCount: { count: p.skus.length }, importRecord: recOf(p) })) } });
  }
  throw new Error('unexpected GraphQL ' + q.slice(0, 80));
};

// ── Image Sync stubbed (photo logic has its own tests) ──
const imageSync = require('../routes/imagesync');
const realPhotoPlan = imageSync.helpers.importPhotoPlan;
imageSync._getFeed = async () => ({ byId: new Map([['642060', {}], ['1282233', {}]]) });
let onApply = async () => {};
const applied = [], planCalls = [];
imageSync.helpers.importPhotoPlan = async ({ draft, extraRecords }) => (planCalls.push({ handle: draft.handle, extra: extraRecords.size }), null) || ({ plan: { ok: true, proposed: [{ src: 'https://cdn.example/a.jpg', alt: draft.options[0].values[0] }], groups: [] }, fromExport: [], feedSource: 'JSON feed' });
imageSync.helpers.importPhotoApply = async ({ productId }) => { applied.push(productId); await onApply(productId); return { state: 'done', counts: { upload: 3 }, fromExport: [] }; };

const route = require('../routes/brandimport');
route._sleep = async () => {};
const express = require('express');
const app = express(); app.use(express.json());
app.use('/api/brand-import', route);
const server = app.listen(0);
const P = p => `http://127.0.0.1:${server.address().port}/api/brand-import${p}`;
const post = async (p, body) => { const r = await fetch(P(p), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
let lastRunId = null;
const sse = async (p, body, onEvent = () => {}) => {
  const res = await fetch(P(p), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const reader = res.body.getReader(), dec = new TextDecoder(); let buf = ''; const evs = [];
  for (;;) {
    const { value, done } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    const parts = buf.split('\n\n'); buf = parts.pop();
    for (const x of parts) if (x.startsWith('data: ')) { const ev = JSON.parse(x.slice(6)); if (ev.type === 'run') lastRunId = ev.runId; evs.push(ev); await onEvent(ev); }
  }
  return { evs, last: evs[evs.length - 1] };
};
const runsBefore = new Set(fs.readdirSync(path.join(__dirname, '../uploads/brand-import/runs')));
let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log(`  ✓ ${name}`); };

(async () => {
  try {
    let sessionId;
    await t('find a brand by name and by CFS brand ID', async () => {
      let r = await post('/find', { query: 'kelston house' });
      assert.strictEqual(r.body.brandId, 249);
      r = await post('/find', { query: '249' }); assert.strictEqual(r.body.brandId, 249);
      r = await post('/find', { query: 'Nobody Brand' }); assert(r.body.notFound);
    });
    await t('export page without a link → plain error + link to the page + upload offered', async () => {
      const keep = pageHtml; pageHtml = '<p>Your export is being prepared</p>';
      const { last } = await sse('/load', { brandId: 249 });
      pageHtml = keep;
      assert.strictEqual(last.type, 'error');
      assert(/did not show a download link/.test(last.message), last.message);
      assert.strictEqual(last.exportPage, B.EXPORT_PAGE(249)); assert.strictEqual(last.canUpload, true);
    });
    await t('load: reads the link from the CFS page and downloads the file', async () => {
      const { last } = await sse('/load', { brandId: 249 });
      assert.strictEqual(last.type, 'done', JSON.stringify(last));
      assert.strictEqual(last.products, 2); assert.strictEqual(last.variants, 4);
      assert.strictEqual(last.brand.vendor, 'Kelston House'); assert.strictEqual(last.brand.code, 'KH');
      assert.deepStrictEqual(last.similarVendors, ['Kelston']);
      assert(gets.includes(LINK));
      sessionId = last.sessionId;
    });
    await t('upload of the wrong brand\'s file is refused', async () => {
      const fd = new FormData(); fd.append('brandId', '368');
      fd.append('file', new Blob([CSV]), 'shopify_export-kelston-house-249-1764500000.csv');
      const r = await fetch(P('/upload'), { method: 'POST', body: fd }); const j = await r.json();
      assert.strictEqual(r.status, 400); assert(/CFS brand 249, not 368/.test(j.error), j.error);
    });
    await t('confirm brand → saved in the shop metafield and added to the brand list', async () => {
      const r = await post('/brand', { sessionId, vendor: 'Kelston House', code: 'kh', rule: 'as-is' });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.deepStrictEqual(JSON.parse(shop.meta).map(b => [b.id, b.vendor, b.code, b.rule]), [[249, 'Kelston House', 'KH', 'as-is']]);
      assert.strictEqual(brands.getBrand(249).vendor, 'Kelston House');
    });
    let plan;
    await t('planner: both products ready, "Default" colour fixed, collections planned (read-only)', async () => {
      const writesBefore = shop.sets.length + shop.mfSets.length;
      const { last } = await sse('/plan', { sessionId });
      assert.strictEqual(last.type, 'done', JSON.stringify(last));
      plan = last;
      assert.deepStrictEqual(plan.rows.map(r => r.status), ['ready', 'ready']);
      const chest = plan.rows.find(r => /chest/.test(r.handle));
      assert.deepStrictEqual(chest.colours, ['Lime White']);
      assert(chest.warnings.some(w => /"Default" → "Lime White"/.test(w)));
      assert.strictEqual(plan.collections.find(c => c.kind === 'range').title, 'Urban Deco Solana');
      assert.strictEqual(plan.collections.find(c => c.title === 'Beds').status, 'exists');
      // where each product goes, from the store's real rules: the bed joins "Beds"; the chest has no category collection in this store
      const bedRow = plan.rows.find(r => /bed/.test(r.handle));
      assert(bedRow.collections.includes('Beds') && !bedRow.noHome, JSON.stringify(bedRow.collections));
      assert(bedRow.collections.includes('Urban Deco Solana (new)'), 'new range shown');
      assert(chest.noHome && chest.warnings.some(w => /Not in any existing category collection/.test(w)));
      assert(plan.rows.every(r => r.tags.includes('Kelston House Solana')), 'range tag for the smart range');
      assert(plan.rows.every(r => r.variantRows.length === r.variants && r.variantRows.every(v => !v.repeated)), 'variant list for the detail panel');
      assert.strictEqual(shop.sets.length + shop.mfSets.length, writesBefore, 'planner writes nothing');
    });
    await t('planner edit: staff colour wins, title change kept', async () => {
      const chest = plan.rows.find(r => /chest/.test(r.handle));
      const r = await post('/plan/edit', { sessionId, handle: chest.handle, colours: { Color: 'Antique White' }, title: 'Solana 5 Drawer Wide Chest' });
      assert.deepStrictEqual(r.body.row.colours, ['Antique White']); assert.strictEqual(r.body.row.title, 'Solana 5 Drawer Wide Chest');
      await post('/plan/edit', { sessionId, handle: chest.handle, colours: { Color: '' }, title: '' });   // back to the file's values
    });
    await t('Finish + Style product: "Needs checking", unticked, styles from the CFS feed, staff can change them', async () => {
      const s = route._sessions.get(sessionId);
      const chest = s.products.find(p => /chest/.test(p.handle));
      const mkv = (sku, value, price) => ({ ...chest.variants[0], sku, values: [value], price });
      const p = { ...chest, handle: 'volare-test', title: 'Volare Test Sideboard', optionNames: ['Color'],
        variants: [mkv('UD-1280681', 'Grey', '1308.99'), mkv('UD-166480-17228105', 'Default', '1308.99'), mkv('UD-166480-17228106', 'Default', '207.89')] };
      s.products.push(p);
      const keepStyles = s.plan.stock.styles;
      s.plan.stock.styles = new Map([['UD-166480-17228105', 'Buffet Sideboard Only'], ['UD-166480-17228106', 'Mirror Only']]);
      try {
        let r = await post('/plan/edit', { sessionId, handle: p.handle, colours: { Color: 'Walnut' } });
        assert.strictEqual(r.body.row.status, 'needs-check', JSON.stringify(r.body.row.errors));
        assert.strictEqual(r.body.row.include, false, 'unticked by default');
        assert.deepStrictEqual(r.body.row.layout.map(x => `${x.finish}/${x.style}`), ['Grey/Buffet Sideboard Only', 'Walnut/Buffet Sideboard Only', 'Walnut/Mirror Only']);
        r = await post('/plan/edit', { sessionId, handle: p.handle, styles: { 'UD-1280681': 'Sideboard' } });
        assert.strictEqual(r.body.row.layout[0].style, 'Sideboard'); assert.strictEqual(r.body.row.layout[0].source, 'typed by staff');
        assert.deepStrictEqual(r.body.row.errors, []);
        r = await post('/plan/edit', { sessionId, handle: p.handle, finishes: { 'UD-1280681': 'Venetian Grey' } });
        assert.strictEqual(r.body.row.layout[0].finish, 'Venetian Grey');
      } finally {
        s.products.splice(s.products.indexOf(p), 1); delete s.edits[p.handle]; s.plan.stock.styles = keepStyles;
        s.plan.fixes = require('../utils/brandImport').fixDefaults(s.products, { cfsName: sku => s.plan.stock?.names.get(sku) || null, edits: s.edits });
      }
    });
    await t('range pictures: the CFS ranges file is read and the range gets its picture', async () => {
      const bad = new FormData(); bad.append('sessionId', sessionId); bad.append('file', new Blob(['a,b\n1,2\n']), 'wrong.csv');
      let r = await fetch(P('/range-images'), { method: 'POST', body: bad });
      assert.strictEqual(r.status, 400); assert(/vTitle and vImage/.test((await r.json()).error));
      const fd = new FormData(); fd.append('sessionId', sessionId);
      fd.append('file', new Blob(['iRangeId,vTitle,vImage,eStatus\n11377,"Kelston House Solana",1793699934Kelston-House-Solana.jpg,Active\n']), 'ranges_export.csv');
      r = await fetch(P('/range-images'), { method: 'POST', body: fd }); const j = await r.json();
      assert.strictEqual(r.status, 200, JSON.stringify(j)); assert.strictEqual(j.ranges, 1); assert.strictEqual(j.matched, 1);
      const range = j.collections.find(c => c.kind === 'range');
      assert.strictEqual(range.image.src, 'https://images.choicefurnituresuperstore.co.uk/images/249/3-1793699934Kelston-House-Solana.jpg');
      plan.collections = j.collections;
    });
    let colRun, vendorName;
    await t('collections: dry run changes nothing; live creates the range (smart, tag = the brand range) unpublished with a run record', async () => {
      const key = plan.collections.find(c => c.kind === 'range').key;
      let { last } = await sse('/collections', { sessionId, keys: [key], dryRun: true });
      assert.strictEqual(last.type, 'done'); assert(last.log.find(x => x.kind === 'range').result.includes('Would create smart collection (tag = Kelston House Solana)'), JSON.stringify(last.log));
      assert(/get the next sort order numbers \(1\)/.test(last.log[0].result), last.log[0].result);
      assert.strictEqual(shop.collections.length, 1);
      ({ last } = await sse('/collections', { sessionId, keys: [key], dryRun: false }));
      assert.strictEqual(last.type, 'done', JSON.stringify(last));
      const made = shop.collections.find(c => c.title === 'Urban Deco Solana');
      assert(made && made.ruleSet && made.ruleSet.rules[0].condition === 'Kelston House Solana', 'smart range collection');
      assert.strictEqual(made.image?.src, 'https://images.choicefurnituresuperstore.co.uk/images/249/3-1793699934Kelston-House-Solana.jpg', 'range picture set');
      assert(/with the CFS range picture/.test(last.log.find(x => x.kind === 'range').result));
      assert.strictEqual(made.sortOrder, '1', 'first number after the store highest (none)'); assert.strictEqual(made.brand, 'Urban Deco');
      vendorName = made.record.vendor;
      assert.strictEqual(made.record.runId, last.runId);
      assert(!shop.published.includes(made.id), 'not published');
      colRun = last.runId;
    });
    await t('create dry run: preview only, nothing written', async () => {
      const { last, evs } = await sse('/create', { sessionId, handles: plan.rows.map(r => r.handle), dryRun: true });
      assert.strictEqual(last.type, 'done', JSON.stringify(last)); assert.strictEqual(last.counts.wouldCreate, 2);
      assert.strictEqual(shop.sets.length, 0); assert.strictEqual(shop.variantDefs.length, 0);
      const bed = evs.find(e => e.type === 'product' && /bed/.test(e.handle));
      assert.strictEqual(bed.preview.status, 'DRAFT');
      assert.deepStrictEqual(bed.preview.variants.map(v => v.quantity), [4, 0, 5], 'stock as-is; IN STOCK with 0 on hand → 5');
    });
    await t('CFS photo feed down → the export file\'s photos are used instead (not an error)', async () => {
      const keep = imageSync._getFeed;
      imageSync._getFeed = async () => { throw new Error('CFS image feed unavailable — JSON: 404; CSV: 403'); };
      planCalls.length = 0;
      const { last } = await sse('/create', { sessionId, handles: plan.rows.map(r => r.handle), dryRun: true });
      imageSync._getFeed = keep;
      assert.strictEqual(last.counts.wouldCreate, 2, JSON.stringify(last.counts));
      assert(planCalls.every(c => c.extra > 0), 'export photos passed for every product');
      // the real Image Sync helper carries on with the export photos when its own feed fails
      const r = await realPhotoPlan({ draft: { handle: 'x', title: 'X', options: [{ name: 'Color', values: ['White'] }], variants: [{ sku: 'UD-1', title: 'White', selectedOptions: [{ name: 'Color', value: 'White' }] }] },
        extraRecords: new Map([['1', { iProductId: '1', vSKU: 'UD-1', mainImage: 'https://images.example/1.jpg', galleryCount: 0, galleryImages: [], fromExport: true }]]), check: () => {} });
      assert(/export file/.test(r.feedSource), r.feedSource);
      assert.deepStrictEqual(r.fromExport, ['1']);
      await assert.rejects(realPhotoPlan({ draft: { handle: 'y', title: 'Y', options: [], variants: [] }, extraRecords: new Map() }), /unavailable/);
    });
    await t('re-check right before create: product added to the store meanwhile is skipped, never made twice', async () => {
      const bed = plan.rows.find(r => /bed/.test(r.handle));
      shop.products.push({ id: 'gid://shopify/Product/2', handle: 'someone-else', title: 'x', vendor: 'Kelston House', status: 'DRAFT', skus: [bed.ownSkus[1]], record: null });
      const { last, evs } = await sse('/create', { sessionId, handles: [bed.handle], dryRun: false });
      assert.strictEqual(last.counts.skipped, 1, JSON.stringify(last));
      assert(/Already in the store \(SKU UD-642060-17484153 on someone-else\)/.test(evs.find(e => e.type === 'product').message));
      assert.deepStrictEqual(evs.find(e => e.type === 'product').holders, ['someone-else'], 'which product already holds it');
      assert.strictEqual(shop.sets.length, 0);
      shop.products = shop.products.filter(p => p.handle !== 'someone-else');
    });
    await t('no sales-channel permission → live create stops with a plain message, nothing made', async () => {
      const keep = shop.scopes; shop.scopes = ['read_products', 'write_products'];
      const before = shop.sets.length;
      const { last } = await sse('/create', { sessionId, handles: plan.rows.map(r => r.handle), dryRun: false });
      shop.scopes = keep;
      const said = JSON.stringify(last);
      assert(/isn't allowed to set sales channels/.test(said) && /read_publications/.test(said) && /Nothing was created/.test(said), said);
      assert.strictEqual(shop.sets.length, before, 'nothing created');
    });
    let prodRun;
    await t('create live: DRAFT, compare-at metafield definition made, THROTTLED retried, channels set, photos added, in the range', async () => {
      let inflight = 0, maxInflight = 0;
      onApply = async () => { inflight++; maxInflight = Math.max(maxInflight, inflight); await new Promise(r => setTimeout(r, 30)); inflight--; };
      const { last } = await sse('/create', { sessionId, handles: plan.rows.map(r => r.handle), dryRun: false });
      onApply = async () => {};
      assert.strictEqual(last.type, 'done', JSON.stringify(last));
      assert(maxInflight >= 2, 'products are made at the same time (got ' + maxInflight + ' at once)');
      assert.strictEqual(last.counts.created, 2, JSON.stringify(last.counts));
      assert.strictEqual(shop.throttleNextSet, 0, 'THROTTLED once, then retried');
      assert.strictEqual(shop.variantDefs[0].key, 'cfs_compare_at_price'); assert.strictEqual(shop.variantDefs[0].type, 'money');
      assert(shop.sets.every(i => i.status === 'DRAFT'));
      // the range is smart (tag = Kelston House Solana) → products join it by their tag, nothing added by hand
      assert(shop.sets.every(i => i.tags.includes('Kelston House Solana')), 'range tag on every product');
      assert.strictEqual(applied.length, 2, 'photos for both');
      const made = shop.products.filter(p => p.record?.runId === last.runId);
      assert.strictEqual(made.length, 2);
      assert(made.every(p => shop.published.includes(p.id)), 'on the sales channels (still Draft)');
      const bedSet = shop.sets.find(i => /bed/.test(i.handle));
      assert.deepStrictEqual(bedSet.variants.map(v => v.inventoryQuantities[0].quantity), [4, 0, 5]);
      assert.strictEqual(bedSet.variants[0].compareAtPrice, undefined);
      prodRun = last.runId;
      // a second create of the same products is refused by the plan (status created)
      const again = await sse('/create', { sessionId, handles: plan.rows.map(r => r.handle), dryRun: false });
      assert.strictEqual(again.last.counts.created, 0); assert.strictEqual(shop.sets.length, 2);
    });
    await t('review list + "checked" tick saved on the product', async () => {
      const r = await (await fetch(P('/review?brandId=249'))).json();
      assert.strictEqual(r.products.length, 2, 'only imported products, not Old Thing');
      const id = r.products[0].id;
      const c = await post('/review/checked', { productId: id, checked: true });
      assert.strictEqual(c.body.checked, true);
      assert.strictEqual(shop.products.find(p => p.id === id).record.checked, true);
    });
    let actRun;
    await t('review summary: imported products by status (Draft waiting to be set Active)', async () => {
      const sm = await (await fetch(P('/review/summary?brandId=249'))).json();
      assert.deepStrictEqual(sm, { total: 2, draft: 2, active: 0, noPhotos: 0 });
    });
    await t('Set selected to Active: a product with no photos yet is left as Draft', async () => {
      const pr = shop.products.find(p => p.record); pr.photos = 0;
      const dry = await sse('/activate', { productIds: [pr.id], dryRun: true });
      assert.strictEqual(dry.last.counts.would, 0); assert.strictEqual(dry.last.counts.skipped, 1);
      const { last, evs } = await sse('/activate', { productIds: [pr.id], dryRun: false });
      assert.strictEqual(last.counts.activated, 0); assert.strictEqual(last.counts.skipped, 1); assert.strictEqual(pr.status, 'DRAFT');
      assert(evs.some(e => /No photos yet/.test(e.message || '')), 'plain-language reason shown');
      delete pr.photos;
    });
    await t('Set selected to Active: only imported drafts; existing products left alone', async () => {
      const ids = shop.products.filter(p => p.record).map(p => p.id);
      let { last } = await sse('/activate', { productIds: [...ids, 'gid://shopify/Product/1'], dryRun: true });
      assert.strictEqual(last.counts.would, 2); assert.strictEqual(shop.statusChanges.length, 0);
      ({ last } = await sse('/activate', { productIds: [...ids, 'gid://shopify/Product/1'], dryRun: false }));
      assert.strictEqual(last.counts.activated, 2); assert.strictEqual(last.counts.skipped, 1);
      assert.strictEqual(last.counts.notChecked, 1, 'one was not ticked as checked (warned, still done)');
      assert(shop.products.filter(p => p.record).every(p => p.status === 'ACTIVE'));
      assert.strictEqual(shop.products.find(p => p.id === 'gid://shopify/Product/1').status, 'ACTIVE');
      actRun = last.runId;
    });
    await t('undo activate → back to Draft', async () => {
      const { last } = await sse('/undo', { runId: actRun, dryRun: false });
      assert.strictEqual(last.type, 'done');
      assert(shop.products.filter(p => p.record).every(p => p.status === 'DRAFT'));
    });
    await t('publish created collections (dry run, live) and undo unpublishes', async () => {
      const cols = await (await fetch(P('/created-collections?brandId=249'))).json();
      assert.deepStrictEqual(cols.collections.map(c => c.title), ['Urban Deco Solana']);
      const id = cols.collections[0].id;
      let { last } = await sse('/publish-collections', { collectionIds: [id], dryRun: true });
      assert(!shop.published.includes(id));
      ({ last } = await sse('/publish-collections', { collectionIds: [id, 'gid://shopify/Collection/1'], dryRun: false }));
      assert(shop.published.includes(id)); assert(!shop.published.includes('gid://shopify/Collection/1'), 'existing collection left alone');
      await sse('/undo', { runId: last.runId, dryRun: false });
      assert(!shop.published.includes(id));
    });
    await t('runs listed, CSV log + download work', async () => {
      const r = await (await fetch(P('/runs'))).json();
      assert(r.runs.some(x => x.id === prodRun && x.kind === 'products' && x.entries === 2));
      const csv = await (await fetch(P(`/runs/${prodRun}/csv`))).text();
      assert(/solana-lime-white-french-style-bed-sizes-available/.test(csv) && /created/.test(csv));
      const dl = await (await fetch(P(`/runs/${prodRun}/download`))).json();
      assert.strictEqual(dl.type, 'ud-brand-import-run');
    });
    await t('lost run files are rebuilt from Shopify (server restart) and undo still works', async () => {
      const dir = path.join(__dirname, '../uploads/brand-import/runs');
      fs.unlinkSync(path.join(dir, prodRun + '.json')); fs.unlinkSync(path.join(dir, colRun + '.json'));
      const rb = await post('/runs/rebuild', { brandId: 249 });
      assert.strictEqual(rb.status, 200, JSON.stringify(rb.body));
      assert.strictEqual(rb.body.rebuilt, 2);
      const r = await (await fetch(P('/runs'))).json();
      assert(r.runs.some(x => x.id === prodRun && x.kind === 'products' && x.entries === 2));
      assert(r.runs.some(x => x.id === colRun && x.kind === 'collections' && x.entries === 1));
      const again = await post('/runs/rebuild', { brandId: 249 });
      assert.strictEqual(again.body.rebuilt + again.body.added, 0, 'second rebuild adds nothing');
    });
    await t('undo products: preview first, then deletes only what that run made', async () => {
      let { evs } = await sse('/undo', { runId: prodRun, dryRun: true });
      assert(evs.filter(e => e.type === 'item').every(e => e.status === 'dry_run'));
      assert.strictEqual(shop.deleted.length, 0);
      await sse('/undo', { runId: prodRun, dryRun: false });
      assert.strictEqual(shop.products.filter(p => p.record).length, 0);
      assert(shop.products.some(p => p.id === 'gid://shopify/Product/1'), 'existing product untouched');
      ({ evs } = await sse('/undo', { runId: prodRun, dryRun: false }));
      assert(evs.find(e => e.type === 'done').nothing, 'second undo has nothing to do');
      await sse('/undo', { runId: colRun, dryRun: false });
      assert(!shop.collections.some(c => c.title === 'Urban Deco Solana'));
      assert(shop.collections.some(c => c.title === 'Beds'), 'existing collection untouched');
    });
    await t('collection order: a collection added by hand goes to the end of the brand group, later ones move along, undo restores', async () => {
      const rec = { runId: 'run-20260101000000-aaaaaa', at: '2026-01-01T00:00:00Z', vendor: vendorName, kind: 'range', key: 'x' };
      shop.collections.push(
        { id: 'gid://shopify/Collection/501', title: 'Urban Deco Kelston Old', handle: 'old', ruleSet: null, record: rec, sortOrder: '10', brand: 'Urban Deco' },
        { id: 'gid://shopify/Collection/502', title: 'Urban Deco Someone Else', handle: 'else', ruleSet: null, record: null, sortOrder: '11', brand: 'Urban Deco' },
        { id: 'gid://shopify/Collection/503', title: 'Urban Deco Kelston Manual', handle: 'manual', ruleSet: null, record: { ...rec, key: 'y' }, sortOrder: null, brand: null },
        { id: 'gid://shopify/Collection/504', title: 'Hidden Old Thing', handle: 'hidden', ruleSet: null, record: null, sortOrder: null, brand: null });
      const pl = await (await fetch(P('/order/plan?brandId=249'))).json();
      assert.deepStrictEqual(pl.changes.map(c => [c.title, c.from, c.to]), [['Urban Deco Kelston Manual', null, 11], ['Urban Deco Someone Else', '11', 12]]);
      assert(pl.candidates.others.some(c => c.title === 'Hidden Old Thing'), 'unnumbered collections are only offered, never changed');
      let { last } = await sse('/order/apply', { brandId: 249, dryRun: true });
      assert.strictEqual(last.type, 'done'); assert.strictEqual(shop.collections.find(c => c.id.endsWith('/503')).sortOrder, null, 'dry run changes nothing');
      ({ last } = await sse('/order/apply', { brandId: 249, dryRun: false }));
      const g = id => shop.collections.find(c => c.id.endsWith('/' + id));
      assert.strictEqual(g(503).sortOrder, '11'); assert.strictEqual(g(503).brand, 'Urban Deco'); assert.strictEqual(g(502).sortOrder, '12'); assert.strictEqual(g(504).sortOrder, null);
      const again = await (await fetch(P('/order/plan?brandId=249'))).json(); assert.strictEqual(again.changes.length, 0, 'second check: nothing to do');
      const tick = await (await fetch(P('/order/plan?brandId=249&extra=gid://shopify/Collection/504'))).json();
      assert.deepStrictEqual(tick.changes.map(c => [c.title, c.to]), [['Hidden Old Thing', 13]], 'ticked unknown collection goes after everything');
      await sse('/undo', { runId: last.runId, dryRun: false });
      assert.strictEqual(g(503).sortOrder, null); assert.strictEqual(g(503).brand, null); assert.strictEqual(g(502).sortOrder, '11');
    });
    await t('collection order: each collection the app made can be unticked (skipped)', async () => {
      const id = 'gid://shopify/Collection/505';
      shop.collections.push({ id, title: 'Urban Deco Kelston Skipme', handle: 'skip', ruleSet: null, record: { runId: 'run-20260101000000-bbbbbb', at: '2026-01-01T00:00:00Z', vendor: vendorName, kind: 'range', key: 'z' }, sortOrder: null, brand: null });
      const all = await (await fetch(P('/order/plan?brandId=249'))).json();
      const mine = all.candidates.made.find(c => c.id === id);
      assert(mine && mine.kind === 'range' && !mine.skipped, 'listed, ticked by default'); assert(all.changes.some(c => c.id === id), 'ticked ones get a number');
      const sk = await (await fetch(P('/order/plan?brandId=249&skip=' + id))).json();
      assert(!sk.changes.some(c => c.id === id), 'unticked ones are left alone'); assert(sk.candidates.made.find(c => c.id === id).skipped);
      const { last } = await sse('/order/apply', { brandId: 249, skipIds: [id], dryRun: true });
      assert(!last.log.some(l => l.title === 'Urban Deco Kelston Skipme'), 'not in the dry run either');
    });
    await t('rename a collection the app made: preview, rename, undo', async () => {
      const id = 'gid://shopify/Collection/601';
      shop.collections.push({ id, title: 'Urban Deco Before', handle: 'before', ruleSet: null, record: { runId: 'run-20260101000000-cccccc', at: '2026-01-01T00:00:00Z', vendor: vendorName, kind: 'range', key: 'ren' }, sortOrder: null, brand: null });
      const call = async b => { const r = await fetch(P('/collections/rename'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }); return { status: r.status, j: await r.json() }; };
      const col = () => shop.collections.find(c => c.id === id);
      let r = await call({ collectionId: id, title: 'Urban Deco After', dryRun: true });
      assert.strictEqual(r.status, 200, JSON.stringify(r.j)); assert.strictEqual(col().title, 'Urban Deco Before', 'preview changes nothing');
      r = await call({ collectionId: id, title: 'Urban Deco After', dryRun: false });
      assert.strictEqual(col().title, 'Urban Deco After'); assert(r.j.runId);
      await sse('/undo', { runId: r.j.runId, dryRun: false });
      assert.strictEqual(col().title, 'Urban Deco Before');
    });
    await t('match to CFS: dry run changes nothing; live deletes the extra split with a redirect; undo puts it back', async () => {
      const split = { id: 'gid://shopify/Collection/701', title: 'Urban Deco Extra Split', handle: 'urban-deco-extra-split', ruleSet: { appliedDisjunctively: false, rules: [{ column: 'TAG', relation: 'EQUALS', condition: 'Desks' }] },
        record: { runId: 'run-20260101000000-dddddd', at: '2026-01-01T00:00:00Z', vendor: vendorName, kind: 'brand-category', key: 'bc:extra' }, sortOrder: null, brand: null, pubs: ['gid://shopify/Publication/1'], productTags: [] };
      shop.collections.push(split);
      const has = () => shop.collections.some(c => c.handle === split.handle);
      let { last, evs } = await sse('/collections/match', { sessionId, dryRun: true });
      assert.strictEqual(last.type, 'done', JSON.stringify(last)); assert(has(), 'dry run keeps it');
      assert(evs.some(e => e.action === 'Remove' && e.title === split.title && /Would delete/.test(e.message)), JSON.stringify(evs));
      const before = shop.collections.length;
      ({ last, evs } = await sse('/collections/match', { sessionId, dryRun: false }));
      assert.strictEqual(last.type, 'done', JSON.stringify(last)); assert.strictEqual(last.counts.errors, 0, JSON.stringify(evs)); assert(!has(), 'deleted');
      assert.strictEqual(shop.redirects.length, 1);
      await sse('/undo', { runId: last.runId, dryRun: false });
      assert(has(), 'put back'); assert.strictEqual(shop.redirects.length, 0); assert.strictEqual(shop.collections.length, before);
    });
    await t('Stop: the product being made is finished, the rest are not started', async () => {
      await sse('/plan', { sessionId });   // products were undone → ready again
      let stopped = false;
      lastRunId = null;
      onApply = async () => {
        if (stopped) return;
        stopped = true;
        for (let i = 0; i < 200 && !lastRunId; i++) await new Promise(r => setTimeout(r, 5));   // client reads the run id
        await post('/stop', { runId: lastRunId });
      };
      const before = shop.sets.length;
      const { last } = await sse('/create', { sessionId, handles: plan.rows.map(r => r.handle), dryRun: false, parallel: 1 });
      onApply = async () => {};
      assert.strictEqual(last.stopped, true, JSON.stringify(last));
      assert.strictEqual(last.counts.created, 1); assert.strictEqual(shop.sets.length - before, 1);
      await sse('/undo', { runId: last.runId, dryRun: false });
    });
    console.log(`\nbrandImportRoute: ${n} passed`);
  } catch (e) {
    console.error(e); process.exitCode = 1;
  } finally {
    server.close();
    const dir = path.join(__dirname, '../uploads/brand-import/runs');
    for (const f of fs.readdirSync(dir)) if (!runsBefore.has(f)) fs.unlinkSync(path.join(dir, f));
    setTimeout(() => process.exit(), 50);
  }
})();
