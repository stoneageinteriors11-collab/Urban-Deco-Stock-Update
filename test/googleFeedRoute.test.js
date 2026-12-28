// node test/googleFeedRoute.test.js   (the Shopify calls are faked)
process.env.GOOGLE_FEED_KEY = 'feed-key-1';
process.env.CRON_SECRET = 'cron-1';
process.env.APP_URL = 'https://app.test';
const assert = require('assert');
const express = require('express');
const shared = require('../routes/brandsync')._shared;
const router = require('../routes/googlefeed');

const disc = (title, over = {}) => ({ id: 'd' + title, discount: Object.assign({ __typename: 'DiscountAutomaticBasic', title, status: 'ACTIVE', startsAt: '2026-05-01T08:42:43Z', endsAt: null,
  customerGets: { value: { __typename: 'DiscountPercentage', percentage: 0.15 }, items: { __typename: 'DiscountCollections', collections: { nodes: [{ id: 'gid://shopify/Collection/1', title: 'BF' }] } } },
  minimumRequirement: null, context: { __typename: 'DiscountBuyerSelectionAll' } }, over) });
const trade = disc('Trade Price - CFS', { context: { __typename: 'DiscountCustomers' } });

const shop = { discounts: [trade, disc('BOX15')], members: ['gid://shopify/Product/1', 'gid://shopify/Product/2'], expected: 3, meta: {}, calls: [] };
const variants = (pid, n) => Array.from({ length: n }, (_, i) => ({ id: `gid://shopify/ProductVariant/${pid}${i}`, price: '999.99', }));
shop.products = [
  { id: 'gid://shopify/Product/1', status: 'ACTIVE', publishedOnPublication: true, variants: { pageInfo: { hasNextPage: false }, nodes: variants(1, 2) } },
  { id: 'gid://shopify/Product/2', status: 'ACTIVE', publishedOnPublication: true, variants: { pageInfo: { hasNextPage: false }, nodes: variants(2, 1) } },
  { id: 'gid://shopify/Product/3', status: 'ACTIVE', publishedOnPublication: true, variants: { pageInfo: { hasNextPage: false }, nodes: variants(3, 1) } },   // not in the collection
];
shared.graphqlClient = () => ({});
shared.startKeepAwake = shared.stopKeepAwake = () => {};
shared.gql = async (client, query, vars = {}) => {
  shop.calls.push(query.slice(0, 40));
  if (/discountNodes/.test(query)) return { discountNodes: { nodes: shop.discounts } };
  if (/publications\(first/.test(query)) return { publications: { nodes: [{ id: 'gid://shopify/Publication/9', name: 'Online Store' }, { id: 'p2', name: 'Shop' }] } };
  if (/productsCount/.test(query)) return { productsCount: { count: shop.expected } };
  if (/products\(first: 15/.test(query)) { assert.strictEqual(vars.pub, 'gid://shopify/Publication/9'); return { products: { pageInfo: { hasNextPage: false }, nodes: shop.products } }; }
  if (/collection\(id/.test(query)) return { collection: { products: { pageInfo: { hasNextPage: false }, nodes: shop.members.map(id => ({ id })) } } };
  if (/google_feed_meta/.test(query) && /shop \{ id/.test(query)) return { shop: { id: 'gid://shopify/Shop/1', metafield: shop.meta.google_feed_meta ? { value: shop.meta.google_feed_meta } : null } };
  const part = query.match(/key: "(google_feed_part_\d+)"/);
  if (part) return { shop: { part: { value: shop.meta[part[1]] } } };
  if (/metafieldsSet/.test(query)) { for (const m of vars.m) { assert.strictEqual(m.type, 'json'); assert(m.value.length < 60000, 'a part stays small'); shop.meta[m.key] = m.value; } return { metafieldsSet: { userErrors: [] } }; }
  throw new Error('unexpected query: ' + query.slice(0, 80));
};

const reset = () => Object.assign(router._state, { loaded: false, text: '', mode: '', builtAt: null, offer: null, count: 0, warnings: [], lastDownloadAt: null, lastResult: null });

(async () => {
  const app = express(); app.use(express.json()); app.use('/api/google-feed', router);
  const server = app.listen(0);
  const url = p => `http://127.0.0.1:${server.address().port}/api/google-feed${p}`;
  const get = (p, h) => fetch(url(p), { headers: h });
  const post = (p, body, h = {}) => fetch(url(p), { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: JSON.stringify(body || {}) });

  // the Google link: its own key, nothing built yet
  assert.strictEqual((await get('/sale-prices.txt')).status, 401);
  assert.strictEqual((await get('/sale-prices.txt?key=wrong')).status, 401);
  assert.strictEqual((await get('/sale-prices.txt?key=feed-key-1')).status, 404);

  // preview: counts and samples, nothing saved
  const pre = await (await post('/preview')).json();
  assert.strictEqual(pre.state, 'built');
  assert.strictEqual(pre.published, false);
  assert.deepStrictEqual([pre.count, pre.products, pre.offer.title, pre.offer.percent], [3, 2, 'BOX15', 15]);   // product 3 is not in the discount's collection
  assert.strictEqual(pre.sample[0].sale, 850);
  assert.deepStrictEqual(shop.meta, {});

  // the daily build: secret needed, then the file is published and saved
  assert.strictEqual((await post('/scheduled-build', {}, { 'x-cron-secret': 'wrong' })).status, 401);
  assert.strictEqual((await post('/scheduled-build')).status, 401);
  const b = await post('/scheduled-build', {}, { 'x-cron-secret': 'cron-1' });
  assert.strictEqual(b.status, 200);
  const bj = await b.json();
  assert.deepStrictEqual([bj.state, bj.published, bj.count], ['built', true, 3]);
  assert(shop.meta.google_feed_meta && shop.meta.google_feed_part_0, 'a saved copy exists');
  const file = await (await get('/sale-prices.txt?key=feed-key-1')).text();
  assert.strictEqual(file.split('\n')[0], 'id\tsale_price\tsale_price_effective_date');
  file.slice(0, -1).split('\n').forEach((row, n) => { const c = row.split('\t'); assert(c.length === 3 && c.every(x => x.trim() !== ''), `served file line ${n + 1} has a blank or extra cell: ${JSON.stringify(row)}`); });
  assert.strictEqual(file.trim().split('\n').length, 4);
  assert(/^shopify_GB_1_10\t850\.00 GBP\t/m.test(file));
  const status = await (await get('/status')).json();
  assert.deepStrictEqual([status.hasFile, status.mode, status.count, status.keySet, status.offer.title], [true, 'on', 3, true, 'BOX15']);
  assert(status.lastDownloadAt && status.feedUrl.startsWith('https://app.test/api/google-feed/sale-prices.txt?key='));

  // a restart: the file comes back from the saved copy
  reset();
  assert.strictEqual(await (await get('/sale-prices.txt?key=feed-key-1')).text(), file);

  // a big change in the item count is held back until "Rebuild now" approves it
  shop.members = ['gid://shopify/Product/1'];          // 2 items instead of 3 is only a 33% change: still more than 20%
  const held = await post('/scheduled-build', {}, { 'x-cron-secret': 'cron-1' });
  assert.strictEqual(held.status, 422);
  assert.strictEqual((await held.json()).problems[0].code, 'count');
  assert.strictEqual(await (await get('/sale-prices.txt?key=feed-key-1')).text(), file);      // the last good file stays
  const forced = await (await post('/rebuild', { force: true })).json();
  assert.deepStrictEqual([forced.state, forced.count], ['built', 2]);

  // an incomplete read keeps the last good file
  shop.expected = 50;
  const inc = await (await post('/rebuild')).json();
  assert.strictEqual(inc.state, 'kept');
  assert(/incomplete/.test(inc.problems[0].message) && /of 50/.test(inc.problems[0].message));
  shop.expected = 3;

  // two sitewide offers at once: nothing changes, both are named
  const before = await (await get('/sale-prices.txt?key=feed-key-1')).text();
  shop.discounts = [trade, disc('BOX15'), disc('BLACK15')];
  const two = await post('/scheduled-build', {}, { 'x-cron-secret': 'cron-1' });
  assert.strictEqual(two.status, 422);
  const tj = await two.json();
  assert.strictEqual(tj.state, 'conflict');
  assert(/BOX15 and BLACK15/.test(tj.problems[0].message));
  assert.strictEqual(await (await get('/sale-prices.txt?key=feed-key-1')).text(), before);

  // offer off: the same items, end dates in the past
  shop.discounts = [trade];
  const off = await (await post('/rebuild')).json();
  assert.deepStrictEqual([off.state, off.published], ['offer-off', true]);
  const offFile = await (await get('/sale-prices.txt?key=feed-key-1')).text();
  const row = offFile.trim().split('\n')[1].split('\t');
  assert(Date.parse(row[2].split('/')[1].replace('+0000', 'Z')) < Date.now(), 'the end date is in the past');
  assert.strictEqual(row[1], '850.00 GBP');
  offFile.slice(0, -1).split('\n').forEach((r, n) => { const c = r.split('\t'); assert(c.length === 3 && c.every(x => x.trim() !== ''), `offer-off file line ${n + 1} has a blank or extra cell`); });
  assert.strictEqual((await (await post('/rebuild')).json()).state, 'no-offer');    // already off: nothing more to do
  assert.strictEqual((await (await get('/status')).json()).mode, 'off');

  // no key on the server: the link stays closed
  delete process.env.GOOGLE_FEED_KEY;
  assert.strictEqual((await get('/sale-prices.txt?key=feed-key-1')).status, 503);

  server.close();
  console.log('googleFeedRoute tests passed');
})().catch(e => { console.error(e); process.exit(1); });
