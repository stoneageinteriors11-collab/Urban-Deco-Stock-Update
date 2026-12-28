/**
 * Richmond Interiors price check (read-only).
 *   Richmond Integration API V2 /products/pricing   itemCode = CFS product code (e.g. 210238), itemCodeOld = the previous number
 *   CFS feed, brandId 212      productCode → productId (and variants)
 *   Shopify                    SKU UD-{productId}[-{variantId}]
 * So: Richmond code → CFS feed → SKU → the Shopify variant's price.
 * Richmond renumbers items: the new number is `itemCode`, the old one `itemCodeOld`. CFS may still hold the old one, so both are tried.
 */
const axios = require('axios');

const API = 'https://richmondinteriors.nl/api/v2/products/pricing';
const FEED = 'https://www.choicefurnituresuperstore.co.uk/productVariantStockJsonCFS.php?brandId=212';
// Richmond's four prices: purchase (what we pay) and RRP (the shop price), each with its discounted version
const PRICE_FIELDS = [['purchase', 'localCurrencyPrice'], ['purchaseDiscount', 'localCurrencyDiscountPrice'],
  ['rrp', 'localCurrencyRetailPrice'], ['rrpDiscount', 'localCurrencyDiscountRetailPrice']];

/** "£  2595" → 2595 · "£ 1,249.50" → 1249.5 · anything else → null */
function parsePrice(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const t = String(v ?? '').replace(/[£,\s]/g, '');
  return /^\d+(\.\d+)?$/.test(t) ? Number(t) : null;
}

function config(env = process.env) {
  const cfg = { token: env.RICHMOND_API_KEY };
  return { cfg, missing: cfg.token ? [] : ['RICHMOND_API_KEY'] };
}

/** One call returns every item (Richmond Integration API V2, /products/pricing) */
async function fetchPricing(cfg, http) {
  const res = await http.get(API, { headers: { Authorization: `Bearer ${cfg.token}`, Accept: 'application/json' }, timeout: 120000, validateStatus: () => true });
  if (res.status === 401 || res.status === 403) throw new Error('Richmond refused the API key (HTTP ' + res.status + '). Generate a new one at MyRichmond.shop and put it in RICHMOND_API_KEY in .env and on Render.');
  if (res.status !== 200 || !Array.isArray(res.data)) throw new Error(`Unexpected Richmond response (HTTP ${res.status}${res.data && res.data.errorMessage ? ': ' + res.data.errorMessage : ''})`);
  return res.data;
}

/**
 * The price Shopify should use: the discount RRP (localCurrencyDiscountRetailPrice) when it is there and not 0,
 * otherwise the RRP (localCurrencyRetailPrice). Nothing when Richmond sends neither.
 */
function chooseRrp(rrp, rrpDiscount) {
  if (rrpDiscount !== null && rrpDiscount !== undefined && rrpDiscount > 0) return { price: rrpDiscount, source: 'Discount RRP' };
  if (rrp !== null && rrp !== undefined && rrp > 0) return { price: rrp, source: 'RRP' };
  return { price: null, source: '' };
}

/** Every item → Map(itemCode → { code, codeOld, name, list (= the price to use), customer, ean, purchase, purchaseDiscount, rrp, rrpDiscount, priceSource, noGbp }) */
async function fetchRichmond(cfg, progress = () => {}, http = axios) {
  progress('Asking Richmond for the prices…');
  const data = await fetchPricing(cfg, http);
  const items = new Map();
  for (const x of data) {
    const code = String(x.itemCode ?? '').trim();
    if (!code) continue;
    const row = { code, codeOld: String(x.itemCodeOld ?? '').trim(), name: '', list: null, customer: null, ean: '', purchase: null, purchaseDiscount: null, rrp: null, rrpDiscount: null, priceSource: '', noGbp: false };
    for (const [key, field] of PRICE_FIELDS) row[key] = parsePrice(x[field]);
    // the pound fields are only sent when the reseller currency is not EUR: never fall back to the euro prices
    row.noGbp = !PRICE_FIELDS.some(([, field]) => x[field] !== undefined && x[field] !== null);
    const c = chooseRrp(row.rrp, row.rrpDiscount);
    row.list = c.price; row.priceSource = c.source || (row.noGbp ? 'No GBP price sent' : '');
    items.set(code, row);
  }
  progress(`Richmond prices: ${items.size} items`);
  return items;
}

/** The raw API answer (for the "Download Richmond API response" button) */
async function fetchRaw(cfg, progress = () => {}, http = axios) {
  progress('Asking Richmond for the prices…');
  const pricing = await fetchPricing(cfg, http);
  progress(`Richmond response: ${pricing.length} items`);
  return { fetchedAt: new Date().toISOString(), pricing };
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
    const row = { code: r.code, name: r.name, sku, kind: kindOf(sku), list: money(r.list), customer: money(r.customer),
      purchase: money(r.purchase), purchaseDiscount: money(r.purchaseDiscount), rrp: money(r.rrp), rrpDiscount: money(r.rrpDiscount), priceSource: r.priceSource || '', shopify: null, diff: null, ratio: null, title: '', status: '' };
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

module.exports = { parsePrice, chooseRrp, config, fetchRichmond, fetchRaw, fetchFeed, skuByCode, bySku, compare };
