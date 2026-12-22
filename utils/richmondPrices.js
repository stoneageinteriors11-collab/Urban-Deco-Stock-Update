/**
 * Richmond Interiors price check (read-only).
 *   Richmond API (Enterboost)  item.code            = CFS product code (e.g. 210238)
 *   CFS feed, brandId 212      productCode → productId (and variants)
 *   Shopify                    SKU UD-{productId}[-{variantId}]
 * So: Richmond code → CFS feed → SKU → the Shopify variant's price.
 * Richmond renumbers items: the new number is `code`, the old one `code_Old`. CFS may still hold the old one, so both are tried.
 */
const axios = require('axios');

const API = 'https://myrichmond.enterboost.app/connectors/EnterBoostRichmond/datasource/spMyRichmondItemslist/query';
const FEED = 'https://www.choicefurnituresuperstore.co.uk/productVariantStockJsonCFS.php?brandId=212';
const PAGE = 250, MAX_PAGES = 40;

/** "£  2595" → 2595 · "£ 1,249.50" → 1249.5 · anything else → null */
function parsePrice(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const t = String(v ?? '').replace(/[£,\s]/g, '');
  return /^\d+(\.\d+)?$/.test(t) ? Number(t) : null;
}

function config(env = process.env) {
  const cfg = { token: env.RICHMOND_TOKEN, customerId: env.RICHMOND_CUSTOMER_ID, userId: env.RICHMOND_USER_ID };
  const missing = Object.entries({ RICHMOND_TOKEN: cfg.token, RICHMOND_CUSTOMER_ID: cfg.customerId, RICHMOND_USER_ID: cfg.userId }).filter(([, v]) => !v).map(([k]) => k);
  return { cfg, missing };
}

async function fetchPage(cfg, page, customer, http) {
  const params = new URLSearchParams({ customerId: cfg.customerId, showCustomerPrice: customer ? 'true' : 'false',
    params: JSON.stringify({ extraFilter: '{}', userId: cfg.userId }), pageSize: String(PAGE), page: String(page) });
  const res = await http.get(`${API}?${params}`, { headers: { Authorization: `Bearer ${cfg.token}`, Accept: 'application/json' }, timeout: 60000, validateStatus: () => true });
  if (res.status === 401 || res.status === 403) throw new Error('Richmond refused the token (HTTP ' + res.status + '). It has probably expired: put a new RICHMOND_TOKEN in .env and on Render.');
  const d = res.data;
  if (res.status !== 200 || !d || !Array.isArray(d.data) || d.total === undefined || (d.errors && d.errors.length)) throw new Error(`Unexpected Richmond response (HTTP ${res.status})`);
  return d;
}

/** Every item, both price modes → Map(code → { code, name, list, customer, ean }) */
async function fetchRichmond(cfg, progress = () => {}, http = axios, modes = [false, true]) {
  const items = new Map();
  for (const customer of modes) {
    let seen = 0;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const d = await fetchPage(cfg, page, customer, http);
      for (const x of d.data) {
        const code = String(x.code ?? '').trim();
        if (!code) continue;
        const row = items.get(code) || { code, codeOld: String(x.code_Old ?? '').trim(), name: x.name || '', list: null, customer: null, ean: x.eanCode ? String(x.eanCode) : '' };
        if (!customer) row.list = parsePrice(x.salesprice);
        else row.customer = parsePrice(x.priceNet ?? x.priceGross);
        items.set(code, row);
      }
      seen += d.data.length;
      progress(`Richmond ${customer ? 'customer' : 'list'} prices: ${Math.min(seen, d.total)} of ${d.total}`);
      if (!d.data.length || seen >= d.total) break;
    }
  }
  return items;
}

async function fetchFeed(http = axios) {
  const res = await http.get(FEED, { timeout: 90000 });
  if (!Array.isArray(res.data)) throw new Error('The CFS Richmond feed returned an unexpected format');
  return res.data;
}

/** CFS feed → Map(productCode → SKU). A variant's own code points at the variant SKU. */
function skuByCode(feed) {
  const map = new Map();
  for (const p of feed) {
    const id = String(p.productId);
    const variants = p.variants || [];
    for (const v of variants) if (v.productCode) map.set(String(v.productCode).trim(), `UD-${id}-${v.variantId}`);
    if (!variants.length && p.productCode) map.set(String(p.productCode).trim(), `UD-${id}`);
  }
  return map;
}

// UD-{productId} is a product; UD-{productId}-{variantId} is one variant of a product with several
const kindOf = sku => (/^UD-\d+-\d+$/.test(sku) ? 'Variant' : 'Product');
/** Map(sku → Richmond item): by the current code first, then by the old code for what is left */
function bySku(richmond, codeToSku) {
  const out = new Map();
  for (const r of richmond.values()) { const sku = codeToSku.get(r.code); if (sku) out.set(sku, r); }
  for (const r of richmond.values()) { const sku = r.codeOld && codeToSku.get(r.codeOld); if (sku && !out.has(sku)) out.set(sku, r); }
  return out;
}

const money = n => (n === null || n === undefined ? null : Math.round(n * 100) / 100);
const median = list => { const a = list.filter(Number.isFinite).sort((x, y) => x - y); return a.length ? a[Math.floor(a.length / 2)] : null; };

/**
 * rows: one per Richmond item, then Shopify variants that Richmond does not list.
 * shopify: Map(sku → { id, productId, title, status, price, compareAt })
 * noSku:   active variants with no SKU at all (they cannot be matched)
 */
function compare(richmond, codeToSku, shopify, noSku = []) {
  const rows = [], used = new Set();
  const skuToCode = new Map([...codeToSku].map(([code, sku]) => [sku, code]));
  const resolved = new Map([...bySku(richmond, codeToSku)].map(([sku, r]) => [r.code, sku]));
  for (const r of richmond.values()) {
    const sku = resolved.get(r.code) || '';
    const s = sku ? shopify.get(sku) : null;
    const row = { code: r.code, name: r.name, sku, kind: kindOf(sku), list: money(r.list), customer: money(r.customer), shopify: null, diff: null, ratio: null, title: '', status: '' };
    if (s) { used.add(sku); Object.assign(row, { shopify: money(s.price), compareAt: s.compareAt, title: s.title, variantTitle: s.variantTitle || '', productStatus: s.status, shopifyId: s.id, productId: s.productId }); }
    if (!sku) row.status = 'Not in the CFS feed';
    else if (!s) row.status = 'Not in Shopify';
    else if (row.list === null) row.status = 'Richmond has no price';
    else {
      row.diff = money(row.shopify - row.list);
      row.ratio = row.list ? Math.round((row.shopify / row.list) * 1000) / 1000 : null;
      row.status = Math.abs(row.diff) < 0.005 ? 'Same' : 'Different';
    }
    rows.push(row);
  }
  // active Shopify items that Richmond cannot price, each with the reason
  const why = sku => {
    if (!/^UD-\d+(-\d+)?$/.test(sku)) return `The SKU "${sku}" is not in the UD-{CFS product id} format, so it cannot be linked to Richmond`;
    if (skuToCode.has(sku)) return `Richmond does not list code ${skuToCode.get(sku)} (the CFS feed has it, Richmond's price list does not)`;
    return 'This SKU is not in the CFS Richmond feed (product removed or inactive at CFS)';
  };
  for (const [sku, s] of shopify) if (!used.has(sku)) rows.push({ code: '', name: '', sku, kind: kindOf(sku), variantTitle: s.variantTitle || '', list: null, customer: null, shopify: money(s.price), diff: null, ratio: null, title: s.title, productStatus: s.status, shopifyId: s.id, productId: s.productId, status: 'Not matched', reason: why(sku) });
  for (const s of noSku) rows.push({ code: '', name: '', sku: '', kind: s.kind, variantTitle: s.variantTitle || '', list: null, customer: null, shopify: money(s.price), diff: null, ratio: null, title: s.title, productStatus: s.status, shopifyId: s.id, productId: s.productId, status: 'Not matched', reason: 'This variant has no SKU, so it cannot be linked to Richmond' });
  const matched = rows.filter(r => r.ratio !== null);
  const summary = {
    richmond: richmond.size, matched: matched.length, same: rows.filter(r => r.status === 'Same').length, different: rows.filter(r => r.status === 'Different').length,
    noFeed: rows.filter(r => r.status === 'Not in the CFS feed').length, noShopify: rows.filter(r => r.status === 'Not in Shopify').length,
    unmatched: rows.filter(r => r.status === 'Not matched').length, noPrice: rows.filter(r => r.status === 'Richmond has no price').length,
    // what Shopify charges compared with Richmond's list price, and with the customer price
    medianVsList: median(matched.map(r => r.ratio)),
    medianVsCustomer: median(matched.filter(r => r.customer).map(r => r.shopify / r.customer)),
  };
  return { rows, summary };
}

module.exports = { parsePrice, config, fetchRichmond, fetchFeed, skuByCode, bySku, compare };
