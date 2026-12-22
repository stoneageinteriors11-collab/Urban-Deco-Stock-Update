// node test/richmondApply.test.js  — price update and undo against a fake Shopify and fake Richmond
const assert = require('assert');
const http = require('http');
const express = require('express');
const S = require('../routes/brandsync')._shared;
const R = require('../utils/richmondPrices');

const writes = [];
const shop = {
  v1: { id: 'v1', sku: 'UD-1', price: '100.00', product: { id: 'p1', title: 'A', status: 'ACTIVE' } },
  v2: { id: 'v2', sku: 'UD-2', price: '50.00', product: { id: 'p2', title: 'B', status: 'DRAFT' } },
  v3: { id: 'v3', sku: 'UD-3', price: '20.00', product: { id: 'p3', title: 'C', status: 'ACTIVE' } },
};
S.graphqlClient = () => ({});
S.gql = async (c, q, v) => {
  if (q.includes('currentPrices')) return { nodes: v.ids.map(i => shop[i]) };
  if (q.includes('setPrice')) { writes.push(v.variants[0]); shop[v.variants[0].id].price = v.variants[0].price; return { productVariantsBulkUpdate: { userErrors: [] } }; }
};
S.sleep = async () => {}; S.startKeepAwake = S.stopKeepAwake = () => {};
R.config = () => ({ cfg: {}, missing: [] });
R.fetchRichmond = async () => new Map([['11', { code: '11', list: 120 }], ['12', { code: '12', list: 60 }], ['13', { code: '13', list: 20 }]]);
R.fetchFeed = async () => [1, 2, 3].map(i => ({ productId: i, productCode: String(10 + i), variants: [] }));

const app = express(); app.use(express.json()); app.use('/r', require('../routes/richmondprice'));
const srv = app.listen(0, async () => {
  const post = (path, body) => new Promise(done => {
    const req = http.request({ port: srv.address().port, path, method: 'POST', headers: { 'Content-Type': 'application/json' } }, res => {
      let t = ''; res.on('data', d => { t += d; }); res.on('end', () => done(t.split('\n\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)))));
    });
    req.end(JSON.stringify(body));
  });
  const rows = ev => ev.filter(e => e.type === 'progress').map(e => `${e.row.sku} ${e.row.status}`);
  try {
    const items = [{ variantId: 'v1', productId: 'p1', sku: 'UD-1' }, { variantId: 'v2', productId: 'p2', sku: 'UD-2' }, { variantId: 'v3', productId: 'p3', sku: 'UD-3' }];
    const dry = await post('/r/apply', { items, dryRun: true });
    assert.deepStrictEqual([rows(dry), writes.length], [['UD-1 dry_run', 'UD-2 skipped', 'UD-3 skipped'], 0]);   // draft and already-equal are skipped
    const live = await post('/r/apply', { items, dryRun: false });
    assert.deepStrictEqual([rows(live), writes], [['UD-1 updated', 'UD-2 skipped', 'UD-3 skipped'], [{ id: 'v1', price: '120.00' }]]);
    const undo = live.filter(e => e.type === 'undo-entry').map(e => e.entry);
    assert.deepStrictEqual(undo.map(e => [e.sku, e.before, e.after]), [['UD-1', '100.00', '120.00']]);
    shop.v1.price = '130.00';   // someone changes it in the meantime: undo leaves it
    assert.deepStrictEqual(rows(await post('/r/undo', { entries: undo })), ['UD-1 skipped']);
    shop.v1.price = '120.00';
    assert.deepStrictEqual(rows(await post('/r/undo', { entries: undo })), ['UD-1 restored']);
    assert.strictEqual(shop.v1.price, '100.00');
    console.log('richmondApply tests passed');
  } catch (e) { console.error(e); process.exitCode = 1; }
  srv.close(); process.exit(process.exitCode || 0);
});
