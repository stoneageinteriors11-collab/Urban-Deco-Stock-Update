/**
 * Richmond price check   (mounted at /api/richmond)
 *   GET  /status     → { configured, missing }
 *   POST /compare    (SSE) → reads Richmond's prices, the CFS feed and the Shopify prices, and compares them.
 * Read-only: nothing is saved in Shopify. Only ACTIVE products are read, so drafts never appear.
 */
const express = require('express');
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

module.exports = router;
