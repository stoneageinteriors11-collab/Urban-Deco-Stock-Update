// node test/richmondPrices.test.js
const assert = require('assert');
const R = require('../utils/richmondPrices');

assert.deepStrictEqual(['£  2595', '£ 1,249.50', 975, '', null, 'POA'].map(R.parsePrice), [2595, 1249.5, 975, null, null, null]);
assert.deepStrictEqual(R.config({}).missing, ['RICHMOND_API_KEY']);
assert.deepStrictEqual(R.config({ RICHMOND_API_KEY: 'k' }).missing, []);

// the feed: product code → SKU (a variant's own code → the variant SKU)
const codeToSku = R.skuByCode([
  { productId: 600727, productCode: '210238', variants: [] },
  { productId: 5, productCode: '9', variants: [{ variantId: 77, productCode: '300' }] },
]);
assert.deepStrictEqual([...codeToSku], [['210238', 'UD-600727'], ['300', 'UD-5-77']]);

// the price Shopify gets: discount RRP when it is there and not 0, otherwise the RRP
assert.deepStrictEqual(R.chooseRrp(435, 260), { price: 260, source: 'Discount RRP' });
assert.deepStrictEqual(R.chooseRrp(435, 0), { price: 435, source: 'RRP' });
assert.deepStrictEqual(R.chooseRrp(435, null), { price: 435, source: 'RRP' });
assert.deepStrictEqual(R.chooseRrp(435, undefined), { price: 435, source: 'RRP' });
assert.deepStrictEqual(R.chooseRrp(null, null), { price: null, source: '' });

(async () => {
  const cfg = { token: 'k' };
  const mk = data => ({ get: async (url, o) => { assert.strictEqual(url, 'https://richmondinteriors.nl/api/v2/products/pricing'); assert.strictEqual(o.headers.Authorization, 'Bearer k'); return { status: 200, data }; } });
  // item 210432 as Richmond sends it
  const one = mk([{ itemCode: 210432, itemCodeOld: null, priceListId: 1, price: 230, localCurrencyPrice: '£200.00', localCurrencyDiscountPrice: '£120.00', localCurrencyRetailPrice: '£435.00', localCurrencyDiscountRetailPrice: '£260.00' }]);
  const r1 = (await R.fetchRichmond(cfg, () => {}, one)).get('210432');
  assert.deepStrictEqual([r1.purchase, r1.purchaseDiscount, r1.rrp, r1.rrpDiscount, r1.list, r1.priceSource, r1.codeOld], [200, 120, 435, 260, 260, 'Discount RRP', '']);
  const r2 = (await R.fetchRichmond(cfg, () => {}, mk([{ itemCode: 210432, localCurrencyRetailPrice: 435, localCurrencyDiscountRetailPrice: 0 }]))).get('210432');
  assert.deepStrictEqual([r2.list, r2.priceSource], [435, 'RRP']);
  // no pound fields (reseller currency EUR): no price, never the euro one
  const r3 = (await R.fetchRichmond(cfg, () => {}, mk([{ itemCode: 7, retailPrice: 500, discountRetailPrice: 400 }]))).get('7');
  assert.deepStrictEqual([r3.list, r3.priceSource, r3.noGbp], [null, 'No GBP price sent', true]);
  const raw = await R.fetchRaw(cfg, () => {}, one);
  assert.strictEqual(raw.pricing.length, 1);
  assert.strictEqual(raw.pricing[0].localCurrencyRetailPrice, '£435.00');
  await assert.rejects(R.fetchRichmond(cfg, () => {}, { get: async () => ({ status: 401, data: { errorMessage: 'Unauthorized' } }) }), /refused the API key/);
  await assert.rejects(R.fetchRichmond(cfg, () => {}, { get: async () => ({ status: 500, data: { errorMessage: 'boom' } }) }), /HTTP 500: boom/);
  const richmond = await R.fetchRichmond(cfg, () => {}, mk([
    { itemCode: 210238, itemCodeOld: '', localCurrencyRetailPrice: '£975.00', localCurrencyDiscountRetailPrice: '£0.00' },
    { itemCode: 300, localCurrencyRetailPrice: '£100.00' },
    { itemCode: 404, localCurrencyRetailPrice: '£10.00' }]));
  assert.deepStrictEqual([...richmond.values()].map(r => [r.code, r.list]), [['210238', 975], ['300', 100], ['404', 10]]);

  const shopify = new Map([
    ['UD-600727', { id: 'v1', productId: 'p1', title: 'Osteria Table', status: 'ACTIVE', price: '975.00', compareAt: null }],
    ['UD-5-77', { id: 'v2', productId: 'p2', title: 'Chair', status: 'ACTIVE', price: '120.00', compareAt: null }],
    ['UD-9-9', { id: 'v3', productId: 'p3', title: 'Only here', status: 'ACTIVE', price: '5.00', compareAt: null }],
  ]);
  shopify.get('UD-600727').price = 975; shopify.get('UD-5-77').price = 120; shopify.get('UD-9-9').price = 5;
  const { rows, summary } = R.compare(richmond, codeToSku, shopify);
  assert.deepStrictEqual(rows.map(r => [r.code || r.sku, r.status, r.diff, r.ratio]), [['210238', 'Same', 0, 1], ['300', 'Different', 20, 1.2], ['404', 'Not in the CFS feed', null, null], ['UD-9-9', 'Not matched', null, null]]);
  assert.deepStrictEqual(rows.map(r => r.kind), ['Product', 'Variant', 'Product', 'Variant']);
  assert.deepStrictEqual([summary.richmond, summary.same, summary.different, summary.noFeed, summary.unmatched], [3, 1, 1, 1, 1]);
  assert(/not in the CFS Richmond feed/.test(rows[3].reason));
  // reasons: not a UD SKU · feed has it but Richmond does not · no SKU at all
  const more = R.compare(new Map(), new Map([['500', 'UD-8']]), new Map([['UD-8', { price: 1, title: 'A' }], ['ABC', { price: 2, title: 'B' }]]), [{ price: 3, title: 'C', kind: 'Product' }]);
  assert.deepStrictEqual(more.rows.map(r => /code 500|format|no SKU/.exec(r.reason)[0]), ['code 500', 'format', 'no SKU']);
  // Richmond renumbered an item: the feed still has the old code, which Richmond keeps as code_Old
  const renum = new Map([['211640', { code: '211640', codeOld: '-WA-0012', name: 'Wall art', list: 675, customer: null }]]);
  const old = R.compare(renum, new Map([['-WA-0012', 'UD-647444']]), new Map([['UD-647444', { id: 'v', productId: 'p', title: 'Geisha', status: 'ACTIVE', price: 675 }]]));
  assert.deepStrictEqual([old.rows[0].sku, old.rows[0].status], ['UD-647444', 'Same']);
  assert.strictEqual(R.bySku(renum, new Map([['-WA-0012', 'UD-1']])).get('UD-1').code, '211640');
  console.log('richmondPrices tests passed');
})();
