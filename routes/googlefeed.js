/**
 * Google sale price feed   (mounted at /api/google-feed)
 *   GET  /sale-prices.txt?key=…   the file Google downloads once a day (own key, no Shopify login). Never builds, only hands over the last good file.
 *   POST /scheduled-build         daily build from GitHub (x-cron-secret)
 *   POST /preview                 counts + 20 sample rows, changes nothing         (Shopify login)
 *   POST /rebuild  { force }      the same build, published, from the page         (Shopify login)
 *   GET  /status                  last build, offer, counts, warnings, last download (Shopify login)
 * The file is kept in memory and a saved copy lives in shop metafields (Render wipes the disk on every restart).
 */
const express = require('express');
const { _shared: S } = require('./brandsync');
const G = require('../utils/googleFeed');
const { safeEqual } = require('../utils/session');
const { logRunError } = require('../utils/shopifyGql');

const router = express.Router();

const Q_DISCOUNTS = `query { discountNodes(first: 50, query: "status:active AND method:automatic") { nodes { id discount { __typename
  ... on DiscountAutomaticBasic { title status startsAt endsAt minimumRequirement { __typename } context { __typename }
    customerGets { value { __typename ... on DiscountPercentage { percentage } }
      items { __typename ... on DiscountCollections { collections(first: 20) { nodes { id title } } } ... on DiscountProducts { products(first: 100) { nodes { id } } } } } } } } } }`;
const Q_PUBS = `query { publications(first: 25) { nodes { id name } } }`;
const Q_COUNT = `query { productsCount(query: "status:active") { count } }`;
const Q_PRODUCTS = `query p($after: String, $pub: ID!) { products(first: 15, after: $after, query: "status:active") { pageInfo { hasNextPage endCursor }
  nodes { id status publishedOnPublication(publicationId: $pub) variants(first: 50) { pageInfo { hasNextPage endCursor } nodes { id price compareAtPrice } } } } }`;
const Q_MORE = `query v($id: ID!, $after: String) { product(id: $id) { variants(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { id price compareAtPrice } } } }`;
const Q_COLLECTION = `query c($id: ID!, $after: String) { collection(id: $id) { products(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { id } } } }`;

// ── the saved copy (shop metafields, in parts like the name book) ───────────────────────────────
const NS = 'ud_app', META = 'google_feed_meta', partKey = i => `google_feed_part_${i}`;
const CHUNK = 30000;
const M_SET = `mutation s($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { userErrors { field message } } }`;
const Q_META = `query { shop { id metafield(namespace: "${NS}", key: "${META}") { value } } }`;

const st = { loaded: false, text: '', mode: '', builtAt: null, offer: null, count: 0, warnings: [], lastDownloadAt: null, lastResult: null };
let building = false;

const check = (r, what) => { if (r?.userErrors?.length) throw new Error(`${what}: ${r.userErrors.map(e => e.message).join('; ')}`); };

async function saveCopy(client) {
  const d = await S.gql(client, Q_META);
  const shopId = d.shop.id;
  const parts = [];
  for (let i = 0; i < st.text.length; i += CHUNK) parts.push(st.text.slice(i, i + CHUNK));
  const mf = (key, value) => ({ ownerId: shopId, namespace: NS, key, type: 'json', value: JSON.stringify(value) });
  // the parts first, the index last: a failed save leaves the old copy in place
  for (const [i, part] of parts.entries()) check((await S.gql(client, M_SET, { m: [mf(partKey(i), { t: part })] })).metafieldsSet, 'Saving the file copy');
  const meta = { builtAt: st.builtAt, mode: st.mode, offer: st.offer, count: st.count, parts: parts.length, length: st.text.length };
  check((await S.gql(client, M_SET, { m: [mf(META, meta)] })).metafieldsSet, 'Saving the file copy');
}

async function ensureLoaded(client) {
  if (st.loaded) return;
  const d = await S.gql(client, Q_META);
  const raw = d.shop.metafield?.value;
  if (raw) {
    const meta = JSON.parse(raw);
    let text = '';
    for (let i = 0; i < meta.parts; i++) {
      const p = await S.gql(client, `query { shop { part: metafield(namespace: "${NS}", key: "${partKey(i)}") { value } } }`);
      text += JSON.parse(p.shop.part.value).t;
    }
    if (text.length === meta.length) Object.assign(st, { text, mode: meta.mode, builtAt: meta.builtAt, offer: meta.offer, count: meta.count });
  }
  st.loaded = true;
}

// ── reading Shopify ─────────────────────────────────────────────────────────────────────────────
async function readDiscounts(client) {
  try { return (await S.gql(client, Q_DISCOUNTS)).discountNodes.nodes; }
  catch (e) {
    if (/read_discounts|access denied|not approved|scope/i.test(e.message)) throw new Error('The app may not read discounts yet. Add read_discounts to the app scopes, reconnect the app and approve it. (' + e.message + ')');
    throw e;
  }
}

async function readProducts(client, onProgress) {
  const pubs = (await S.gql(client, Q_PUBS)).publications.nodes;
  const online = pubs.find(p => /^online store$/i.test(p.name));
  if (!online) throw new Error('Could not find the Online Store sales channel');
  const expected = (await S.gql(client, Q_COUNT)).productsCount.count;
  const products = [];
  let after = null;
  do {
    const d = await S.gql(client, Q_PRODUCTS, { after, pub: online.id });
    for (const n of d.products.nodes) {
      const variants = n.variants.nodes.slice();
      let more = n.variants.pageInfo.hasNextPage ? n.variants.pageInfo.endCursor : null;
      while (more) {
        const m = await S.gql(client, Q_MORE, { id: n.id, after: more });
        variants.push(...m.product.variants.nodes);
        more = m.product.variants.pageInfo.hasNextPage ? m.product.variants.pageInfo.endCursor : null;
      }
      products.push({ id: n.id, status: n.status, published: n.publishedOnPublication, variants: variants.map(v => ({ id: v.id, price: v.price, compareAt: v.compareAtPrice })) });
    }
    if (onProgress) onProgress(products.length);
    after = d.products.pageInfo.hasNextPage ? d.products.pageInfo.endCursor : null;
  } while (after);
  return { products, complete: products.length >= expected, expected };
}

async function readCollectionMembers(client, ids) {
  const set = new Set();
  for (const id of ids) {
    let after = null;
    do {
      const d = await S.gql(client, Q_COLLECTION, { id, after });
      if (!d.collection) break;
      d.collection.products.nodes.forEach(n => set.add(n.id));
      after = d.collection.products.pageInfo.hasNextPage ? d.collection.products.pageInfo.endCursor : null;
    } while (after);
  }
  return set;
}

// ── one build (used by preview, rebuild and the daily job) ──────────────────────────────────────
/**
 * publish: save the new file; force: approve a big change in the item count.
 * → { state: 'built' | 'offer-off' | 'no-offer' | 'conflict' | 'kept', published, offer, count, problems, sample, text }
 *   'kept' = a safety check failed, the last good file stays.
 */
async function runBuild({ publish, force = false }) {
  if (building) throw Object.assign(new Error('A build is already running. Wait for it to finish.'), { busy: true });
  building = true;
  S.startKeepAwake();
  try {
    const client = S.graphqlClient();
    await ensureLoaded(client);
    const pick = G.pickOffer(await readDiscounts(client));

    if (pick.state === 'many') {
      return { state: 'conflict', published: false, offer: null, count: st.count, sample: [],
        problems: [{ code: 'conflict', message: `More than one sitewide offer is active (${pick.titles.join(' and ')}). The last good file was kept. The next build picks up the new one once the old one is off.` }] };
    }

    if (pick.state === 'none') {
      if (!st.text || st.mode === 'off') return { state: 'no-offer', published: false, offer: null, count: 0, problems: [], sample: [] };
      const text = G.offerOffText(st.text);
      if (!text) return { state: 'no-offer', published: false, offer: null, count: 0, problems: [], sample: [] };
      if (publish) { Object.assign(st, { text, mode: 'off', builtAt: new Date().toISOString(), offer: null, count: G.countRows(text) }); await saveCopy(client); }
      return { state: 'offer-off', published: !!publish, offer: null, count: G.countRows(text), problems: [], sample: [] };
    }

    const offer = pick.offer;
    const { products, complete, expected } = await readProducts(client);
    const members = offer.items.kind === 'collections' ? await readCollectionMembers(client, offer.items.collectionIds) : new Set();
    const stats = {};
    const items = G.buildItems(offer, products, members, Date.now(), stats);
    const notes = stats.zeroPrice ? [`${stats.zeroPrice.length} item(s) with a £0.00 price were left out of the file (a £0.00 item cannot have a sale price).`] : [];
    const text = G.fileText(items);
    const problems = G.safetyChecks({ items, offer, lastCount: st.mode === 'on' ? st.count : 0, readComplete: complete, force });
    if (!complete) problems[0].message += ` (read ${products.length} of ${expected} products)`;
    const sample = items.slice(0, 20).map(i => ({ id: i.id, price: i.price / 100, sale: i.sale / 100, sendPrice: i.sendPrice }));
    const info = { title: offer.title, percent: offer.percent100 / 100 };
    if (problems.length) return { state: 'kept', published: false, offer: info, count: items.length, problems, notes, sample };
    if (publish) {
      Object.assign(st, { text, mode: 'on', builtAt: new Date().toISOString(), offer: info, count: items.length });
      await saveCopy(client);
    }
    return { state: 'built', published: !!publish, offer: info, count: items.length, products: new Set(items.map(i => i.productId)).size, problems: [], notes, sample };
  } finally { building = false; S.stopKeepAwake(); }
}

const remember = r => { st.lastResult = { at: new Date().toISOString(), state: r.state, published: r.published, count: r.count, problems: r.problems.map(p => p.message) }; st.warnings = r.problems.map(p => p.message); };

// ── routes ──────────────────────────────────────────────────────────────────────────────────────
// The link Google downloads. Its own key; plain text; never builds during the request.
router.get('/sale-prices.txt', async (req, res) => {
  const key = process.env.GOOGLE_FEED_KEY;
  if (!key) return res.status(503).type('text/plain').send('GOOGLE_FEED_KEY is not set on the server.');
  if (!safeEqual(req.query.key, key)) return res.status(401).type('text/plain').send('Unauthorised');
  try { await ensureLoaded(S.graphqlClient()); } catch (e) { logRunError('google feed: load saved copy', {}, e); return res.status(503).type('text/plain').send('The saved file could not be loaded. Try again later.'); }
  if (!st.text) return res.status(404).type('text/plain').send('No file has been built yet.');
  st.lastDownloadAt = new Date().toISOString();
  res.set('Cache-Control', 'no-store');
  res.type('text/plain; charset=utf-8').send(st.text);
});

router.post('/scheduled-build', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret || !safeEqual(req.headers['x-cron-secret'], secret)) return res.status(401).json({ error: 'Unauthorised' });
  try {
    const r = await runBuild({ publish: true });
    remember(r);
    const { sample, ...summary } = r;
    // a kept file or a conflict is answered with 422 so the GitHub job shows as failed and the owner is told
    res.status(r.state === 'kept' || r.state === 'conflict' ? 422 : 200).json({ ...summary, at: new Date().toISOString() });
  } catch (e) { logRunError('google feed: scheduled build', {}, e); res.status(e.busy ? 409 : 500).json({ error: e.message }); }
});

router.post('/preview', async (req, res) => {
  try { const r = await runBuild({ publish: false }); res.json(r); }
  catch (e) { logRunError('google feed: preview', {}, e); res.status(e.busy ? 409 : 400).json({ error: e.message }); }
});

router.post('/rebuild', async (req, res) => {
  try { const r = await runBuild({ publish: true, force: !!(req.body && req.body.force) }); remember(r); res.json(r); }
  catch (e) { logRunError('google feed: rebuild', {}, e); res.status(e.busy ? 409 : 400).json({ error: e.message }); }
});

router.get('/status', async (req, res) => {
  try { await ensureLoaded(S.graphqlClient()); } catch (e) { /* shown below as not loaded */ }
  const key = process.env.GOOGLE_FEED_KEY, base = (process.env.APP_URL || '').replace(/\/$/, '');
  res.json({ keySet: !!key, feedUrl: key && base ? `${base}/api/google-feed/sale-prices.txt?key=${encodeURIComponent(key)}` : '',
    hasFile: !!st.text, mode: st.mode, builtAt: st.builtAt, offer: st.offer, count: st.count, warnings: st.warnings,
    lastDownloadAt: st.lastDownloadAt, lastResult: st.lastResult, building });
});

module.exports = router;
module.exports._state = st;
