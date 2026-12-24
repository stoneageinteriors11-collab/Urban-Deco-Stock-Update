// node test/stockPricingRoute.test.js — preview, apply (dry + live) and undo against a fake Shopify
const assert = require('assert');
const http = require('http');
const express = require('express');
const S = require('../routes/brandsync')._shared;

const writes = [];
const variants = {   // Edinboro-style set: 2 / 4 chairs, plus one draft product that must never appear
  v2: { id: 'v2', sku: 'UD-1-2', title: '2 Chairs', price: '500.00', product: { id: 'p1', title: 'Chair set', status: 'ACTIVE', vendor: 'Giner Y Colomer' } },
  v4: { id: 'v4', sku: 'UD-1-4', title: '4 Chairs', price: '1000.00', product: { id: 'p1', title: 'Chair set', status: 'ACTIVE', vendor: 'Giner Y Colomer' } },
};
S.graphqlClient = () => ({});
S.gql = async (c, q, v) => {
  if (q.includes('productVendors')) return { productVendors: { pageInfo: { hasNextPage: false }, nodes: ['Giner Y Colomer', 'Urban Deco'] } };
  if (q.includes('brandProducts')) return { products: { pageInfo: { hasNextPage: false }, nodes: [
    { id: 'p1', title: 'Chair set', status: 'ACTIVE', vendor: 'Giner Y Colomer', variants: { pageInfo: { hasNextPage: false }, nodes: [{ id: 'v2', sku: 'UD-1-2', title: '2 Chairs', price: variants.v2.price }, { id: 'v4', sku: 'UD-1-4', title: '4 Chairs', price: variants.v4.price }] } },
    { id: 'p2', title: 'Old draft', status: 'DRAFT', vendor: 'Giner Y Colomer', variants: { pageInfo: { hasNextPage: false }, nodes: [{ id: 'v9', sku: 'UD-9', title: 'Default Title', price: '5.00' }] } }] } };
  if (q.includes('currentPrices')) return { nodes: v.ids.map(i => variants[i]) };
  if (q.includes('setPrice')) { const x = v.variants[0]; writes.push(x); variants[x.id].price = x.price; return { productVariantsBulkUpdate: { userErrors: [] } }; }
};
S.sleep = async () => {}; S.startKeepAwake = S.stopKeepAwake = () => {};

const app = express(); app.use(express.json()); app.use('/s', require('../routes/stockpricing'));
const srv = app.listen(0, async () => {
  const req = (method, path, body) => new Promise(done => {
    const r = http.request({ port: srv.address().port, path, method, headers: { 'Content-Type': 'application/json' } }, res => {
      let t = ''; res.on('data', d => { t += d; });
      res.on('end', () => done((res.headers['content-type'] || '').includes('event-stream') ? t.split('\n\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6))) : { status: res.statusCode, ...JSON.parse(t) }));
    });
    r.end(body ? JSON.stringify(body) : undefined);
  });
  try {
    assert.deepStrictEqual((await req('GET', '/s/vendors')).vendors, ['Giner Y Colomer', 'Urban Deco']);
    assert.deepStrictEqual((await req('GET', '/s/skus?vendor=Giner%20Y%20Colomer')).skus, ['UD-1-2', 'UD-1-4']);   // the draft product is not listed
    const cfs = { products: [], variants: [
      { productId: '1', sku: 'UD-1-2', option: '2 Chairs', price: '529.99', reqQty: 2, order: 2, cost: '200' },
      { productId: '1', sku: 'UD-1-4', option: '4 Chairs', price: '1059.98', reqQty: 4, order: 3, cost: '400' }] };
    const bad = await req('POST', '/s/preview', { mode: 'sale', vendor: 'Giner Y Colomer', params: { cfsPct: 'x', shopifyPct: 1 }, ...cfs });
    assert.strictEqual(bad.status, 400);
    const pv = await req('POST', '/s/preview', { mode: 'sale', vendor: 'Giner Y Colomer', params: { cfsPct: 0, shopifyPct: 0 }, ...cfs });
    assert.deepStrictEqual(pv.rows.map(r => [r.sku, r.newPrice, r.status]), [['UD-1-2', 529.99, 'Different'], ['UD-1-4', 1059.98, 'Different']]);
    assert.strictEqual(pv.activeProducts, 1);
    const dry = await req('POST', '/s/apply', { previewId: pv.previewId, skus: ['UD-1-2', 'UD-1-4'], dryRun: true });
    assert.deepStrictEqual([dry.filter(e => e.type === 'progress').map(e => e.row.status), writes.length], [['dry_run', 'dry_run'], 0]);
    const live = await req('POST', '/s/apply', { previewId: pv.previewId, skus: ['UD-1-2', 'UD-1-4'], dryRun: false });
    assert.deepStrictEqual(writes.map(w => [w.id, w.price]), [['v2', '529.99'], ['v4', '1059.98']]);
    const undo = live.filter(e => e.type === 'undo-entry').map(e => e.entry);
    assert.deepStrictEqual(undo.map(e => [e.sku, e.before, e.after]), [['UD-1-2', '500.00', '529.99'], ['UD-1-4', '1000.00', '1059.98']]);
    // running it again changes nothing (already those prices)
    const again = await req('POST', '/s/apply', { previewId: pv.previewId, skus: ['UD-1-2'], dryRun: false });
    assert.deepStrictEqual(again.filter(e => e.type === 'progress').map(e => e.row.status), ['skipped']);
    assert.strictEqual((await req('POST', '/s/apply', { previewId: 'nope', skus: ['UD-1-2'] })).status, 400);
    // undo restores, and leaves a price someone changed since
    variants.v4.price = '1234.00';
    const un = await req('POST', '/s/undo', { entries: undo });
    assert.deepStrictEqual(un.filter(e => e.type === 'progress').map(e => e.row.status), ['restored', 'skipped']);
    assert.strictEqual(variants.v2.price, '500.00');
    // cost tab: cost 200 × 2.5 = 500 → 499.99; ×2 for 4 chairs
    const cost = await req('POST', '/s/preview', { mode: 'cost', vendor: 'Giner Y Colomer', params: { markup: 2.5 }, ...cfs });
    assert.deepStrictEqual(cost.rows.map(r => [r.newPrice, r.source]), [[499.99, 'Cost Price'], [999.98, 'Cost Price']]);
    console.log('stockPricingRoute tests passed');
  } catch (e) { console.error('FAILED', e); process.exitCode = 1; }
  srv.close(); setTimeout(() => process.exit(), 100);
});
