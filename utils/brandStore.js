/**
 * Brands added through "Import new brand" — saved in a Shopify SHOP metafield
 * (ud_app.imported_brands, JSON [{ id, vendor, rule, code, addedAt }]), not on the server disk,
 * because Render wipes the disk on every restart.
 *
 * At startup (and after every save) they are merged into utils/brands.js BRANDS, so the stock
 * update, product codes, clean-up, Image Sync, order-ahead, Store Health and the Other Brands page
 * all work for an imported brand exactly like the built-in ones.
 */
const brands = require('./brands');
const { createGql } = require('./shopifyGql');

const gql = createGql({ timeout: 30000 });
const NS = 'ud_app', KEY = 'imported_brands';
const RULES = ['as-is', 'in-stock-5', 'always-5'];

// CFS brands we know about but which aren't set up yet — used to find a brand by name.
// (CFS has no public brand list; staff can always type the CFS brand ID instead.)
const CFS_KNOWN = [
  { id: 368, vendor: 'Modum' }, { id: 282, vendor: 'Alf Italia' }, { id: 330, vendor: 'Giner Y Colomer' },
  { id: 372, vendor: 'Eleonora' }, { id: 249, vendor: 'Kelston House' }, { id: 64, vendor: 'Nordal' },
  { id: 91, vendor: 'Willis & Gambier' }, { id: 284, vendor: 'Mindy Brownes' },
];

function clientFromEnv() {
  const store = process.env.SHOPIFY_STORE;
  const token = process.env.SHOPIFY_ACCESS_TOKEN || process.env.SHOPIFY_API_TOKEN;
  const version = process.env.SHOPIFY_API_VERSION || '2026-07';
  if (!store || !token) return null;
  return { url: `https://${store}/admin/api/${version}/graphql.json`, headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' } };
}

const Q = `query { shop { id metafield(namespace: "${NS}", key: "${KEY}") { value } } }`;
const M = `mutation s($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { userErrors { field message } } }`;

function clean(list) {
  return (Array.isArray(list) ? list : []).filter(b => b && Number(b.id) > 0 && String(b.vendor || '').trim())
    .map(b => ({ id: Number(b.id), vendor: String(b.vendor).trim(), rule: RULES.includes(b.rule) ? b.rule : 'as-is',
      code: String(b.code || '').toUpperCase().slice(0, 3) || undefined, addedAt: b.addedAt || null }));
}

/** Add saved brands to BRANDS (never changes or removes the built-in ones) */
function merge(list) {
  let added = 0;
  for (const b of clean(list)) {
    const cur = brands.getBrand(b.id);
    if (cur) { if (cur.imported) Object.assign(cur, b); continue; }
    brands.BRANDS.push({ ...b, imported: true });
    added++;
  }
  return added;
}

async function load(client = clientFromEnv()) {
  if (!client) return [];
  const d = await gql(client, Q);
  let list = [];
  try { list = JSON.parse(d.shop?.metafield?.value || '[]'); } catch (_) { list = []; }
  return clean(list);
}

/** Save (add or update) one brand, then merge it into BRANDS */
async function saveBrand(client, brand) {
  const d = await gql(client, Q);
  let list = [];
  try { list = JSON.parse(d.shop?.metafield?.value || '[]'); } catch (_) { list = []; }
  list = clean(list).filter(b => b.id !== Number(brand.id));
  list.push({ ...brand, addedAt: brand.addedAt || new Date().toISOString() });
  const r = await gql(client, M, { m: [{ ownerId: d.shop.id, namespace: NS, key: KEY, type: 'json', value: JSON.stringify(clean(list)) }] });
  const errs = r?.metafieldsSet?.userErrors || [];
  if (errs.length) throw new Error(`Saving the brand list: ${errs.map(e => e.message).join('; ')}`);
  merge(list);
  return clean(list);
}

/** Called once from server.js — the app still starts if Shopify isn't connected yet */
async function loadAtStartup() {
  try {
    const list = await load();
    const n = merge(list);
    if (n) console.log(`  ✓ Imported brands added to the brand list: ${list.map(b => `${b.vendor} (${b.id})`).join(', ')}`);
  } catch (e) {
    console.error(`  ✗ [brand list] could not load imported brands from Shopify — ${e.message}`);
  }
}

module.exports = { load, saveBrand, merge, loadAtStartup, clientFromEnv, CFS_KNOWN, RULES, NS, KEY };
