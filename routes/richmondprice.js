/**
 * Richmond price check   (mounted at /api/richmond)
 *   GET  /status     → { configured, missing }
 *   POST /compare    (SSE) → reads Richmond's prices, the CFS feed and the Shopify prices, and compares them.
 * Read-only: nothing is saved in Shopify. Only ACTIVE products are read, so drafts never appear.
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const { _shared: S } = require('./brandsync');
const R = require('../utils/richmondPrices');
const { logRunError } = require('../utils/shopifyGql');

const router = express.Router();
const VENDOR = 'Richmond Interiors';

const Q_PRODUCTS = `query richmondProducts($after: String, $q: String) { products(first: 25, after: $after, query: $q) {
  pageInfo { hasNextPage endCursor }
  nodes { id title status variants(first: 35) { pageInfo { hasNextPage } nodes { id sku title price compareAtPrice } } } } }`;

async function shopifyPrices(client, progress) {
  const map = new Map(), cut = [], noSku = [], products = { active: 0 };
  let after = null;
  do {
    const d = await S.gql(client, Q_PRODUCTS, { after, q: `vendor:'${VENDOR}' AND status:active` });
    for (const p of d.products.nodes) {
      if (p.status !== 'ACTIVE') continue;   // drafts and archived products are never listed
      products.active++;
      if (p.variants.pageInfo.hasNextPage) cut.push(p.title);
      for (const v of p.variants.nodes) {
        const entry = { id: v.id, productId: p.id, title: p.title, variantTitle: v.title, status: p.status, price: Number(v.price), compareAt: v.compareAtPrice };
        if (v.sku && v.sku.trim()) map.set(v.sku.trim(), entry);
        else noSku.push({ ...entry, kind: p.variants.nodes.length > 1 ? 'Variant' : 'Product' });
      }
    }
    progress(`Shopify ${VENDOR} variants read: ${map.size}`);
    after = d.products.pageInfo.hasNextPage ? d.products.pageInfo.endCursor : null;
    if (after) await S.sleep(150);
  } while (after);
  return { map, cut, noSku, products };
}

router.get('/status', (req, res) => { const { missing } = R.config(); res.json({ configured: !missing.length, missing }); });

router.post('/compare', async (req, res) => {
  const { cfg, missing } = R.config();
  if (missing.length) return res.status(400).json({ error: `Add ${missing.join(', ')} to the .env file (and to Render), then restart the app.` });
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  const send = o => { if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(o)}\n\n`); };
  const ping = setInterval(() => send({ type: 'ping' }), 15000);
  const status = message => send({ type: 'status', message });
  S.startKeepAwake();
  try {
    const richmond = await R.fetchRichmond(cfg, status);
    status('Reading the CFS Richmond feed…');
    const codeToSku = R.skuByCode(await R.fetchFeed());
    const { map, cut, noSku, products } = await shopifyPrices(S.graphqlClient(), status);
    const { rows, summary } = R.compare(richmond, codeToSku, map, noSku);
    send({ type: 'done', rows, summary, products: { ...products, variants: map.size + noSku.length }, notes: cut.length ? [`${cut.length} product(s) have more than 35 variants, so some were not read: ${cut.slice(0, 5).join('; ')}`] : [], at: new Date().toISOString() });
  } catch (e) { logRunError('richmond: compare', {}, e); send({ type: 'error', message: e.message }); }
  clearInterval(ping); S.stopKeepAwake();
  if (!res.writableEnded) res.end();
});

// ── Download the raw Richmond API response ────────────────────────────────────────────────────
// POST /raw builds the file (progress by SSE), GET /raw/latest downloads it. One file, replaced each time.
const RAW_FILE = path.join(__dirname, '..', 'uploads', 'richmond-raw', 'latest.json');
router.post('/raw', async (req, res) => {
  const { cfg, missing } = R.config();
  if (missing.length) return res.status(400).json({ error: `Add ${missing.join(', ')} to the .env file (and to Render), then restart the app.` });
  const { send, end } = sse(res);
  try {
    const raw = await R.fetchRaw(cfg, m => send({ type: 'status', message: m }));
    fs.mkdirSync(path.dirname(RAW_FILE), { recursive: true });
    fs.writeFileSync(RAW_FILE, JSON.stringify(raw));
    send({ type: 'done', items: Object.fromEntries(Object.entries(raw.modes).map(([k, v]) => [k, v.length])), at: raw.fetchedAt });
  } catch (e) { logRunError('richmond: raw response', {}, e); send({ type: 'error', message: e.message }); }
  end();
});
router.get('/raw/latest', (req, res) => {
  if (!fs.existsSync(RAW_FILE)) return res.status(404).json({ error: 'Nothing downloaded yet' });
  res.setHeader('Content-Disposition', `attachment; filename="richmond-api-response-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json"`);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  fs.createReadStream(RAW_FILE).pipe(res);
});

// ── Update prices: Shopify price = Richmond's current list price ──────────────────────────────
const Q_VARIANTS = `query currentPrices($ids: [ID!]!) { nodes(ids: $ids) { ... on ProductVariant { id sku price product { id title status } } } }`;
const M_PRICE = `mutation setPrice($productId: ID!, $variants: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $productId, variants: $variants) {
  productVariants { id price } userErrors { field message } } }`;
const fixed = n => (Math.round(n * 100) / 100).toFixed(2);
let busy = false;

function sse(res) {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  const send = o => { if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(o)}\n\n`); };
  const ping = setInterval(() => send({ type: 'ping' }), 15000);
  S.startKeepAwake();
  return { send, end: () => { clearInterval(ping); S.stopKeepAwake(); if (!res.writableEnded) res.end(); } };
}

async function setPrice(client, productId, id, price) {
  const r = (await S.gql(client, M_PRICE, { productId, variants: [{ id, price }] })).productVariantsBulkUpdate;
  if (r.userErrors?.length) throw new Error(r.userErrors.map(e => e.message).join('; '));
}

/**
 * items: [{ variantId, productId, sku }]. The new price is read from Richmond again here, never taken from the page,
 * so a stale page cannot write an old price. Only active products are changed.
 */
router.post('/apply', async (req, res) => {
  const { cfg, missing } = R.config();
  if (missing.length) return res.status(400).json({ error: `Add ${missing.join(', ')} to the .env file first.` });
  const items = (req.body?.items || []).filter(i => i?.variantId && i?.productId && i?.sku);
  const dryRun = req.body?.dryRun !== false;
  if (!items.length) return res.status(400).json({ error: 'Nothing selected' });
  if (!dryRun && busy) return res.status(409).json({ error: 'Another price update is running' });
  if (!dryRun) busy = true;
  const { send, end } = sse(res);
  const runId = `richmond-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`;
  const entries = [];
  try {
    const client = S.graphqlClient();
    send({ type: 'status', message: 'Reading Richmond prices again…' });
    const richmond = await R.fetchRichmond(cfg, m => send({ type: 'status', message: m }));
    const target = R.bySku(richmond, R.skuByCode(await R.fetchFeed()));
    const current = new Map();
    for (let i = 0; i < items.length; i += 50) {
      const d = await S.gql(client, Q_VARIANTS, { ids: items.slice(i, i + 50).map(x => x.variantId) });
      for (const n of d.nodes) if (n?.id) current.set(n.id, n);
    }
    let done = 0;
    for (const it of items) {
      const now = current.get(it.variantId), r = target.get(it.sku);
      const row = { sku: it.sku, title: now?.product?.title || '', before: now?.price ?? null, after: null, status: '', message: '' };
      try {
        if (!now) { row.status = 'skipped'; row.message = 'The variant no longer exists in Shopify'; }
        else if (now.sku !== it.sku) { row.status = 'skipped'; row.message = `The SKU in Shopify is now ${now.sku}`; }
        else if (now.product.status !== 'ACTIVE') { row.status = 'skipped'; row.message = 'The product is not active any more'; }
        else if (!r || !(r.list > 0)) { row.status = 'skipped'; row.message = 'Richmond has no RRP for it now'; }
        else {
          row.after = fixed(r.list);
          if (Number(now.price) === Number(row.after)) { row.status = 'skipped'; row.message = `Already £${row.after}`; }
          else if (dryRun) { row.status = 'dry_run'; row.message = `£${fixed(Number(now.price))} → £${row.after}`; }
          else {
            const e = { kind: 'price', variantId: it.variantId, productId: now.product.id, sku: it.sku, before: now.price, after: row.after };
            entries.push(e); send({ type: 'undo-entry', entry: e });   // saved before the write, so a crash can still be undone
            await setPrice(client, now.product.id, it.variantId, row.after);
            row.status = 'updated'; row.message = `£${fixed(Number(now.price))} → £${row.after}`;
          }
        }
      } catch (e) { row.status = 'error'; row.message = e.message; }
      send({ type: 'progress', done: ++done, total: items.length, row });
      if (!dryRun) await S.sleep(120);
    }
    if (entries.length) {
      const dir = path.join(__dirname, '..', 'uploads', 'richmond-undo');
      try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, `${runId}.json`), JSON.stringify({ entries })); } catch (_) { /* the browser also got the file */ }
    }
    send({ type: 'done', dryRun, runId, message: dryRun ? 'Dry run finished. Nothing was changed.' : `Finished: ${entries.length} price(s) changed.` });
  } catch (e) { logRunError('richmond: apply', {}, e); send({ type: 'error', message: e.message }); }
  if (!dryRun) busy = false;
  end();
});

/** entries from an undo file: put the old price back, unless someone has changed it since */
router.post('/undo', async (req, res) => {
  const entries = (req.body?.entries || []).filter(e => e?.kind === 'price' && e.variantId && e.productId);
  if (!entries.length) return res.status(400).json({ error: 'No price entries in that file' });
  if (busy) return res.status(409).json({ error: 'Another price update is running' });
  busy = true;
  const { send, end } = sse(res);
  try {
    const client = S.graphqlClient();
    const current = new Map();
    for (let i = 0; i < entries.length; i += 50) for (const n of (await S.gql(client, Q_VARIANTS, { ids: entries.slice(i, i + 50).map(x => x.variantId) })).nodes) if (n?.id) current.set(n.id, n);
    let done = 0;
    for (const e of entries) {
      const now = current.get(e.variantId), row = { sku: e.sku, status: '', message: '' };
      try {
        if (!now) { row.status = 'skipped'; row.message = 'The variant no longer exists'; }
        else if (Number(now.price) !== Number(e.after)) { row.status = 'skipped'; row.message = `Price is £${fixed(Number(now.price))} now, not the £${fixed(Number(e.after))} this run set: left as it is`; }
        else { await setPrice(client, e.productId, e.variantId, fixed(Number(e.before))); row.status = 'restored'; row.message = `£${fixed(Number(e.after))} → £${fixed(Number(e.before))}`; }
      } catch (err) { row.status = 'error'; row.message = err.message; }
      send({ type: 'progress', done: ++done, total: entries.length, row });
      await S.sleep(120);
    }
    send({ type: 'done', message: 'Undo finished.' });
  } catch (e) { logRunError('richmond: undo', {}, e); send({ type: 'error', message: e.message }); }
  busy = false;
  end();
});

module.exports = router;
