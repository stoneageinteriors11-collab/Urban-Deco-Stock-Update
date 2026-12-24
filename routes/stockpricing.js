/**
 * Stock pricing   (mounted at /api/stock-pricing)
 *   GET  /vendors   → the vendors that exist in Shopify
 *   GET  /skus?vendor=  → the SKUs of that vendor's active products (the browser sends only the rows that match them)
 *   POST /preview   { mode: 'sale'|'cost', vendor, params, products, variants }  → every ACTIVE Shopify variant of the vendor
 *                    with its new price. products/variants are the chosen brand's rows from the two CFS "Froogle" files,
 *                    read in the browser (the files are far too big to upload).
 *   POST /apply     (SSE) { previewId, skus, dryRun } → sets the prices from that preview (server-side numbers, never the page's)
 *   POST /undo      (SSE) { entries } → puts the old prices back (a price changed by someone since is left alone)
 * Only ACTIVE products are read and changed. Only the price changes (not compare-at, stock, title).
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { _shared: S } = require('./brandsync');
const P = require('../utils/stockPricing');
const { logRunError } = require('../utils/shopifyGql');

const router = express.Router();
const Q_VENDORS = `query v($after: String) { productVendors(first: 250, after: $after) { pageInfo { hasNextPage endCursor } nodes } }`;
const Q_PRODUCTS = `query brandProducts($after: String, $q: String) { products(first: 20, after: $after, query: $q) {
  pageInfo { hasNextPage endCursor }
  nodes { id title status vendor variants(first: 40) { pageInfo { hasNextPage } nodes { id sku title price } } } } }`;
const Q_VARIANTS = `query currentPrices($ids: [ID!]!) { nodes(ids: $ids) { ... on ProductVariant { id sku price product { id title status vendor } } } }`;
const M_PRICE = `mutation setPrice($productId: ID!, $variants: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $productId, variants: $variants) {
  productVariants { id price } userErrors { field message } } }`;
const fixed = n => (Math.round(n * 100) / 100).toFixed(2);

const previews = new Map();   // previewId → { at, mode, vendor, rows }
const KEEP_MS = 6 * 60 * 60 * 1000;
function keepPreview(p) {
  for (const [id, v] of previews) if (Date.now() - v.at > KEEP_MS) previews.delete(id);
  const id = crypto.randomBytes(8).toString('hex');
  previews.set(id, { at: Date.now(), ...p });
  return id;
}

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

router.get('/vendors', async (req, res) => {
  try {
    const client = S.graphqlClient(), out = [];
    let after = null;
    do {
      const d = await S.gql(client, Q_VENDORS, { after });
      out.push(...d.productVendors.nodes);
      after = d.productVendors.pageInfo.hasNextPage ? d.productVendors.pageInfo.endCursor : null;
    } while (after && out.length < 2000);
    res.json({ vendors: out.filter(Boolean).sort((a, b) => a.localeCompare(b)) });
  } catch (e) { logRunError('stock pricing: vendors', {}, e); res.status(400).json({ error: e.message }); }
});

async function shopifyVariants(client, vendor) {
  const out = [], cut = [];
  let after = null, activeProducts = 0;
  const q = `vendor:'${String(vendor).replace(/['\\]/g, '')}' AND status:active`;
  do {
    const d = await S.gql(client, Q_PRODUCTS, { after, q });
    for (const p of d.products.nodes) {
      if (p.status !== 'ACTIVE' || p.vendor !== vendor) continue;   // drafts, archived and look-alike vendor names are never listed
      activeProducts++;
      if (p.variants.pageInfo.hasNextPage) cut.push(p.title);
      for (const v of p.variants.nodes) out.push({ variantId: v.id, productId: p.id, sku: (v.sku || '').trim(), title: p.title, variantTitle: v.title === 'Default Title' ? '' : v.title, price: v.price });
    }
    after = d.products.pageInfo.hasNextPage ? d.products.pageInfo.endCursor : null;
    if (after) await S.sleep(150);
  } while (after);
  return { variants: out, cut, activeProducts };
}

router.get('/skus', async (req, res) => {
  try {
    const vendor = String(req.query.vendor || '');
    if (!vendor) throw new Error('Choose a brand first');
    const { variants, activeProducts } = await shopifyVariants(S.graphqlClient(), vendor);
    res.json({ skus: variants.map(v => v.sku).filter(Boolean), activeProducts, variants: variants.length });
  } catch (e) { logRunError('stock pricing: skus', {}, e); res.status(400).json({ error: e.message }); }
});

const clean = (rows, keys) => (Array.isArray(rows) ? rows : []).map(r => Object.fromEntries(keys.map(k => [k, r?.[k] ?? '']))).filter(r => r.sku);

router.post('/preview', async (req, res) => {
  try {
    const { mode, vendor } = req.body || {};
    if (!vendor) throw new Error('Choose a brand first');
    const params = P.checkParams(mode, req.body.params || {});
    const products = clean(req.body.products, ['id', 'sku', 'price', 'offer', 'sup', 'cost']);
    const variants = clean(req.body.variants, ['productId', 'sku', 'option', 'price', 'offer', 'sup', 'cost', 'order', 'reqQty']);
    if (!products.length && !variants.length) throw new Error('No rows for this brand were found in the two files');
    const { variants: shop, cut, activeProducts } = await shopifyVariants(S.graphqlClient(), vendor);
    const { rows, summary } = P.plan(mode, params, { products, variants }, shop, { vendor });
    const previewId = keepPreview({ mode, vendor, rows });
    res.json({ previewId, rows, summary, activeProducts, notes: cut.length ? [`${cut.length} product(s) have more than 40 variants, so some were not read: ${cut.slice(0, 5).join('; ')}`] : [], at: new Date().toISOString() });
  } catch (e) { logRunError('stock pricing: preview', {}, e); res.status(400).json({ error: e.message }); }
});

let busy = false;
async function setPrice(client, productId, id, price) {
  const r = (await S.gql(client, M_PRICE, { productId, variants: [{ id, price }] })).productVariantsBulkUpdate;
  if (r.userErrors?.length) throw new Error(r.userErrors.map(e => e.message).join('; '));
}

router.post('/apply', async (req, res) => {
  const dryRun = req.body?.dryRun !== false;
  const pv = previews.get(req.body?.previewId);
  if (!pv) return res.status(400).json({ error: 'This preview has expired (the server was restarted or it is over 6 hours old). Press "Calculate prices" again.' });
  const want = new Set(req.body?.skus || []);
  const items = pv.rows.filter(r => want.has(r.sku) && r.status === 'Different' && r.newPrice > 0);
  if (!items.length) return res.status(400).json({ error: 'Nothing selected' });
  if (!dryRun && busy) return res.status(409).json({ error: 'Another price update is running' });
  if (!dryRun) busy = true;
  const { send, end } = sse(res);
  const runId = `stock-pricing-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`;
  const entries = [];
  try {
    const client = S.graphqlClient();
    const current = new Map();
    for (let i = 0; i < items.length; i += 50) {
      const d = await S.gql(client, Q_VARIANTS, { ids: items.slice(i, i + 50).map(x => x.variantId) });
      for (const n of d.nodes) if (n?.id) current.set(n.id, n);
    }
    let done = 0;
    for (const it of items) {
      const now = current.get(it.variantId);
      const row = { sku: it.sku, title: now?.product?.title || it.title, before: now?.price ?? null, after: fixed(it.newPrice), status: '', message: '' };
      try {
        if (!now) { row.status = 'skipped'; row.message = 'The variant no longer exists in Shopify'; }
        else if (now.sku !== it.sku) { row.status = 'skipped'; row.message = `The SKU in Shopify is now ${now.sku}`; }
        else if (now.product.status !== 'ACTIVE') { row.status = 'skipped'; row.message = 'The product is not active any more'; }
        else if (now.product.vendor !== pv.vendor) { row.status = 'skipped'; row.message = `The vendor is now ${now.product.vendor}`; }
        else if (Number(now.price) === Number(row.after)) { row.status = 'skipped'; row.message = `Already £${row.after}`; }
        else if (dryRun) { row.status = 'dry_run'; row.message = `£${fixed(Number(now.price))} → £${row.after}`; }
        else {
          const e = { kind: 'price', variantId: it.variantId, productId: now.product.id, sku: it.sku, before: now.price, after: row.after };
          entries.push(e); send({ type: 'undo-entry', entry: e });   // sent before the write, so a crash can still be undone
          await setPrice(client, now.product.id, it.variantId, row.after);
          row.status = 'updated'; row.message = `£${fixed(Number(now.price))} → £${row.after}`;
        }
      } catch (e) { row.status = 'error'; row.message = e.message; }
      send({ type: 'progress', done: ++done, total: items.length, row });
      if (!dryRun) await S.sleep(120);
    }
    if (entries.length) {
      const dir = path.join(__dirname, '..', 'uploads', 'stock-pricing-undo');
      try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, `${runId}.json`), JSON.stringify({ entries })); } catch (_) { /* the browser also got the file */ }
    }
    send({ type: 'done', dryRun, runId, message: dryRun ? 'Dry run finished. Nothing was changed.' : `Finished: ${entries.length} price(s) changed.` });
  } catch (e) { logRunError('stock pricing: apply', {}, e); send({ type: 'error', message: e.message }); }
  if (!dryRun) busy = false;
  end();
});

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
  } catch (e) { logRunError('stock pricing: undo', {}, e); send({ type: 'error', message: e.message }); }
  busy = false;
  end();
});

module.exports = router;
