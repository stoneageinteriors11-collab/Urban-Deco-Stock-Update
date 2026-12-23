// node test/richmondPrices.test.js
const assert = require('assert');
const R = require('../utils/richmondPrices');

assert.deepStrictEqual(['£  2595', '£ 1,249.50', 975, '', null, 'POA'].map(R.parsePrice), [2595, 1249.5, 975, null, null, null]);
assert.deepStrictEqual(R.config({}).missing, ['RICHMOND_TOKEN', 'RICHMOND_CUSTOMER_ID', 'RICHMOND_USER_ID']);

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
  // item 210432 as Richmond sends it
  const one = { get: async () => ({ status: 200, data: { total: 1, errors: [], data: [{ code: 210432, name: 'X', localCurrencyPrice: '£200.00', localCurrencyDiscountPrice: '£120.00', localCurrencyRetailPrice: '£435.00', localCurrencyDiscountRetailPrice: '£260.00' }] } }) };
  const r1 = (await R.fetchRichmond({ token: 't', customerId: 'c', userId: 'u' }, () => {}, one)).get('210432');
  assert.deepStrictEqual([r1.purchase, r1.purchaseDiscount, r1.rrp, r1.rrpDiscount, r1.list, r1.priceSource], [200, 120, 435, 260, 260, 'Discount RRP']);
  const none = { get: async () => ({ status: 200, data: { total: 1, errors: [], data: [{ code: 210432, localCurrencyRetailPrice: '£435.00', localCurrencyDiscountRetailPrice: '£0.00' }] } }) };
  const r2 = (await R.fetchRichmond({ token: 't', customerId: 'c', userId: 'u' }, () => {}, none)).get('210432');
  assert.deepStrictEqual([r2.list, r2.priceSource], [435, 'RRP']);
  const oldApi = { get: async () => ({ status: 200, data: { total: 1, errors: [], data: [{ code: 7, salesprice: '£  975' }] } }) };
  const r3 = (await R.fetchRichmond({ token: 't', customerId: 'c', userId: 'u' }, () => {}, oldApi)).get('7');
  assert.deepStrictEqual([r3.list, r3.priceSource], [975, 'List price (no RRP sent)']);
  const raw = await R.fetchRaw({ token: 't', customerId: 'c', userId: 'u' }, () => {}, one);
  assert.deepStrictEqual([raw.modes.listPrices.length, raw.modes.customerPrices.length], [1, 1]);
  assert.strictEqual(raw.modes.listPrices[0].localCurrencyRetailPrice, '£435.00');
  // fetch: pages until total, both price modes; "£" text becomes a number
  const calls = [];
  const http = { get: async (url) => {
    const u = new URL(url), customer = u.searchParams.get('showCustomerPrice') === 'true', page = Number(u.searchParams.get('page'));
    calls.push([customer, page]);
    assert.strictEqual(u.searchParams.get('pageSize'), '250');
    const item = (code, list, net) => ({ code, name: `Item ${code}`, localCurrencyPrice: '£100.00', localCurrencyDiscountPrice: '£60.00', localCurrencyRetailPrice: `£${list}.00`, localCurrencyDiscountRetailPrice: 0, priceNet: customer ? net : null, eanCode: 1 });
    return { status: 200, data: { total: 3, errors: [], data: page === 1 ? [item(210238, 975, 490), item(300, 100, 50)] : [item(404, 10, 5)] } };
  } };
  const richmond = await R.fetchRichmond({ token: 't', customerId: 'c', userId: 'u' }, () => {}, http);
  assert.strictEqual(calls.length, 4);
  assert.deepStrictEqual([...richmond.values()].map(r => [r.code, r.list, r.customer]), [['210238', 975, 490], ['300', 100, 50], ['404', 10, 5]]);
  await assert.rejects(R.fetchRichmond({ token: 'x' }, () => {}, { get: async () => ({ status: 401, data: {} }) }), /expired/);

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
