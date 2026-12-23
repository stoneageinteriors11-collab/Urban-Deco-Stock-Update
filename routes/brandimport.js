/**
 * Import new brand — CFS Shopify export → DRAFT products + collections   (mounted at /api/brand-import)
 *
 *   GET  /brands                    brands already set up + CFS brands we know by name
 *   POST /find        { query }     brand name or CFS brand ID → which brand
 *   POST /load        (SSE)         { brandId } open the CFS export page, read the link, download the CSV
 *   POST /upload      (multipart)   { brandId, file } backup: staff upload the export (.csv / .xlsx)
 *   POST /brand                     { sessionId, vendor, code, rule } confirm + save the brand (shop metafield)
 *   POST /plan        (SSE)         { sessionId } read-only planner: every product + the collections it needs
 *   POST /plan/edit                 { sessionId, handle, title?, colours?, include? }
 *   GET  /plan/:id/csv              the plan as CSV
 *   POST /collections (SSE)         { sessionId, keys, overrides, dryRun } create the ticked collections (unpublished)
 *   POST /create      (SSE)         { sessionId, handles, dryRun, skipWhiteBg, skipNonSquare } create DRAFT products
 *   POST /retry-photos (SSE)        { sessionId?, productIds } re-run Image Sync for created products
 *   GET  /review                    ?brandId — drafts created by imports (with "checked" ticks)
 *   POST /review/checked            { productId, checked }
 *   POST /activate    (SSE)         { productIds, dryRun } Set selected to Active
 *   GET  /created-collections       ?brandId — collections created by imports
 *   POST /publish-collections (SSE) { collectionIds, dryRun } put them on the same channels as similar collections
 *   GET  /runs  · GET /runs/:id/download · GET /runs/:id/csv · POST /runs/upload
 *   POST /undo        (SSE)         { runId, dryRun } undo one run (only what that run made / changed)
 *   POST /stop                      { runId } — finishes the current product, then stops
 *
 * Rules (owner decisions):
 *   products are ALWAYS DRAFT; prices exactly as CFS; compare-at kept in custom.cfs_compare_at_price only;
 *   a product is never created twice (handle + own SKUs re-checked right before each create);
 *   the export file is kept in memory only (Render wipes the disk).
 * Every Shopify call goes through utils/shopifyGql.js (THROTTLED / 429 / 5xx retries).
 */
const express = require('express');
const axios = require('axios');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { parse: parseCsv } = require('csv-parse/sync');
require('dotenv').config();

const B = require('../utils/brandImport');
const nameStore = require('../utils/rename/store');
const { renameInput, renameCollections } = require('../utils/rename/forImport');
const { getWriter } = require('../utils/rename/writers');
const brands = require('../utils/brands');
const brandStore = require('../utils/brandStore');
const { createGql, logRunError } = require('../utils/shopifyGql');
const imageSync = require('./imagesync');

const router = express.Router();
const gql = createGql({ timeout: 60000, retryNetwork: true, httpRetries: 4 });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const newId = p => `${p}-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
const safeId = id => /^[a-z]+-\d{14}-[0-9a-f]{6}$/.test(String(id || ''));
const numId = gid => String(gid || '').split('/').pop();
const apiVersion = () => process.env.SHOPIFY_API_VERSION || '2026-07';

const RUN_DIR = path.join(__dirname, '../uploads/brand-import/runs');
fs.mkdirSync(RUN_DIR, { recursive: true });

function graphqlClient() {
  const store = process.env.SHOPIFY_STORE;
  const token = process.env.SHOPIFY_ACCESS_TOKEN || process.env.SHOPIFY_API_TOKEN;
  if (!store || !token) throw new Error('Not connected to Shopify. Please click "Connect to Shopify" first.');
  return { url: `https://${store}/admin/api/${apiVersion()}/graphql.json`, headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' } };
}
const adminUrl = (kind, gid) => {
  const shop = String(process.env.SHOPIFY_STORE || '').replace(/\.myshopify\.com$/, '');
  return `https://admin.shopify.com/store/${shop}/${kind}/${numId(gid)}`;
};
const openSse = res => imageSync.helpers.openSse(res);   // same SSE + keep-awake as Image Sync

// ── Sessions (in memory only — the export file never goes to disk) ───────────
const sessions = new Map();
const SESSION_TTL = 8 * 60 * 60 * 1000;
setInterval(() => { const now = Date.now(); for (const [id, s] of sessions) if (now - s.at > SESSION_TTL) sessions.delete(id); }, 30 * 60 * 1000).unref();
function getSession(id) {
  const s = sessions.get(id);
  if (!s) throw new Error('This import session has expired (the server may have restarted). Please load the brand again.');
  s.at = Date.now();
  return s;
}

// ── Stop ─────────────────────────────────────────────────────────────────────
const stopRequests = new Set();
router.post('/stop', (req, res) => { if (req.body?.runId) stopRequests.add(req.body.runId); res.json({ ok: true }); });

// ── Run records (undo + CSV log) ─────────────────────────────────────────────
// Saved on the server AND offered as a download (Render wipes the disk); can be uploaded again.
// Products / collections also carry ud_brand_import.record = { runId, … } in Shopify, so Undo only
// ever touches what that run made.
const runFile = id => path.join(RUN_DIR, `${id}.json`);
function startRunRecord(kind, s, extra = {}) {
  return { type: 'ud-brand-import-run', version: 1, id: newId('run'), kind, createdAt: new Date().toISOString(),
    store: process.env.SHOPIFY_STORE, brandId: s?.brand?.id || null, vendor: s?.brand?.vendor || '', entries: [], log: [], ...extra };
}
function saveRunRecord(run) { fs.writeFileSync(runFile(run.id), JSON.stringify(run, null, 2)); }
function loadRunRecord(id) { if (!safeId(id)) return null; try { return JSON.parse(fs.readFileSync(runFile(id), 'utf8')); } catch (_) { return null; } }

// ── Shopify queries ──────────────────────────────────────────────────────────
const IMPORT_MF = `importRecord: metafield(namespace: "${B.IMPORT_MF.namespace}", key: "${B.IMPORT_MF.key}") { id value }`;
const Q_DEFS = `query d($after: String, $owner: MetafieldOwnerType!) { metafieldDefinitions(ownerType: $owner, first: 250, after: $after) {
  pageInfo { hasNextPage endCursor } nodes { namespace key type { name } } } }`;
const M_DEF_CREATE = `mutation c($d: MetafieldDefinitionInput!) { metafieldDefinitionCreate(definition: $d) { createdDefinition { id } userErrors { field message code } } }`;
const Q_SHOP = `query { shop { currencyCode } locations(first: 10) { nodes { id name } } }`;
const Q_HANDLES = `query h($q: String!) { products(first: 250, query: $q) { nodes { id handle } } }`;
const Q_SKUS = `query s($q: String!) { productVariants(first: 250, query: $q) { nodes { sku product { id handle vendor } } } }`;
const Q_VENDORS = `query v($after: String) { productVendors(first: 250, after: $after) { pageInfo { hasNextPage endCursor } nodes } }`;
const Q_COLLECTIONS = `query c($after: String) { collections(first: 250, after: $after) { pageInfo { hasNextPage endCursor }
  nodes { id title handle resourcePublicationsCount { count } ruleSet { appliedDisjunctively rules { column relation condition } } ${IMPORT_MF}
    sortMf: metafield(namespace: "custom", key: "sort_order") { value } brandMf: metafield(namespace: "custom", key: "brand") { value } } } }`;
const Q_COLLECTION_VENDORS = `query v($id: ID!) { collection(id: $id) { products(first: 30) { nodes { vendor } } } }`;
const Q_REF_PRODUCT_PUBS = `query { products(first: 1, query: "vendor:'Urban Deco' status:active", sortKey: CREATED_AT, reverse: true) {
  nodes { resourcePublications(first: 30) { nodes { publication { id } } } } } }`;
const Q_REF_COLLECTION_PUBS = `query r($q: String!) { collections(first: 10, query: $q) { nodes { title ruleSet { rules { column } }
  resourcePublications(first: 30) { nodes { publication { id } } } } } }`;
const M_PRODUCT_SET = `mutation p($input: ProductSetInput!) { productSet(input: $input, synchronous: true) {
  product { id handle variants(first: 250) { nodes { id sku } } } userErrors { field message code } } }`;
const M_PUBLISH = `mutation p($id: ID!, $input: [PublicationInput!]!) { publishablePublish(id: $id, input: $input) { userErrors { field message } } }`;
const M_UNPUBLISH = `mutation p($id: ID!, $input: [PublicationInput!]!) { publishableUnpublish(id: $id, input: $input) { userErrors { field message } } }`;
const M_PRODUCT_DELETE = `mutation d($input: ProductDeleteInput!) { productDelete(input: $input) { deletedProductId userErrors { field message } } }`;
const M_PRODUCT_STATUS = `mutation u($product: ProductUpdateInput!) { productUpdate(product: $product) { product { id status } userErrors { field message } } }`;
const M_COLLECTION_CREATE = `mutation c($input: CollectionInput!) { collectionCreate(input: $input) { collection { id title handle } userErrors { field message } } }`;
const M_COLLECTION_ADD = `mutation a($id: ID!, $productIds: [ID!]!) { collectionAddProducts(id: $id, productIds: $productIds) { userErrors { field message } } }`;
const M_COLLECTION_DELETE = `mutation d($input: CollectionDeleteInput!) { collectionDelete(input: $input) { deletedCollectionId userErrors { field message } } }`;
const M_MF_SET = `mutation m($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { userErrors { field message } } }`;
const Q_PRODUCT_RECORD = `query p($id: ID!) { product(id: $id) { id handle title vendor status mediaCount { count } ${IMPORT_MF} } }`;
const Q_VENDOR_PRODUCTS = `query p($q: String!, $after: String) { products(first: 100, after: $after, query: $q) { pageInfo { hasNextPage endCursor }
  nodes { id handle title vendor status createdAt totalInventory mediaCount { count } variantsCount { count } ${IMPORT_MF} } } }`;

const errs = (payload, what) => {
  const e = payload?.userErrors || [];
  if (e.length) throw new Error(`${what}: ${e.map(x => x.message).join('; ')}`);
};
const quote = s => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

async function productDefs(client) {
  const defs = new Map();
  let after = null;
  do {
    const d = await gql(client, Q_DEFS, { after, owner: 'PRODUCT' });
    for (const n of d.metafieldDefinitions.nodes) defs.set(`${n.namespace}.${n.key}`, n.type.name);
    after = d.metafieldDefinitions.pageInfo.hasNextPage ? d.metafieldDefinitions.pageInfo.endCursor : null;
  } while (after);
  return defs;
}
async function hasCompareAtDef(client) {
  let after = null;
  do {
    const d = await gql(client, Q_DEFS, { after, owner: 'PRODUCTVARIANT' });
    if (d.metafieldDefinitions.nodes.some(n => n.namespace === B.COMPARE_AT_KEY.namespace && n.key === B.COMPARE_AT_KEY.key)) return true;
    after = d.metafieldDefinitions.pageInfo.hasNextPage ? d.metafieldDefinitions.pageInfo.endCursor : null;
  } while (after);
  return false;
}
async function ensureCompareAtDef(client) {
  if (await hasCompareAtDef(client)) return false;
  const d = await gql(client, M_DEF_CREATE, { d: { name: 'CFS compare-at price', namespace: B.COMPARE_AT_KEY.namespace, key: B.COMPARE_AT_KEY.key,
    type: 'money', ownerType: 'PRODUCTVARIANT', description: 'Compare-at price from the CFS export (kept here so the product does not show as on sale)' } });
  const ue = d.metafieldDefinitionCreate.userErrors || [];
  if (ue.length && !ue.some(e => e.code === 'TAKEN')) throw new Error(`Creating the compare-at metafield: ${ue.map(e => e.message).join('; ')}`);
  return true;
}
/** Which of these handles / SKUs are already in the store (exact match) */
async function existing(client, { handles = [], skus = [] }) {
  const hs = new Set(), ss = new Map();
  for (let i = 0; i < handles.length; i += 40) {
    const q = handles.slice(i, i + 40).map(h => `handle:${quote(h)}`).join(' OR ');
    const d = await gql(client, Q_HANDLES, { q });
    for (const n of d.products.nodes) hs.add(n.handle);
  }
  for (let i = 0; i < skus.length; i += 40) {
    const q = skus.slice(i, i + 40).map(s => `sku:${quote(s)}`).join(' OR ');
    const d = await gql(client, Q_SKUS, { q });
    for (const n of d.productVariants.nodes) if (n.sku) ss.set(n.sku, n.product);
  }
  return { handles: hs, skus: ss };
}
async function storeVendors(client) {
  const out = [];
  let after = null;
  do {
    const d = await gql(client, Q_VENDORS, { after });
    out.push(...d.productVendors.nodes);
    after = d.productVendors.pageInfo.hasNextPage ? d.productVendors.pageInfo.endCursor : null;
  } while (after && out.length < 2000);
  return out;
}
async function storeCollections(client) {
  const out = [];
  let after = null;
  do {
    const d = await gql(client, Q_COLLECTIONS, { after });
    for (const c of d.collections.nodes) {
      const rules = c.ruleSet?.rules || [];
      let record = null; try { record = c.importRecord?.value ? JSON.parse(c.importRecord.value) : null; } catch (_) { record = null; }
      out.push({ id: c.id, title: c.title, handle: c.handle, channels: c.resourcePublicationsCount?.count ?? null, smart: !!c.ruleSet, disjunctive: !!c.ruleSet?.appliedDisjunctively,
        sortOrder: c.sortMf?.value ?? null, brand: c.brandMf?.value ?? null,
        tags: rules.filter(r => r.column === 'TAG' && r.relation === 'EQUALS').map(r => r.condition),
        vendors: rules.filter(r => r.column === 'VENDOR').map(r => r.condition),
        rules: rules.map(r => ({ column: r.column, relation: r.relation, condition: r.condition })), record });
    }
    after = d.collections.pageInfo.hasNextPage ? d.collections.pageInfo.endCursor : null;
  } while (after);
  return out;
}
// ── Collection sort order + brand label ──
const M_MF_DELETE = `mutation d($m: [MetafieldIdentifierInput!]!) { metafieldsDelete(metafields: $m) { userErrors { field message } } }`;
const Q_COLLECTION_SORT = `query c($id: ID!) { collection(id: $id) { id title sortMf: metafield(namespace: "custom", key: "sort_order") { value } brandMf: metafield(namespace: "custom", key: "brand") { value } } }`;
const brandVendors = () => brands.BRANDS.map(b => b.vendor).filter(v => v && v !== B.COLLECTION_BRAND);
async function writeSortFields(client, changes) {
  const m = [];
  for (const c of changes) {
    m.push({ ownerId: c.id, ...B.SORT_MF, value: String(c.to) });
    if (c.brandTo && c.brandTo !== c.brandFrom) m.push({ ownerId: c.id, ...B.BRAND_MF, value: c.brandTo });
  }
  for (let i = 0; i < m.length; i += 25) { const d = await gql(client, M_MF_SET, { m: m.slice(i, i + 25) }); errs(d.metafieldsSet, 'Setting the sort order'); }
}
/** Write the changes in small chunks; each chunk is saved in the run record straight after, so Undo knows the old values */
async function applySortChanges(client, run, changes, shouldStop = () => false) {
  let n = 0;
  for (let i = 0; i < changes.length; i += 12) {
    if (shouldStop()) break;
    const part = changes.slice(i, i + 12);
    await writeSortFields(client, part);
    for (const c of part) run.entries.push({ type: 'sort', collectionId: c.id, title: c.title, beforeSort: c.from, beforeBrand: c.brandFrom, afterSort: String(c.to), afterBrand: c.brandTo });
    saveRunRecord(run);
    n += part.length;
  }
  return n;
}
const sortNote = c => (c.placed ? `new sort order ${c.to}` : `sort order ${c.from} → ${c.to}`);

// Sales channels need the read_publications / write_publications permissions on the app's Shopify connection
const Q_APP_SCOPES = `query { currentAppInstallation { accessScopes { handle } } }`;
const CHANNEL_SCOPES = ['read_publications', 'write_publications'];
async function missingChannelScopes(client) {
  const d = await gql(client, Q_APP_SCOPES);
  const have = new Set((d.currentAppInstallation?.accessScopes || []).map(s => s.handle));
  return CHANNEL_SCOPES.filter(s => !have.has(s) && !(s.startsWith('read_') && have.has(s.replace('read_', 'write_'))));
}
const channelScopeMessage = missing => `The app isn't allowed to set sales channels yet (missing Shopify permission: ${missing.join(', ')}). `
  + 'To fix: open the app\'s home page → "Connect to Shopify", approve the new permissions, then copy the new token into Render (SHOPIFY_ACCESS_TOKEN).';
async function refPublications(client) {
  const p = await gql(client, Q_REF_PRODUCT_PUBS);
  const product = (p.products.nodes[0]?.resourcePublications.nodes || []).map(n => n.publication.id);
  const cat = await gql(client, Q_REF_COLLECTION_PUBS, { q: "title:'Sideboards' OR title:'Coffee Tables' OR title:'Dining Chairs'" });
  const category = (cat.collections.nodes.find(c => c.ruleSet)?.resourcePublications.nodes || []).map(n => n.publication.id);
  const rg = await gql(client, Q_REF_COLLECTION_PUBS, { q: 'title:Urban Deco*' });
  const range = (rg.collections.nodes.find(c => !c.ruleSet && c.resourcePublications.nodes.length)?.resourcePublications.nodes || []).map(n => n.publication.id);
  const brandCat = (rg.collections.nodes.find(c => c.ruleSet && c.resourcePublications.nodes.length)?.resourcePublications.nodes || []).map(n => n.publication.id);
  return { product, category, range: range.length ? range : category, brandCategory: brandCat.length ? brandCat : category };
}
async function locationAndCurrency(client) {
  const d = await gql(client, Q_SHOP);
  const locs = d.locations.nodes;
  const loc = locs.find(l => /^shop$/i.test(l.name)) || locs.find(l => /shop|warehouse|main/i.test(l.name)) || locs[0];
  if (!loc) throw new Error('No Shopify location found — can\'t set stock quantities');
  return { location: loc, currency: d.shop.currencyCode || 'GBP' };
}

// ── Reading the export ───────────────────────────────────────────────────────
function readRows(buf, name) {
  if (/\.xlsx?$/i.test(name)) {
    const XLSX = require('xlsx');
    const wb = XLSX.read(buf, { type: 'buffer' });
    return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '', raw: false });
  }
  return parseCsv(buf.toString('utf8'), { columns: true, bom: true, skip_empty_lines: true, relax_column_count: true, relax_quotes: true });
}
async function withRetries(fn, tries = 3, what = '') {
  let last;
  for (let i = 1; i <= tries; i++) {
    try { return await fn(i); } catch (e) { last = e; if (i < tries) { console.warn(`  ⚠ ${what} failed (${e.message}) — retry ${i}/${tries - 1}`); await module.exports._sleep(3000 * i); } }
  }
  throw last;
}
/** Open the CFS export page, read the link, download the CSV (generous timeouts, 2 retries each) */
async function fetchExport(brandId, say = () => {}) {
  const pageUrl = B.EXPORT_PAGE(brandId);
  say('CFS is building the file… (this can take a few minutes for a big brand)');
  const page = await withRetries(() => axios.get(pageUrl, { timeout: 300000, responseType: 'text', transformResponse: r => r }), 3, 'CFS export page');
  const html = String(page.data || '');
  const link = B.exportLinkFrom(html);
  if (!link) throw new Error('The CFS export page did not show a download link');
  const pageBrand = B.brandFromPage(html);
  say('Downloading the file…');
  const file = await withRetries(() => axios.get(link, { timeout: 300000, responseType: 'arraybuffer', maxContentLength: 300 * 1024 * 1024 }), 3, 'CFS export file');
  const buf = Buffer.from(file.data);
  if (!buf.length) throw new Error('The CFS export file is empty');
  return { buf, name: link.split('/').pop(), pageBrand, link };
}
function brandInfo(brandId) {
  const b = brands.getBrand(brandId);
  if (b) return { id: b.id, vendor: b.vendor, rule: b.rule, code: b.code || B.brandCode(b.vendor), setUp: true };
  const k = brandStore.CFS_KNOWN.find(x => x.id === Number(brandId));
  return k ? { id: k.id, vendor: k.vendor, rule: 'as-is', code: B.brandCode(k.vendor), setUp: false } : null;
}
/** Parsed file → new session (or throws a plain-language error) */
function makeSession({ brandId, buf, name, source, pageBrand }) {
  let rows;
  try { rows = readRows(buf, name); } catch (e) { throw new Error(`Could not read "${name}": ${e.message}`); }
  const known = brandInfo(brandId);
  const expected = pageBrand?.name || known?.vendor || null;
  const fi = B.fileInfo(name);
  if (fi && Number(brandId) && fi.id !== Number(brandId)) throw new Error(`"${name}" is the export for CFS brand ${fi.id}, not ${brandId}. Please use the file for the brand you are importing.`);
  const problems = B.checkFile(rows, { vendor: expected });
  if (problems.length) throw new Error(problems.join(' '));
  const products = B.groupProducts(rows);
  const fileVendor = products[0]?.vendor || expected || '';
  const s = {
    id: newId('imp'), at: Date.now(), source, fileName: name, fileDate: fi?.date || null,
    brand: { id: Number(brandId), vendor: known?.vendor || fileVendor, rule: known?.rule || 'as-is', code: known?.code || B.brandCode(fileVendor), setUp: !!known?.setUp, saved: !!known?.setUp },
    fileVendor, products, edits: {}, titles: {}, include: {}, plan: null, createdCollections: {}, created: {},
  };
  sessions.set(s.id, s);
  return s;
}
function sessionSummary(s, extra = {}) {
  return { sessionId: s.id, brand: s.brand, fileVendor: s.fileVendor, source: s.source, fileName: s.fileName, fileDate: s.fileDate,
    products: s.products.length, variants: s.products.reduce((a, p) => a + p.variants.length, 0),
    images: s.products.reduce((a, p) => a + p.images.length, 0), ...extra };
}

// ── Brand: find / load / upload / confirm ────────────────────────────────────
router.get('/brands', (req, res) => {
  res.json({ brands: brands.BRANDS.map(b => ({ id: b.id, vendor: b.vendor, rule: b.rule, code: b.code || B.brandCode(b.vendor), imported: !!b.imported })),
    known: brandStore.CFS_KNOWN.filter(k => !brands.getBrand(k.id)), rules: brands.RULE_TEXT });
});

router.post('/find', (req, res) => {
  const q = String(req.body?.query || '').trim();
  if (!q) return res.status(400).json({ error: 'Type a brand name or a CFS brand ID' });
  if (/^\d+$/.test(q)) return res.json({ brandId: Number(q), byId: true, ...(brandInfo(q) ? { brand: brandInfo(q) } : {}) });
  const all = [...brands.BRANDS.map(b => ({ id: b.id, vendor: b.vendor })), ...brandStore.CFS_KNOWN.filter(k => !brands.getBrand(k.id))];
  const m = B.matchBrand(q, all);
  if (m.exact) return res.json({ brandId: m.exact.id, brand: brandInfo(m.exact.id) });
  if (m.close.length) return res.json({ choices: m.close.map(b => brandInfo(b.id)) });
  res.json({ notFound: true, message: `No brand called "${q}" is known. Please type its CFS brand ID instead (the number in the CFS admin brand page).` });
});

router.post('/load', async (req, res) => {
  const brandId = Number(req.body?.brandId);
  const sse = openSse(res);
  const { send } = sse;
  try {
    if (!(brandId > 0)) throw new Error('Pick a brand first');
    const got = await fetchExport(brandId, m => send({ type: 'status', message: m }));
    const s = makeSession({ brandId, ...got, source: 'CFS export page' });
    if (got.pageBrand?.name && !brandInfo(brandId)) s.brand.vendor = s.fileVendor || got.pageBrand.name;
    let similar = [];
    try { similar = B.similarVendors(s.brand.vendor, await storeVendors(graphqlClient())); } catch (_) { /* not connected yet — checked again later */ }
    send({ type: 'done', ...sessionSummary(s, { similarVendors: similar, pageBrand: got.pageBrand }) });
  } catch (e) {
    logRunError('brand import: load export', { brand: brandId }, e);
    send({ type: 'error', message: `Couldn't get the export from CFS automatically: ${e.message}`, exportPage: brandId > 0 ? B.EXPORT_PAGE(brandId) : null, canUpload: true });
  }
  sse.end();
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 300 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(/\.(csv|xlsx?)$/i.test(file.originalname) ? null : new Error('Please upload the CFS export (.csv or .xlsx)'), true) });
router.post('/upload', (req, res) => {
  upload.single('file')(req, res, async err => {
    try {
      if (err) throw err;
      if (!req.file) throw new Error('No file uploaded');
      const brandId = Number(req.body?.brandId);
      if (!(brandId > 0)) throw new Error('Pick the brand first (name or CFS brand ID)');
      const s = makeSession({ brandId, buf: req.file.buffer, name: req.file.originalname, source: `uploaded file ${req.file.originalname}` });
      let similar = [];
      try { similar = B.similarVendors(s.brand.vendor, await storeVendors(graphqlClient())); } catch (_) {}
      res.json(sessionSummary(s, { similarVendors: similar }));
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
});

router.post('/brand', async (req, res) => {
  try {
    const s = getSession(req.body?.sessionId);
    const vendor = String(req.body?.vendor || s.brand.vendor).trim();
    const code = String(req.body?.code || s.brand.code).trim().toUpperCase().slice(0, 3);
    const rule = brandStore.RULES.includes(req.body?.rule) ? req.body.rule : s.brand.rule || 'as-is';
    if (!vendor) throw new Error('The vendor name is empty');
    const client = graphqlClient();
    const builtIn = brands.getBrand(s.brand.id);
    if (builtIn && !builtIn.imported) {
      if (builtIn.vendor !== vendor) throw new Error(`Brand ${s.brand.id} is already set up as "${builtIn.vendor}" — that name is used`);
    } else {
      await brandStore.saveBrand(client, { id: s.brand.id, vendor, rule, code });
    }
    s.brand = { ...s.brand, vendor, code, rule, saved: true, setUp: true };
    s.plan = null;   // vendor / code change the plan
    res.json({ ok: true, brand: s.brand });
  } catch (e) { logRunError('brand import: save brand', {}, e); res.status(400).json({ error: e.message }); }
});

// ── Planner (read-only) ──────────────────────────────────────────────────────
async function brandStock(brand) {
  const feed = await brands.fetchBrandFeed(brand.id);
  const stock = brands.buildBrandStock(feed, { ...brand, rule: brand.rule || 'as-is' });
  const names = new Map(), styles = new Map();
  for (const p of feed) {
    names.set(`UD-${p.productId}`, p.productName || '');
    for (const v of (Array.isArray(p.variants) ? p.variants : [])) {
      names.set(`UD-${p.productId}-${v.variantId}`, p.productName || '');
      if (v.variantOption) styles.set(`UD-${p.productId}-${v.variantId}`, String(v.variantOption).trim());   // "Mirror Only"
    }
  }
  return { stock, names, styles, count: feed.length };
}
/** The product as it will be created: Finish + Style split when the file squashed CFS styles into one colour */
function shapeFor(s, p, plan = s.plan) {
  const fix = plan.fixes.get(p.handle);
  const layout = B.styleLayout(p, fix, { styleOf: sku => plan.stock?.styles?.get(sku) || null, styleEdits: (s.styleEdits || {})[p.handle] || {}, finishEdits: (s.finishEdits || {})[p.handle] || {} });
  if (layout) return { p: B.applyLayout(p, layout), fix: null, layout };
  // colour still "Default" and nothing found → created without a colour option
  const bare = B.dropUnknownColour(p, fix);
  return bare ? { p: bare, fix: null, layout: null, noColour: true } : { p, fix, layout: null };
}

// ── Range images: the CFS ranges export, uploaded once (kept on disk until the server restarts) ──
const RANGE_IMAGES_FILE = path.join(RUN_DIR, '..', 'range-images.json');
let rangeImages = null;   // { index: Map, fileName, at }
function loadRangeImages() {
  if (rangeImages) return rangeImages;
  try {
    const j = JSON.parse(fs.readFileSync(RANGE_IMAGES_FILE, 'utf8'));
    rangeImages = { ...j, index: new Map(j.index) };
  } catch (_) { rangeImages = null; }
  return rangeImages;
}
function saveRangeImages() {
  try { fs.writeFileSync(RANGE_IMAGES_FILE, JSON.stringify({ ...rangeImages, index: [...rangeImages.index] })); } catch (e) { console.warn(`  ⚠ Could not save the range images file: ${e.message}`); }
}
const rangeImagesInfo = () => { const r = loadRangeImages(); return r ? { fileName: r.fileName, at: r.at, ranges: r.index.size } : null; };
/** Range / brand-category collections get the CFS range picture (matched by the CFS range name) */
function attachRangeImages(s) {
  const ri = loadRangeImages();
  for (const c of s.plan?.collections || []) {
    if (!['range', 'brand-category'].includes(c.kind) || !c.cfsRange) continue;
    // the pictures file uses the CFS name ("Humz X"), also when the store tag says "Urban Deco X"
    const cfsName = B.normBrand(s.brand.code) === 'ud' ? c.cfsRange.replace(/^Urban Deco /, `${s.brand.vendor} `) : c.cfsRange;
    const hit = ri?.index.get(B.normTitle(B.decodeEntities(cfsName)));
    c.image = hit ? { src: B.rangeImageUrl(s.brand.id, hit.image), cfsTitle: hit.title } : null;
    c.imageMissing = !!ri && !hit;
  }
}
async function imageReachable(src) {
  try {
    const r = await axios.head(src, { timeout: 15000, validateStatus: () => true });
    return r.status >= 200 && r.status < 300 && /^image\//i.test(String(r.headers?.['content-type'] || 'image/'));
  } catch (_) { return false; }
}
function rowFor(s, p0, ctx) {
  const origFix = ctx.fixes.get(p0.handle);
  const shaped = shapeFor(s, p0, ctx);
  const p = shaped.p, fix = shaped.fix;
  const category = B.categoryFor(p.type, B.categoryOrder(p));
  const chk = B.checkProduct(p, { fix, category, existsHandles: ctx.exists.handles, existsSkus: new Set(ctx.exists.skus.keys()) });
  const mf = B.productMetafields(p, ctx.defs);
  const vals = B.fixedValues(p, fix);
  const ci = Math.max(0, p.optionNames.findIndex(n => /colou?r|finish|shade/i.test(n)));
  const prices = p.variants.map(v => Number(v.price)).filter(Number.isFinite);
  const noStock = ctx.stock ? p.variants.filter(v => !ctx.stock.stock.has(v.sku)).map(v => v.sku) : [];
  if (noStock.length) chk.warnings.push(`${noStock.length} SKU(s) not in the CFS stock feed — quantity 0 (${noStock.slice(0, 3).join(', ')}${noStock.length > 3 ? '…' : ''})`);
  const badBarcodes = p.variants.map(v => ({ sku: v.sku, b: B.checkBarcode(v.barcode) })).filter(x => !x.b.ok && !x.b.empty);
  if (badBarcodes.length) chk.warnings.push(`Barcode skipped: ${badBarcodes.map(x => `${x.sku} ${x.b.reason}`).join('; ')}`);
  if (mf.skipped.length) chk.warnings.push(`Metafields not written: ${mf.skipped.map(x => `${x.key} (${x.reason})`).join(', ')}`);
  for (const r of Object.values(fix?.renames || {})) if (r.confidence === 'low' || r.confidence === 'medium') chk.warnings.push(`Colour "${r.from}" → "${r.to}" (from ${r.source}) — please check`);
  const dupHit = chk.errors.find(e => /^Already in the store/.test(e));
  const needs = chk.errors.some(e => /^Needs a colour/.test(e));
  let status = dupHit ? 'in-store' : needs && chk.errors.length === 1 ? 'needs-colour' : chk.errors.length ? 'error' : 'ready';
  if (shaped.noColour && status === 'ready') {
    status = 'no-colour';   // ticked: created without a colour unless staff type one
    chk.warnings.unshift('No colour found (no CFS finish or colour in the file) — it will be created without a colour option. Type one above if you know it.');
  }
  if (shaped.layout && status === 'ready') {
    status = 'needs-check';   // unticked until staff have looked at the Finish + Style split
    chk.warnings.unshift('Made into two options, Finish + Style, from the CFS styles — check the variant list, then tick it to create');
  }
  if (B.isClearance(s.titles[p.handle] || p.title)) {
    status = 'clearance';   // "Clearance - …" products are never imported
    chk.warnings.unshift('Clearance product — skipped, it is not imported');
  }
  // Where the product will be: existing smart collections it joins by its tags / title (real store rules),
  // plus the brand collections this import creates (ranges, brand + category)
  const tags = B.tagsFor(p, { storeTags: ctx.storeTags });
  const homes = B.homesFor({ title: s.titles[p.handle] || p.title, tags, vendor: B.productVendor(s.brand), type: category?.name || p.type }, ctx.store || []);
  const planned = (ctx.collections || []).filter(c => c.products.includes(p.handle) && c.group !== 'other' && c.status !== 'exists' && c.ticked).map(c => c.title);
  const manualExisting = (ctx.collections || []).filter(c => c.products.includes(p.handle) && c.status === 'exists' && !c.existing.smart).map(c => c.existing.title);
  const collections = [...new Set([...homes.category, ...manualExisting, ...planned.map(t => `${t} (new)`), ...homes.room])];
  const noHome = !homes.category.length && !manualExisting.length;
  // every variant: file value → value it will get, so staff can see repeated values and where they come from
  const ownId = String(B.ownCfsId(p) || '');
  const valueCount = new Map();
  vals.forEach(vs => valueCount.set(vs.join(' / '), (valueCount.get(vs.join(' / ')) || 0) + 1));
  const variantRows = p.variants.map((v, i) => {
    const cfsId = String(B.parseSku(v.sku)?.cfsId || '');
    return { sku: v.sku, fileValue: p0.variants[i].values.join(' / '), value: vals[i].join(' / '), price: v.price, cfsId,
      otherProduct: !!(cfsId && ownId && cfsId !== ownId), cfsName: ctx.stock?.names.get(v.sku) || '', repeated: valueCount.get(vals[i].join(' / ')) > 1 };
  });
  if (noHome) chk.warnings.push(`Not in any existing category collection${homes.room.length ? ` (only ${homes.room.join(', ')})` : ''} — tick a NEW collection for it in step 3 if needed`);
  return {
    handle: p.handle, title: s.titles[p.handle] || p.title, fileTitle: p.title, status, errors: chk.errors, warnings: chk.warnings,
    colours: shaped.noColour ? [] : [...new Set(vals.map(v => v[ci]))], options: p0.optionNames, variants: p.variants.length,
    priceMin: prices.length ? Math.min(...prices) : null, priceMax: prices.length ? Math.max(...prices) : null,
    photosInFile: p.images.length, type: p.type, category: category?.name || '', categoryFrom: category?.from || '',
    cfsCategories: B.categoryGroups(p).main, range: p.range, collections, homes: homes.category, noHome, tags, variantRows, ownCfsId: ownId,
    renames: shaped.layout   // show the finish the product will really get ("Walnut", not "Walnut Buffet")
      ? Object.fromEntries(Object.entries(origFix?.renames || {}).map(([k, r]) => [k, { ...r, to: (shaped.layout.rows.find(x => x.fileValue === r.from) || {}).finish || r.to }]))
      : origFix?.renames || {},
    needs: origFix?.needs || [], ownSkus: B.ownSkus(p), layout: shaped.layout ? shaped.layout.rows : null,
    include: status === 'clearance' ? false : s.include[p.handle] !== undefined ? s.include[p.handle] : status === 'ready' || status === 'no-colour',
  };
}
async function buildPlan(s, client, send = () => {}) {
  // own brand: "Humz X" tags become "Urban Deco X" (from the untouched file rows, so changing the code and planning again is safe)
  s.fileProducts = s.fileProducts || s.products;
  s.products = s.fileProducts.map(p => B.ownTags(p, s.brand));
  send({ type: 'status', message: 'Reading the store\'s metafield definitions…' });
  const defs = await productDefs(client);
  send({ type: 'status', message: `Loading the CFS stock feed for ${s.brand.vendor}…` });
  let stock = null, stockProblem = null;
  try { stock = await brandStock(s.brand); } catch (e) { stockProblem = e.message; }
  const fixes = B.fixDefaults(s.products, { cfsName: sku => stock?.names.get(sku) || null, edits: s.edits });
  send({ type: 'status', message: 'Checking which products are already in the store…' });
  const exists = await existing(client, { handles: s.products.map(p => p.handle), skus: [...new Set(s.products.flatMap(p => B.ownSkus(p)))] });
  send({ type: 'status', message: 'Reading the store\'s collections…' });
  const store = await storeCollections(client);
  const storeTags = B.storeTagSet(store);
  // clearance products are skipped, so they must not create or fill any collection
  const planProducts = s.products.filter(p => !B.isClearance(s.titles[p.handle] || p.title));
  const draftCols = B.planCollections(planProducts, { vendor: s.brand.vendor, code: s.brand.code, store, names: s.colNames });
  // Range names already used by another brand's manual collection → add the brand to the name
  const rangeOwners = new Map();
  for (const c of draftCols.filter(c => c.kind === 'range' && c.status === 'exists' && !c.existing.smart)) {
    const d = await gql(client, Q_COLLECTION_VENDORS, { id: c.existing.id });
    rangeOwners.set(B.normTitle(c.title), new Set(d.collection.products.nodes.map(n => n.vendor)));
  }
  const collections = rangeOwners.size ? B.planCollections(planProducts, { vendor: s.brand.vendor, code: s.brand.code, store, rangeOwners, names: s.colNames }) : draftCols;
  s.nameBook = await nameStore.loadBook(gql, client);   // SEO renaming: new collections get the new range name
  renameCollections(collections, B.productVendor(s.brand), s.nameBook, store);
  for (const c of collections) if (s.createdCollections[c.key]) { c.status = 'created'; c.createdId = s.createdCollections[c.key]; }
  attachRangeImages({ ...s, plan: { collections } });
  const ctx = { defs, stock, fixes, exists, collections, store, storeTags };
  const rows = s.products.map(p => rowFor(s, p, ctx));
  // NEW category names: say where their products already go, so staff can see nothing is left out
  for (const c of collections) {
    if (c.kind !== 'category' || c.status === 'exists') continue;
    const rs = rows.filter(r => c.products.includes(r.handle));
    c.alsoIn = [...new Set(rs.flatMap(r => r.homes))];
    c.withoutHome = rs.filter(r => r.noHome).length;
  }
  const counts = rows.reduce((a, r) => { a[r.status] = (a[r.status] || 0) + 1; return a; }, {});
  s.plan = { at: new Date().toISOString(), defs, stock, fixes, exists, collections, rows, stockProblem, counts, store, storeTags };
  return s.plan;
}
const planOut = (s, plan) => ({ sessionId: s.id, brand: s.brand, rows: plan.rows, collections: plan.collections, counts: plan.counts,
  stockProblem: plan.stockProblem, stockProducts: plan.stock?.count ?? null, rangeImages: rangeImagesInfo() });

// The CFS ranges export (vTitle, vImage…) → pictures for the range collections this import creates
router.post('/range-images', (req, res) => {
  upload.single('file')(req, res, async err => {
    try {
      if (err) throw err;
      if (!req.file) throw new Error('No file uploaded');
      const rows = readRows(req.file.buffer, req.file.originalname);
      if (!rows.length || !('vTitle' in rows[0]) || !('vImage' in rows[0])) throw new Error('This is not the CFS ranges export — it needs the vTitle and vImage columns');
      rangeImages = { index: B.rangeImageIndex(rows), fileName: req.file.originalname, at: new Date().toISOString() };
      saveRangeImages();
      const s = req.body?.sessionId ? sessions.get(req.body.sessionId) : null;
      if (s?.plan) attachRangeImages(s);
      const cols = s?.plan?.collections || [];
      res.json({ ...rangeImagesInfo(), matched: cols.filter(c => c.image).length, missing: cols.filter(c => c.imageMissing).map(c => c.cfsRange),
        collections: s?.plan ? cols : null });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
});
router.get('/range-images', (req, res) => res.json({ rangeImages: rangeImagesInfo() }));

router.post('/plan', async (req, res) => {
  const sse = openSse(res);
  const { send } = sse;
  let s;
  try {
    s = getSession(req.body?.sessionId);
    const plan = await buildPlan(s, graphqlClient(), send);
    if (plan.stockProblem) send({ type: 'warn', message: `CFS stock feed problem: ${plan.stockProblem} — products can't be created until it works again` });
    send({ type: 'done', ...planOut(s, plan) });
  } catch (e) {
    logRunError('brand import: plan', { brand: s?.brand?.vendor }, e);
    send({ type: 'error', message: e.message });
  }
  sse.end();
});

router.post('/plan/edit', (req, res) => {
  try {
    const s = getSession(req.body?.sessionId);
    const p = s.products.find(x => x.handle === req.body?.handle);
    if (!p) throw new Error('Product not found in this file');
    if (typeof req.body.title === 'string') { const tt = req.body.title.trim(); if (tt && tt !== p.title) s.titles[p.handle] = tt; else delete s.titles[p.handle]; }
    if (req.body.colours && typeof req.body.colours === 'object') {
      s.edits[p.handle] = { ...(s.edits[p.handle] || {}) };
      for (const [opt, val] of Object.entries(req.body.colours)) { const v = String(val || '').trim(); if (v) s.edits[p.handle][opt] = v; else delete s.edits[p.handle][opt]; }
    }
    if (req.body.styles && typeof req.body.styles === 'object') {
      s.styleEdits = s.styleEdits || {};
      s.styleEdits[p.handle] = { ...(s.styleEdits[p.handle] || {}) };
      for (const [sku, val] of Object.entries(req.body.styles)) { const v = String(val || '').trim(); if (v) s.styleEdits[p.handle][sku] = v; else delete s.styleEdits[p.handle][sku]; }
    }
    if (req.body.finishes && typeof req.body.finishes === 'object') {
      s.finishEdits = s.finishEdits || {};
      s.finishEdits[p.handle] = { ...(s.finishEdits[p.handle] || {}) };
      for (const [sku, val] of Object.entries(req.body.finishes)) { const v = String(val || '').trim(); if (v) s.finishEdits[p.handle][sku] = v; else delete s.finishEdits[p.handle][sku]; }
    }
    if (typeof req.body.include === 'boolean') s.include[p.handle] = req.body.include;
    if (s.plan) {
      // re-check just this product (no Shopify calls)
      s.plan.fixes = B.fixDefaults(s.products, { cfsName: sku => s.plan.stock?.names.get(sku) || null, edits: s.edits });
      const row = rowFor(s, p, s.plan);
      s.plan.rows = s.plan.rows.map(r => (r.handle === p.handle ? row : r));
      s.plan.counts = s.plan.rows.reduce((a, r) => { a[r.status] = (a[r.status] || 0) + 1; return a; }, {});
      return res.json({ row, counts: s.plan.counts });
    }
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.get('/plan/:id/csv', (req, res) => {
  try {
    const s = getSession(req.params.id);
    if (!s.plan) throw new Error('Run the planner first');
    const rows = s.plan.rows.map(r => ({ ...r, colours: r.colours.join(' | '), errors: r.errors.join(' | '), warnings: r.warnings.join(' | '),
      collections: r.collections.join(' | '), cfsCategories: r.cfsCategories.join(' | '), tags: r.tags.join(', ') }));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="import-plan-${B.handleize(s.brand.vendor)}-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send('﻿' + B.toCsv(rows, ['handle', 'title', 'status', 'include', 'colours', 'variants', 'priceMin', 'priceMax', 'photosInFile', 'type', 'category', 'categoryFrom', 'range', 'cfsCategories', 'collections', 'tags', 'errors', 'warnings']));
  } catch (e) { res.status(400).send(e.message); }
});

// ── Collections ──────────────────────────────────────────────────────────────
const M_COLLECTION_RENAME = `mutation r($input: CollectionInput!) { collectionUpdate(input: $input) { userErrors { field message } } }`;
const cleanName = v => String(v || '').replace(/\s+/g, ' ').trim();

// A different name for a collection that is not made yet (nothing is written to Shopify). Empty name = back to the suggested one.
router.post('/plan/collection-name', (req, res) => {
  try {
    const s = getSession(req.body?.sessionId);
    if (!s.plan) throw new Error('Run the planner first');
    const c = s.plan.collections.find(x => x.key === req.body.key);
    if (!c) throw new Error('Collection not found in the plan');
    if (c.status === 'created' || c.appMade) throw new Error('This collection is already made — rename it in Shopify from here instead');
    const title = cleanName(req.body.title);
    if (title.length > 255) throw new Error('That name is too long');
    s.colNames = s.colNames || {};
    if (!title || title === c.defaultTitle) delete s.colNames[c.key];
    else {
      if (s.plan.collections.some(x => x.key !== c.key && B.normTitle(x.title) === B.normTitle(title))) throw new Error(`Another collection in this plan is already called "${title}"`);
      s.colNames[c.key] = title;
    }
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Rename a collection the import already made (title only — the web address stays). dryRun = preview. Undo in step 6.
router.post('/collections/rename', async (req, res) => {
  const dryRun = req.body?.dryRun !== false && req.body?.dryRun !== 'false';
  try {
    const title = cleanName(req.body?.title);
    if (!title) throw new Error('Type the new name');
    if (title.length > 255) throw new Error('That name is too long');
    const client = graphqlClient();
    const store = await storeCollections(client);
    const c = store.find(x => x.id === req.body?.collectionId);
    if (!c) throw new Error('Collection not found in Shopify');
    if (!c.record) throw new Error('Only collections made by Import new brand can be renamed here');
    if (c.title === title) throw new Error('That is already its name');
    const other = store.find(x => x.id !== c.id && B.normTitle(x.title) === B.normTitle(title));
    if (other) throw new Error(`Another collection is already called "${other.title}"`);
    const message = `"${c.title}" → "${title}" (the web address stays the same)`;
    if (dryRun) return res.json({ dryRun: true, message });
    const run = startRunRecord('rename', null, { vendor: c.record.vendor });
    const d = await gql(client, M_COLLECTION_RENAME, { input: { id: c.id, title } });
    errs(d.collectionUpdate, 'Renaming');
    run.entries.push({ type: 'rename', collectionId: c.id, title, before: c.title, after: title });
    run.log.push({ collectionId: c.id, title, status: 'ok', result: `Renamed ${message}` });
    saveRunRecord(run);
    res.json({ dryRun: false, message, runId: run.id });
  } catch (e) { logRunError('brand import: rename collection', { handle: req.body?.title }, e); res.status(400).json({ error: e.message }); }
});

function collectionInput(c, vendor, runId, sortOrder = null) {
  const input = { title: c.title, handle: B.handleize(c.handleTitle || c.title),
    metafields: [{ ...B.IMPORT_MF, type: 'json', value: JSON.stringify({ runId, at: new Date().toISOString(), vendor, kind: c.kind, key: c.key }) }] };
  if (c.descriptionHtml) input.descriptionHtml = c.descriptionHtml;
  if (c.seo) input.seo = c.seo;
  if (sortOrder != null) input.metafields.push({ ...B.SORT_MF, value: String(sortOrder) }, { ...B.BRAND_MF, value: B.COLLECTION_BRAND });
  if (c.smart) {
    const rules = (c.rule?.tags || [c.title]).map(tag => ({ column: 'TAG', relation: 'EQUALS', condition: tag }));
    if (c.rule?.vendor) rules.push({ column: 'VENDOR', relation: 'EQUALS', condition: c.rule.vendor });
    input.ruleSet = { appliedDisjunctively: false, rules };
  }
  return input;
}

router.post('/collections', async (req, res) => {
  const dryRun = req.body?.dryRun !== false && req.body?.dryRun !== 'false';
  const sse = openSse(res);
  const { send } = sse;
  let s, run;
  const runId = newId('stop');
  send({ type: 'run', runId });
  try {
    s = getSession(req.body?.sessionId);
    if (!s.plan) throw new Error('Run the planner first');
    const client = graphqlClient();
    const keys = new Set(req.body?.keys || []);
    const overrides = req.body?.overrides || {};   // key → { title?, smart?, useExisting? }
    const picked = s.plan.collections.filter(c => keys.has(c.key)).map(c => ({ ...c, ...(overrides[c.key] || {}) }));
    if (!picked.length) throw new Error('No collections ticked');
    // remember the ticks: products created later are added to the ticked manual collections
    if (!dryRun) for (const c of s.plan.collections) { c.ticked = keys.has(c.key); if (overrides[c.key]?.useExisting) c.useExisting = true; }
    if (!dryRun && !s.brand.saved) throw new Error('Confirm the brand first (step 1) so it is saved');
    run = startRunRecord('collections', s);
    const created = s.created;   // handle → product id (products already made in this session)
    let done = 0;
    // Sort order + brand label for the collections about to be made (they join the end of the brand's block)
    const willCreate = picked.filter(c => !(c.status === 'created' || s.createdCollections[c.key])
      && !(c.status === 'exists' || (c.status === 'near' && c.useExisting)) && ['range', 'brand-category'].includes(c.kind));
    let sp = null;
    if (willCreate.length) {
      const pseudo = willCreate.map(c => ({ id: null, key: c.key, title: c.title, record: { vendor: s.brand.vendor, kind: c.kind }, sortOrder: null, brand: null, tags: [], vendors: [] }));
      const storeNow = await storeCollections(client);
      const isOwn = B.normBrand(s.brand.code) === 'ud';
      sp = B.sortPlan([...storeNow, ...pseudo], s.brand.vendor, brandVendors(), { newOnly: true, own: isOwn, ownEnd: isOwn ? await detectOwnEnd(client, storeNow, s.brand) : null });
      const real = sp.changes.filter(x => x.id);
      const moved = real.filter(x => !x.placed).length;
      const head = { title: 'Collection order', kind: 'order', smart: false, status: dryRun ? 'dry_run' : 'ok',
        result: `${willCreate.length} new collection(s) get the next sort order numbers (${sp.changes.filter(x => !x.id).map(x => x.to).join(', ')}) and brand "${B.COLLECTION_BRAND}"`
          + (moved ? `; ${moved} other collection(s) after this brand move along to make room` : '') + (sp.notices.length ? ` — ${sp.notices.join(' ')}` : '') };
      if (!dryRun && real.length) await applySortChanges(client, run, real);
      run.log.push(head); send({ type: 'collection', done: 0, total: picked.length, ...head });
    }
    const sortFor = key => sp?.changes.find(x => !x.id && x.key === key);
    for (const c of picked) {
      if (stopRequests.has(runId)) { send({ type: 'status', message: 'Stopped' }); break; }
      done++;
      const productIds = c.products.map(h => created[h]).filter(Boolean);
      const line = { title: c.title, kind: c.kind, smart: c.smart };
      try {
        if (c.status === 'created' || s.createdCollections[c.key]) { line.result = 'already created in this session'; }
        else if ((c.status === 'exists' || (c.status === 'near' && c.useExisting)) ) {
          const target = c.existing || c.near;
          if (!target.smart && productIds.length) {
            if (!dryRun) { const d = await gql(client, M_COLLECTION_ADD, { id: target.id, productIds }); errs(d.collectionAddProducts, 'Adding products'); }
            line.result = `${dryRun ? 'Would add' : 'Added'} ${productIds.length} product(s) to the existing collection "${target.title}"`;
          } else line.result = target.smart ? `Existing smart collection "${target.title}" — products join it by tag` : `Existing collection "${target.title}" — products are added when they are created`;
        } else {
          const sortInfo = sortFor(c.key);
          const input = collectionInput(c, s.brand.vendor, run.id, sortInfo?.to);
          if (!c.smart && productIds.length) input.products = productIds;
          let imageNote = '';
          if (c.image?.src) {
            if (await imageReachable(c.image.src)) { input.image = { src: c.image.src, altText: c.title }; imageNote = ' — with the CFS range picture'; }
            else imageNote = ' — the CFS range picture could not be found, so no picture';
          } else if (['range', 'brand-category'].includes(c.kind)) imageNote = c.imageMissing ? ' — no picture (range not in the ranges file)' : ' — no picture (upload the CFS ranges file first)';
          line.image = input.image?.src || '';
          if (dryRun) {
            line.result = c.smart ? `Would create smart collection (${input.ruleSet.rules.map(r => `${r.column.toLowerCase()} = ${r.condition}`).join(' AND ')}), unpublished`
              : `Would create manual collection with ${productIds.length} product(s) already created (others are added when created), unpublished`;
          } else {
            const d = await gql(client, M_COLLECTION_CREATE, { input });
            errs(d.collectionCreate, `Creating "${c.title}"`);
            const col = d.collectionCreate.collection;
            s.createdCollections[c.key] = col.id;
            run.entries.push({ type: 'collection', collectionId: col.id, title: col.title, handle: col.handle, kind: c.kind, key: c.key });
            saveRunRecord(run);
            line.result = `Created (unpublished) — ${col.handle}`;
            line.collectionId = col.id;
          }
          line.result += imageNote + (sortInfo ? ` — sort order ${sortInfo.to}, brand "${B.COLLECTION_BRAND}"` : '');
        }
        line.status = dryRun ? 'dry_run' : 'ok';
      } catch (e) {
        logRunError('brand import: collections', { brand: s.brand.vendor, handle: c.title }, e);
        line.status = 'error'; line.result = e.message;
      }
      run.log.push(line);
      send({ type: 'collection', done, total: picked.length, ...line });
    }
    if (!dryRun) saveRunRecord(run);
    send({ type: 'done', dryRun, runId: !dryRun ? run.id : null, log: run.log });
  } catch (e) {
    logRunError('brand import: collections', { brand: s?.brand?.vendor }, e);
    send({ type: 'error', message: e.message });
  }
  stopRequests.delete(runId);
  sse.end();
});

// ── Match collections to CFS ─────────────────────────────────────────────────
// One CFS range = one collection. Creates the missing ones, fixes rules, removes the extra category splits (only ones this import made).
const Q_COL_DETAIL = `query colDetail($id: ID!) { collection(id: $id) { id title handle descriptionHtml sortOrder templateSuffix image { url altText }
  resourcePublications(first: 50) { nodes { publication { id } } } products(first: 50) { nodes { tags } } } }`;
const M_COLLECTION_RULES = `mutation rules($input: CollectionInput!) { collectionUpdate(input: $input) { userErrors { field message } } }`;
const M_REDIRECT = `mutation r($urlRedirect: UrlRedirectInput!) { urlRedirectCreate(urlRedirect: $urlRedirect) { urlRedirect { id } userErrors { field message } } }`;
const M_REDIRECT_DELETE = `mutation d($id: ID!) { urlRedirectDelete(id: $id) { deletedUrlRedirectId userErrors { field message } } }`;
const ruleText = rules => rules.map(r => `${r.column.toLowerCase()} = ${r.condition}`).join(' AND ');

router.post('/collections/match', async (req, res) => {
  const dryRun = req.body?.dryRun !== false && req.body?.dryRun !== 'false';
  const publishNew = req.body?.publishNew !== false;
  const sse = openSse(res);
  const { send } = sse;
  let s, run;
  const runId = newId('stop');
  send({ type: 'run', runId });
  try {
    s = getSession(req.body?.sessionId);
    if (!s.plan) throw new Error('Run the planner first');
    if (!dryRun && !s.brand.saved) throw new Error('Confirm the brand first (step 1) so it is saved');
    const client = graphqlClient();
    const vendor = s.brand.vendor;
    const store = await storeCollections(client);
    const m = B.matchRanges(s.plan.collections, store, vendor);
    if (!m.ranges.length) throw new Error('The plan has no CFS ranges — run the planner on the whole brand export first');
    const rangeTags = new Set(m.ranges.map(e => e.cfsRange.toLowerCase()));
    // look at what would be removed: published? which CFS range are its products in?
    const removals = [], notInFile = [];
    for (const c of m.remove) {
      const d = (await gql(client, Q_COL_DETAIL, { id: c.id })).collection;
      const hits = new Map();
      for (const p of d.products.nodes) for (const t of p.tags) if (rangeTags.has(t.toLowerCase())) hits.set(t.toLowerCase(), (hits.get(t.toLowerCase()) || 0) + 1);
      if (d.products.nodes.length && !hits.size) { notInFile.push(c); continue; }
      const top = [...hits.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
      removals.push({ c, d, pubs: d.resourcePublications.nodes.map(n => n.publication.id), range: top });
    }
    const wantPublish = publishNew && removals.some(r => r.pubs.length) && m.create.length > 0;
    const total = m.keep.length + m.other.length + m.check.length + notInFile.length + m.create.length + m.rerule.length + removals.length;
    send({ type: 'status', message: `${m.ranges.length} CFS range(s) in this brand's file — keep ${m.keep.length}, create ${m.create.length}, fix rule ${m.rerule.length}, remove ${removals.length}` });
    run = startRunRecord('match', s);
    let done = 0;
    const out = (action, title, status, message) => { const line = { action, title, status, message }; run.log.push(line); send({ type: 'item', done: ++done, total, ...line }); };
    for (const { c } of m.keep) out('Keep', c.title, 'ok', 'Already matches a CFS range');
    for (const { c, e } of m.other) out('Left alone', c.title, 'skipped', `Already there for "${e.cfsRange}" and not made by this import`);
    for (const c of m.check) out('Check by hand', c.title, 'skipped', 'Matches no range in this file — left alone');
    for (const c of notInFile) out('Check by hand', c.title, 'skipped', 'Its products are not in this export file — left alone');
    const stopped = () => stopRequests.has(runId);
    const newHandles = new Map();   // CFS range (lower case) → web address of its collection
    for (const { c, e } of [...m.keep, ...m.rerule, ...m.other]) newHandles.set(e.cfsRange.toLowerCase(), c.handle);

    // 1. create the missing CFS ranges (they get the next sort order numbers of the brand)
    if (m.create.length && !stopped()) {
      const items = m.create.map(({ e }) => ({ ...e, smart: true, rule: { tags: [e.cfsRange] } }));
      const removing = new Set(removals.map(r => r.c.id));
      const pseudo = items.map(c => ({ id: null, key: c.key, title: c.title, record: { vendor, kind: c.kind }, sortOrder: null, brand: null, tags: [], vendors: [] }));
      const keepNow = store.filter(x => !removing.has(x.id));
      const isOwn = B.normBrand(s.brand.code) === 'ud';
      const sp = B.sortPlan([...keepNow, ...pseudo], vendor, brandVendors(), { newOnly: true, own: isOwn, ownEnd: isOwn ? await detectOwnEnd(client, keepNow, s.brand) : null });
      const real = sp.changes.filter(x => x.id);
      if (!dryRun && real.length) await applySortChanges(client, run, real);
      const pubs = wantPublish ? await refPublications(client) : null;
      for (const c of items) {
        if (stopped()) break;
        try {
          const sortInfo = sp.changes.find(x => !x.id && x.key === c.key);
          const input = collectionInput(c, vendor, run.id, sortInfo?.to);
          if (c.image?.src && await imageReachable(c.image.src)) input.image = { src: c.image.src, altText: c.title };
          const what = `smart collection (${ruleText(input.ruleSet.rules)})${input.image ? ' with the CFS range picture' : ', no picture'}${sortInfo ? `, sort order ${sortInfo.to}` : ''}`;
          if (dryRun) { newHandles.set(c.cfsRange.toLowerCase(), input.handle); out('Create', c.title, 'dry_run', `Would create ${what}, ${wantPublish ? 'published' : 'unpublished'}`); continue; }
          const d = await gql(client, M_COLLECTION_CREATE, { input });
          errs(d.collectionCreate, `Creating "${c.title}"`);
          const col = d.collectionCreate.collection;
          s.createdCollections[c.key] = col.id;
          newHandles.set(c.cfsRange.toLowerCase(), col.handle);
          run.entries.push({ type: 'collection', collectionId: col.id, title: col.title, handle: col.handle, kind: c.kind, key: c.key });
          saveRunRecord(run);
          let note = '';
          if (wantPublish) {
            const list = c.kind === 'range' ? pubs.range : pubs.brandCategory;
            const p = await gql(client, M_PUBLISH, { id: col.id, input: list.map(publicationId => ({ publicationId })) });
            errs(p.publishablePublish, 'Publishing');
            run.entries.push({ type: 'publish', collectionId: col.id, title: col.title, publicationIds: list });
            saveRunRecord(run);
            note = `, published to ${list.length} sales channel(s)`;
          }
          out('Create', c.title, 'ok', `Created ${what}${note}`);
        } catch (err) { logRunError('brand import: match collections', { brand: vendor, handle: c.title }, err); out('Create', c.title, 'error', err.message); }
      }
    }
    // 2. give same-named collections the CFS range rule
    for (const { c, e } of m.rerule) {
      if (stopped()) break;
      const after = [{ column: 'TAG', relation: 'EQUALS', condition: e.cfsRange }];
      const text = `rule ${ruleText(c.rules)} → ${ruleText(after)}`;
      try {
        if (dryRun) { out('Fix rule', c.title, 'dry_run', `Would change the ${text}`); continue; }
        const d = await gql(client, M_COLLECTION_RULES, { input: { id: c.id, ruleSet: { appliedDisjunctively: false, rules: after } } });
        errs(d.collectionUpdate, 'Changing the rule');
        run.entries.push({ type: 'rerule', collectionId: c.id, title: c.title, before: { appliedDisjunctively: c.disjunctive, rules: c.rules }, after: e.cfsRange });
        saveRunRecord(run);
        out('Fix rule', c.title, 'ok', `Changed the ${text}`);
      } catch (err) { logRunError('brand import: match collections', { brand: vendor, handle: c.title }, err); out('Fix rule', c.title, 'error', err.message); }
    }
    // 3. remove the extra splits — only once every missing range was made
    const failed = run.log.some(l => l.action === 'Create' && l.status === 'error');
    for (const r of removals) {
      if (stopped()) break;
      const { c, d } = r;
      const target = r.range && newHandles.get(r.range) ? `/collections/${newHandles.get(r.range)}` : '/collections';
      const redirectNote = r.pubs.length ? ` and send its old address to ${target}` : ' (it was not published)';
      try {
        if (dryRun) { out('Remove', c.title, 'dry_run', `Would delete it${redirectNote}`); continue; }
        if (failed) { out('Remove', c.title, 'skipped', 'Not deleted because a new collection could not be created — fix that and run again'); continue; }
        const snapshot = { title: d.title, handle: d.handle, descriptionHtml: d.descriptionHtml || '', sortOrder: d.sortOrder || null, templateSuffix: d.templateSuffix || null,
          image: d.image ? { src: d.image.url, altText: d.image.altText || d.title } : null, rules: c.rules, disjunctive: c.disjunctive, record: c.record, sortNumber: c.sortOrder, brand: c.brand, publicationIds: r.pubs };
        const entry = { type: 'removed', collectionId: c.id, title: c.title, snapshot };
        run.entries.push(entry); saveRunRecord(run);   // saved BEFORE deleting, so it can always be put back
        const del = await gql(client, M_COLLECTION_DELETE, { input: { id: c.id } });
        errs(del.collectionDelete, 'Deleting');
        for (const [k, id] of Object.entries(s.createdCollections)) if (id === c.id) delete s.createdCollections[k];
        let note = 'Deleted';
        if (r.pubs.length) {
          try {
            const rd = await gql(client, M_REDIRECT, { urlRedirect: { path: `/collections/${c.handle}`, target } });
            errs(rd.urlRedirectCreate, 'Redirect');
            entry.redirectId = rd.urlRedirectCreate.urlRedirect.id; saveRunRecord(run);
            note += ` — old address now goes to ${target}`;
          } catch (err) { logRunError('brand import: match redirect', { brand: vendor, handle: c.handle }, err); note += ` — the redirect could not be made (${err.message}); add it in Shopify: /collections/${c.handle} → ${target}`; }
        }
        out('Remove', c.title, 'ok', note);
      } catch (err) { logRunError('brand import: match collections', { brand: vendor, handle: c.title }, err); out('Remove', c.title, 'error', err.message); }
    }
    if (!dryRun) saveRunRecord(run);
    send({ type: 'done', dryRun, runId: !dryRun ? run.id : null, stopped: stopped(),
      counts: { keep: m.keep.length, create: m.create.length, fixRule: m.rerule.length, remove: removals.length, errors: run.log.filter(l => l.status === 'error').length } });
  } catch (e) {
    logRunError('brand import: match collections', { brand: s?.brand?.vendor }, e);
    send({ type: 'error', message: e.message });
  }
  stopRequests.delete(runId);
  sse.end();
});

// ── Create products ──────────────────────────────────────────────────────────
function photoDraft(s, p, fix = s.plan.fixes.get(p.handle)) {
  const vals = B.fixedValues(p, fix);
  const order = B.orderVariants(p).map(v => p.variants.indexOf(v));
  return {
    handle: p.handle, title: s.titles[p.handle] || p.title,
    options: p.optionNames.map((name, i) => ({ name, values: [...new Set(order.map(k => vals[k][i]))] })),
    variants: order.map(k => ({ sku: p.variants[k].sku, title: vals[k].join(' / '), selectedOptions: p.optionNames.map((name, i) => ({ name, value: vals[k][i] })) })),
  };
}
async function missingFromFeed(p) {
  const ids = [...new Set(p.variants.map(v => B.parseSku(v.sku)?.cfsId).filter(Boolean))];
  let feed;
  try { feed = await imageSync._getFeed(); }
  catch (_) { return ids; }   // CFS photo feed down → every product uses the export file's photos
  return ids.filter(id => !feed.byId.has(id));
}
function manualCollectionIds(s, p) {
  const ids = [], notYet = [];
  for (const c of s.plan.collections) {
    if (!c.ticked || c.smart || !c.products.includes(p.handle)) continue;
    const target = c.status === 'exists' ? c.existing : c.status === 'near' && c.useExisting ? c.near : null;
    const id = s.createdCollections[c.key] || (target && !target.smart ? target.id : null);
    if (id) ids.push(id); else notYet.push(c.title);
  }
  return { ids, notYet };
}

const renamed = (s, input) => renameInput(input, { vendor: input.vendor }, s.nameBook || { rules: [], products: {} }, getWriter());

router.post('/create', async (req, res) => {
  const dryRun = req.body?.dryRun !== false && req.body?.dryRun !== 'false';
  const skipWhiteBg = req.body?.skipWhiteBg === true, skipNonSquare = req.body?.skipNonSquare === true;
  const sse = openSse(res);
  const { send } = sse;
  let s, run;
  const at = { brand: '-', handle: '-' };
  const stopId = newId('stop');
  send({ type: 'run', runId: stopId });
  try {
    s = getSession(req.body?.sessionId);
    at.brand = s.brand.vendor;
    if (!s.plan) throw new Error('Run the planner first');
    const handles = (req.body?.handles || []).filter(h => s.plan.rows.some(r => r.handle === h));
    if (!handles.length) throw new Error('No products selected');
    const client = graphqlClient();
    if (!dryRun) {
      if (!s.brand.saved) throw new Error('Confirm the brand first (step 1) so it is saved for the stock update');
      if (!s.plan.stock) throw new Error(`The CFS stock feed isn't working (${s.plan.stockProblem || 'unknown problem'}) — products are not created without stock. Try again later.`);
    }
    const { location, currency } = await locationAndCurrency(client);
    const noChannels = await missingChannelScopes(client);
    if (noChannels.length) {
      if (!dryRun) throw new Error(`${channelScopeMessage(noChannels)} Nothing was created.`);
      send({ type: 'status', message: `⚠ A live run would stop here: ${channelScopeMessage(noChannels)}` });
    }
    let pubs = { product: [] };
    if (!dryRun) {
      if (await ensureCompareAtDef(client)) send({ type: 'status', message: 'Created the variant metafield "CFS compare-at price" (custom.cfs_compare_at_price)' });
      pubs = await refPublications(client);
      send({ type: 'status', message: `Products will be on the same ${pubs.product.length} sales channels as Urban Deco products (still Draft, so not visible)` });
    }
    run = startRunRecord('products', s, { source: s.source, fileName: s.fileName, skipWhiteBg, skipNonSquare });
    const counts = { created: 0, wouldCreate: 0, skipped: 0, failed: 0, photoProblems: 0 };
    let done = 0;
    // Up to 5 products are made at the same time (photos are the slow part). Shopify's own rate limit is still respected (THROTTLED retry).
    const queue = [...new Set(handles)];
    const total = queue.length;
    const claimed = new Set();   // SKUs of products started in this run, so two products can never race on the same SKU
    const PARALLEL = Math.min(5, Math.max(1, parseInt(req.body?.parallel, 10) || 5));
    const processOne = async h => {
      const at = { brand: s.brand.vendor, handle: h };   // error log for this product
      const { p, fix: shapedFix } = shapeFor(s, s.products.find(x => x.handle === h));
      const row = s.plan.rows.find(r => r.handle === h);
      const line = { handle: h, title: s.titles[h] || p.title };
      try {
        if (row.status === 'clearance') throw Object.assign(new Error('Clearance product — skipped, not imported'), { skip: true });
        if (row.errors.length) throw Object.assign(new Error(row.errors.join(' | ')), { skip: true });
        const fix = shapedFix;
        const category = B.categoryFor(p.type, B.categoryOrder(p));
        const mf = B.productMetafields(p, s.plan.defs);
        const stock = s.plan.stock ? B.stockFor(p, s.plan.stock.stock) : null;
        const cols = manualCollectionIds(s, p);
        const missing = await missingFromFeed(p);
        const extra = B.exportPhotoRecords(p, fix, missing);
        if (dryRun) {
          const photo = await imageSync.helpers.importPhotoPlan({ draft: photoDraft(s, p, fix), extraRecords: extra, skipWhiteBg, skipNonSquare });
          const pl = photo.plan;
          const photos = (pl.proposed || []).filter(o => o.src);
          line.photos = photos.map(o => ({ src: o.src, alt: o.alt, group: o.group, role: o.role }));
          line.excluded = (pl.groups || []).flatMap(g => g.excluded.map(x => ({ url: x.url, reason: x.reason })));
          line.photoSource = photo.fromExport.length ? `photos from export file for CFS product(s) ${photo.fromExport.join(', ')}` : photo.feedSource;
          if (!pl.ok || !photos.length) throw Object.assign(new Error(`No usable photos: ${(pl.errors || []).join(' | ') || 'none found'} — product would be skipped`), { skip: true });
          const input = await renamed(s, B.productSetInput(p, { fix, category, metafields: mf.metafields, stock, locationId: location.id, currency, collections: cols.ids, storeTags: s.plan.storeTags,
            title: s.titles[h], vendor: B.productVendor(s.brand), barcodesField: apiVersion() >= '2026-10' ? 'barcodes' : 'barcode' }));
          line.title = input.title;
          line.preview = { status: input.status, productType: input.productType, category: category?.name, tags: input.tags, options: input.productOptions,
            variants: input.variants.map(v => ({ sku: v.sku, options: v.optionValues.map(o => o.name).join(' / '), price: v.price, barcode: v.barcode || v.barcodes?.[0]?.value || '',
              quantity: v.inventoryQuantities?.[0]?.quantity ?? null, metafields: v.metafields.map(m => `${m.key}=${m.value}`).join('; ') })),
            metafields: input.metafields.length, collections: cols.ids.length, collectionsNotCreatedYet: cols.notYet };
          line.status = 'dry_run'; line.message = `Would create as Draft with ${photos.length} photo(s)`;
          if (cols.notYet.length) line.message += ` — not yet in ${cols.notYet.join(', ')} (create the collections first)`;
          counts.wouldCreate++;
        } else {
          // 1. re-check duplicates right before creating
          const mine = B.ownSkus(p), taken = mine.filter(x => claimed.has(x));
          if (taken.length) throw Object.assign(new Error(`Same SKU (${taken.join(', ')}) as another product in this batch — not created`), { skip: true });
          mine.forEach(x => claimed.add(x));
          const ex = await existing(client, { handles: [h], skus: B.ownSkus(p) });
          if (ex.handles.has(h)) throw Object.assign(new Error('Already in the store (same handle) — not created'), { skip: true, holders: [h] });
          const hit = B.ownSkus(p).filter(x => ex.skus.has(x));
          if (hit.length) throw Object.assign(new Error(`Already in the store (SKU ${hit.join(', ')} on ${ex.skus.get(hit[0]).handle}) — not created`), { skip: true, holders: [...new Set(hit.map(x => ex.skus.get(x).handle))] });
          if (!extra.size && missing.length && missing.length === new Set(p.variants.map(v => B.parseSku(v.sku)?.cfsId)).size) {
            throw Object.assign(new Error('No photos in the CFS feed, the backup gallery file or the export file — not created'), { skip: true });
          }
          // 2. productSet (DRAFT, no photos)
          const record = { runId: run.id, at: new Date().toISOString(), source: s.source, brandId: s.brand.id, checked: false };
          const input = await renamed(s, B.productSetInput(p, { fix, category, metafields: mf.metafields, stock, locationId: location.id, currency, collections: cols.ids, storeTags: s.plan.storeTags,
            title: s.titles[h], vendor: B.productVendor(s.brand), record, barcodesField: apiVersion() >= '2026-10' ? 'barcodes' : 'barcode' }));
          line.title = input.title;
          if (input.handle !== h && (await existing(client, { handles: [input.handle], skus: [] })).handles.has(input.handle)) {
            throw Object.assign(new Error(`The new URL /${input.handle} is already used in the store — not created`), { skip: true, holders: [input.handle] });
          }
          const d = await gql(client, M_PRODUCT_SET, { input });
          errs(d.productSet, 'Creating the product');
          const product = d.productSet.product;
          s.created[h] = product.id;
          run.entries.push({ type: 'product', productId: product.id, handle: product.handle, title: input.title });
          saveRunRecord(run);   // undo record after every product
          line.productId = product.id; line.adminUrl = adminUrl('products', product.id);
          // 3. sales channels (status stays DRAFT)
          if (pubs.product.length) {
            const pr = await gql(client, M_PUBLISH, { id: product.id, input: pubs.product.map(publicationId => ({ publicationId })) });
            errs(pr.publishablePublish, 'Sales channels');
          }
          // 4. photos — Image Sync's apply for this product
          let photoMsg = '';
          try {
            const r = await imageSync.helpers.importPhotoApply({ client, productId: product.id, extraRecords: extra, skipWhiteBg, skipNonSquare, jobId: `job-${run.id.slice(4)}` });
            if (r.state !== 'done') { counts.photoProblems++; line.photoProblem = r.reason || r.state; photoMsg = ` — photos: ${r.reason || r.state} (use "Retry photos")`; }
            else photoMsg = ` with ${r.counts?.upload ?? '?'} photo(s)${r.fromExport.length ? ' (some from the export file)' : ''}`;
          } catch (e) {
            counts.photoProblems++; line.photoProblem = e.message; photoMsg = ` — photos failed: ${e.message} (use "Retry photos")`;
            logRunError('brand import: photos', at, e);
          }
          line.status = line.photoProblem ? 'created_photo_problem' : 'created';
          line.message = `Created as Draft${photoMsg}${cols.notYet.length ? ` — not yet in ${cols.notYet.join(', ')}` : ''}`;
          counts.created++;
          s.plan.rows = s.plan.rows.map(r => (r.handle === h ? { ...r, status: 'created', include: false, productId: product.id } : r));
        }
      } catch (e) {
        if (e.skip) { counts.skipped++; line.status = 'skipped'; line.message = e.message; if (e.holders) line.holders = e.holders; }
        else { counts.failed++; line.status = 'error'; line.message = e.message; logRunError('brand import: create', at, e); }
      }
      run.log.push({ handle: line.handle, title: line.title, status: line.status, message: line.message, productId: line.productId || '', photoSource: line.photoSource || '' });
      if (!dryRun) saveRunRecord(run);
      done++;
      send({ type: 'product', done, total, counts, ...line });
    };
    try { await imageSync._getFeed(); } catch (_) { /* photo feed down → the export file's photos are used */ }   // load it once, not 5 times at the same moment
    let stopNoted = false;
    const worker = async () => {
      for (;;) {
        if (stopRequests.has(stopId)) {
          if (!stopNoted) { stopNoted = true; run.stopped = true; send({ type: 'status', message: 'Stopped — the products that were being made were finished first' }); }
          return;
        }
        const h = queue.shift();
        if (h === undefined) return;
        try { await processOne(h); }
        catch (e) {
          counts.failed++; done++;
          logRunError('brand import: create', { brand: s.brand.vendor, handle: h }, e);
          send({ type: 'product', done, total, counts, handle: h, title: s.titles[h] || h, status: 'error', message: e.message });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL, total) }, worker));
    if (!dryRun && (run.entries.length || run.log.length)) saveRunRecord(run);
    send({ type: 'done', dryRun, counts, runId: !dryRun ? run.id : null, stopped: !!run.stopped });
  } catch (e) {
    logRunError('brand import: create', at, e);
    if (run && !dryRun && run.entries.length) saveRunRecord(run);
    send({ type: 'error', message: e.message, runId: run && !dryRun && run.entries.length ? run.id : null });
  }
  stopRequests.delete(stopId);
  sse.end();
});

router.post('/retry-photos', async (req, res) => {
  const sse = openSse(res);
  const { send } = sse;
  try {
    const client = graphqlClient();
    const ids = (req.body?.productIds || []).filter(id => /^gid:\/\/shopify\/Product\/\d+$/.test(id));
    if (!ids.length) throw new Error('No products selected');
    const s = req.body?.sessionId ? sessions.get(req.body.sessionId) : null;
    let i = 0;
    for (const id of ids) {
      i++;
      const pr = await gql(client, Q_PRODUCT_RECORD, { id });
      if (!pr.product?.importRecord) { send({ type: 'product', done: i, total: ids.length, productId: id, status: 'skipped', message: 'Not a product created by Import new brand' }); continue; }
      let extra = new Map();
      const p = s?.products.find(x => x.handle === pr.product.handle);
      if (p && s.plan) { const sh = shapeFor(s, p); extra = B.exportPhotoRecords(sh.p, sh.fix, await missingFromFeed(p)); }
      try {
        const r = await imageSync.helpers.importPhotoApply({ client, productId: id, extraRecords: extra,
          skipWhiteBg: req.body?.skipWhiteBg === true, skipNonSquare: req.body?.skipNonSquare === true });
        send({ type: 'product', done: i, total: ids.length, productId: id, handle: pr.product.handle, status: r.state, message: r.reason || `Photos: ${r.state}` });
      } catch (e) {
        logRunError('brand import: retry photos', { handle: pr.product.handle }, e);
        send({ type: 'product', done: i, total: ids.length, productId: id, handle: pr.product.handle, status: 'error', message: e.message });
      }
    }
    send({ type: 'done' });
  } catch (e) { send({ type: 'error', message: e.message }); }
  sse.end();
});

// ── Review & go live ─────────────────────────────────────────────────────────
const parseRecord = n => { try { return n?.value ? JSON.parse(n.value) : null; } catch (_) { return null; } };
// b = the saved brand. Urban Deco's own brand (code UD) makes products with vendor "Urban Deco" (earlier ones may still say the
// brand name), so for it recently created "Urban Deco" products are read too and only those made for THIS brand are kept (the import marker has the brand id).
async function importedProducts(client, b, { status } = {}) {
  const own = B.normBrand(b.code) === 'ud';
  const since = new Date(b.addedAt ? Date.parse(b.addedAt) - 864e5 : Date.now() - 60 * 864e5).toISOString().slice(0, 10);
  const queries = [`vendor:${quote(b.vendor)}`, ...(own ? [`vendor:${quote(B.COLLECTION_BRAND)} created_at:>=${since}`] : [])]
    .map(q => q + (status ? ` status:${status}` : ''));
  const out = [], seen = new Set();
  for (const q of queries) {
    let after = null;
    do {
      const d = await gql(client, Q_VENDOR_PRODUCTS, { q, after });
      for (const n of d.products.nodes) {
        const rec = parseRecord(n.importRecord);
        if (!rec || seen.has(n.id)) continue;
        if (!(n.vendor === b.vendor || (own && n.vendor === B.COLLECTION_BRAND && Number(rec.brandId) === Number(b.id)))) continue;
        seen.add(n.id);
        out.push({ id: n.id, handle: n.handle, title: n.title, status: n.status, createdAt: n.createdAt, photos: n.mediaCount?.count ?? null,
          variants: n.variantsCount?.count ?? null, stock: n.totalInventory, runId: rec.runId, checked: !!rec.checked, adminUrl: adminUrl('products', n.id), record: rec, mfId: n.importRecord.id });
      }
      after = d.products.pageInfo.hasNextPage ? d.products.pageInfo.endCursor : null;
    } while (after);
  }
  return out;
}
router.get('/review', async (req, res) => {
  try {
    const b = brands.getBrand(req.query.brandId);
    if (!b) throw new Error('Unknown brand');
    res.json({ products: await importedProducts(graphqlClient(), b) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// Counts for step 4: this brand's imported products in Shopify by status (Draft = still to be set Active)
router.get('/review/summary', async (req, res) => {
  try {
    const b = brands.getBrand(req.query.brandId);
    if (!b) throw new Error('Unknown brand');
    const list = await importedProducts(graphqlClient(), b);
    res.json({ total: list.length, draft: list.filter(p => p.status === 'DRAFT').length, active: list.filter(p => p.status === 'ACTIVE').length,
      noPhotos: list.filter(p => p.status === 'DRAFT' && p.photos === 0).length });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.post('/review/checked', async (req, res) => {
  try {
    const client = graphqlClient();
    const pr = await gql(client, Q_PRODUCT_RECORD, { id: req.body?.productId });
    const rec = parseRecord(pr.product?.importRecord);
    if (!rec) throw new Error('Not a product created by Import new brand');
    rec.checked = !!req.body.checked; rec.checkedAt = new Date().toISOString();
    const d = await gql(client, M_MF_SET, { m: [{ ownerId: pr.product.id, ...B.IMPORT_MF, type: 'json', value: JSON.stringify(rec) }] });
    errs(d.metafieldsSet, 'Saving the tick');
    res.json({ ok: true, checked: rec.checked });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.post('/activate', async (req, res) => {
  const dryRun = req.body?.dryRun !== false && req.body?.dryRun !== 'false';
  const sse = openSse(res);
  const { send } = sse;
  const stopId = newId('stop');
  send({ type: 'run', runId: stopId });
  try {
    const client = graphqlClient();
    const ids = req.body?.productIds || [];
    if (!ids.length) throw new Error('No products selected');
    const run = startRunRecord('activate', null);
    let i = 0;
    const counts = { activated: 0, would: 0, skipped: 0, failed: 0, notChecked: 0 };
    for (const id of ids) {
      if (stopRequests.has(stopId)) break;
      i++;
      const line = { productId: id };
      try {
        const pr = await gql(client, Q_PRODUCT_RECORD, { id });
        const p = pr.product, rec = parseRecord(p?.importRecord);
        if (!p) throw Object.assign(new Error('Product no longer exists'), { skip: true });
        line.handle = p.handle; line.title = p.title; run.vendor = run.vendor || p.vendor;
        if (!rec) throw Object.assign(new Error('Not created by Import new brand — left alone'), { skip: true });
        if (p.status !== 'DRAFT') throw Object.assign(new Error(`Already ${p.status.toLowerCase()}`), { skip: true });
        // a product still being made has no photos yet — never put it live like that
        if (p.mediaCount?.count === 0) throw Object.assign(new Error('No photos yet — left as Draft (it may still be being made; if it stays at 0 photos use "Retry photos")'), { skip: true });
        if (!rec.checked) { counts.notChecked++; line.warning = 'not ticked as checked'; }
        // Urban Deco's own brand (Humz): products made earlier under the vendor "Humz" get "Urban Deco" now
        const ownBrand = brands.getBrand(rec.brandId);
        const fixVendor = !!ownBrand && B.normBrand(ownBrand.code) === 'ud' && p.vendor !== B.COLLECTION_BRAND;
        if (dryRun) { counts.would++; line.status = 'dry_run'; line.message = `Would set to Active${fixVendor ? ` and change the vendor ${p.vendor} → ${B.COLLECTION_BRAND}` : ''}${line.warning ? ' (not ticked as checked yet)' : ''}`; }
        else {
          const d = await gql(client, M_PRODUCT_STATUS, { product: { id, status: 'ACTIVE', ...(fixVendor ? { vendor: B.COLLECTION_BRAND } : {}) } });
          errs(d.productUpdate, 'Setting Active');
          run.entries.push({ type: 'status', productId: id, handle: p.handle, before: 'DRAFT', after: 'ACTIVE', ...(fixVendor ? { vendorBefore: p.vendor } : {}) });
          saveRunRecord(run);
          counts.activated++; line.status = 'ok'; line.message = 'Set to Active' + (fixVendor ? ` (vendor ${p.vendor} → ${B.COLLECTION_BRAND})` : '');
        }
      } catch (e) {
        if (e.skip) { counts.skipped++; line.status = 'skipped'; } else { counts.failed++; line.status = 'error'; logRunError('brand import: activate', { handle: line.handle }, e); }
        line.message = e.message;
      }
      run.log.push(line);
      send({ type: 'product', done: i, total: ids.length, counts, ...line });
    }
    if (!dryRun && run.entries.length) saveRunRecord(run);
    send({ type: 'done', dryRun, counts, runId: !dryRun && run.entries.length ? run.id : null });
  } catch (e) { send({ type: 'error', message: e.message }); }
  stopRequests.delete(stopId);
  sse.end();
});

router.get('/created-collections', async (req, res) => {
  try {
    const b = brands.getBrand(req.query.brandId);
    const all = await storeCollections(graphqlClient());
    const mine = all.filter(c => c.record && (!b || c.record.vendor === b.vendor));
    // published? (one extra call per collection would be slow — the publish step reports it)
    res.json({ collections: mine.map(c => ({ id: c.id, title: c.title, handle: c.handle, smart: c.smart, kind: c.record.kind, runId: c.record.runId, channels: c.channels, adminUrl: adminUrl('collections', c.id) })) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.post('/publish-collections', async (req, res) => {
  const dryRun = req.body?.dryRun !== false && req.body?.dryRun !== 'false';
  const sse = openSse(res);
  const { send } = sse;
  try {
    const client = graphqlClient();
    const ids = new Set(req.body?.collectionIds || []);
    if (!ids.size) throw new Error('No collections selected');
    const noChannels = await missingChannelScopes(client);
    if (noChannels.length) throw new Error(`${channelScopeMessage(noChannels)} Nothing was published.`);
    const pubs = await refPublications(client);
    const all = (await storeCollections(client)).filter(c => ids.has(c.id));
    const run = startRunRecord('publish', null);
    let i = 0;
    for (const c of all) {
      i++;
      const line = { collectionId: c.id, title: c.title };
      if (!c.record) { line.status = 'skipped'; line.message = 'Not created by Import new brand — left alone'; }
      else {
        const list = c.record.kind === 'range' ? pubs.range : c.record.kind === 'brand-category' ? pubs.brandCategory : pubs.category;
        if (dryRun) { line.status = 'dry_run'; line.message = `Would publish to ${list.length} sales channel(s) (same as similar collections)`; }
        else {
          try {
            const d = await gql(client, M_PUBLISH, { id: c.id, input: list.map(publicationId => ({ publicationId })) });
            errs(d.publishablePublish, 'Publishing');
            run.entries.push({ type: 'publish', collectionId: c.id, title: c.title, publicationIds: list });
            saveRunRecord(run);
            line.status = 'ok'; line.message = `Published to ${list.length} sales channel(s)`;
          } catch (e) { line.status = 'error'; line.message = e.message; logRunError('brand import: publish collections', { handle: c.title }, e); }
        }
      }
      run.log.push(line);
      send({ type: 'collection', done: i, total: all.length, ...line });
    }
    send({ type: 'done', dryRun, runId: !dryRun && run.entries.length ? run.id : null });
  } catch (e) { send({ type: 'error', message: e.message }); }
  sse.end();
});

// ── Runs: list / download / CSV / upload ─────────────────────────────────────
router.get('/runs', (req, res) => {
  const runs = fs.readdirSync(RUN_DIR).filter(f => f.endsWith('.json')).map(f => loadRunRecord(f.replace(/\.json$/, ''))).filter(Boolean)
    .map(r => ({ id: r.id, kind: r.kind, vendor: r.vendor, createdAt: r.createdAt, entries: r.entries.length, undone: r.entries.filter(e => e.undoneAt).length, stopped: !!r.stopped }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  res.json({ runs });
});
router.get('/runs/:id/download', (req, res) => {
  const r = loadRunRecord(req.params.id);
  if (!r) return res.status(404).send('Run not found');
  res.setHeader('Content-Disposition', `attachment; filename="brand-import-${r.id}.json"`);
  res.json(r);
});
router.get('/runs/:id/csv', (req, res) => {
  const r = loadRunRecord(req.params.id);
  if (!r) return res.status(404).send('Run not found');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="brand-import-${r.kind}-${r.id}.csv"`);
  const cols = [...new Set(r.log.flatMap(x => Object.keys(x)))];
  res.send('﻿' + B.toCsv(r.log, cols));
});
// ── Collection order: keep each brand's collections together on the website's /collections page ──
// Urban Deco's own brand: where do the store's own "Urban Deco …" collections end? Read live from Shopify: walk the numbered
// collections upwards and look at the vendor of a few products in each; the first collection that only holds another brand's products ends the block.
async function detectOwnEnd(client, cols, b) {
  const nums = cols.filter(c => B.sortNum(c) != null && c.record?.vendor !== b.vendor).sort((a, z) => B.sortNum(a) - B.sortNum(z));
  const items = [];
  let r = { end: null, stopped: false };
  for (let i = 0; i < nums.length && i < 300 && !r.stopped; i += 20) {
    const batch = nums.slice(i, i + 20);
    const q = `query { ${batch.map((c, k) => `c${k}: collection(id: ${JSON.stringify(c.id)}) { products(first: 3) { nodes { vendor } } }`).join(' ')} }`;
    const d = await gql(client, q);
    batch.forEach((c, k) => items.push({ n: B.sortNum(c), vendors: (d[`c${k}`]?.products?.nodes || []).map(p => p.vendor) }));
    r = B.ownBlockEnd(items, [B.COLLECTION_BRAND, b.vendor]);
  }
  return r.stopped ? r.end : null;   // no other brand found → not sure, the normal guess is used
}
async function orderPlan(brandId, query = {}) {
  const b = brands.getBrand(brandId);
  if (!b) throw new Error('This brand is not saved yet — press Confirm brand in step 1 first.');
  const client = graphqlClient();
  const cols = await storeCollections(client);
  const vendors = brandVendors();
  const extraIds = String(query.extra || '').split(',').filter(Boolean);
  const skipIds = String(query.skip || '').split(',').filter(Boolean);
  const own = B.normBrand(b.code) === 'ud';
  let ownEnd = query.ownEnd || null, detected = false;
  if (own && !ownEnd) { ownEnd = await detectOwnEnd(client, cols, b); detected = !!ownEnd; }
  const plan = B.sortPlan(cols, b.vendor, vendors, { closeGaps: query.closeGaps === '1' || query.closeGaps === true, extraIds, skipIds,
    own, ownEnd });   // Urban Deco's own brand: placed after the store's own Urban Deco collections
  if (detected && plan.own) plan.notices.unshift(`Read live from Shopify: the collections up to #${ownEnd} hold Urban Deco's own products; the next one holds another brand's.`);
  const noSort = cols.filter(c => B.sortNum(c) == null);
  const made = noSort.filter(c => c.record?.vendor === b.vendor).map(c => ({ id: c.id, title: c.title, kind: B.collectionKind(c), skipped: skipIds.includes(c.id) }))
    .sort((a, z) => (a.kind === 'range' ? 0 : 1) - (z.kind === 'range' ? 0 : 1) || a.title.localeCompare(z.title));
  const brandCands = noSort.filter(c => B.collectionVendor(c, vendors) === b.vendor && c.record?.vendor !== b.vendor).map(c => ({ id: c.id, title: c.title }));
  const others = noSort.filter(c => !B.collectionVendor(c, vendors) && !c.record).map(c => ({ id: c.id, title: c.title })).sort((a, z) => a.title.localeCompare(z.title));
  return { b, client, plan, brandCands, others, made, extraIds };
}
router.get('/order/plan', async (req, res) => {
  try {
    const { b, plan, brandCands, others, made } = await orderPlan(req.query.brandId, req.query);
    res.json({ vendor: b.vendor, brandLabel: B.COLLECTION_BRAND, changes: plan.changes, notices: plan.notices, block: plan.block, candidates: { made, brand: brandCands, others } });
  } catch (e) { logRunError('brand import: order plan', {}, e); res.status(400).json({ error: e.message }); }
});
router.post('/order/apply', async (req, res) => {
  const dryRun = req.body?.dryRun !== false && req.body?.dryRun !== 'false';
  const sse = openSse(res);
  const { send } = sse;
  const stopId = newId('stop');
  send({ type: 'run', runId: stopId });
  try {
    const { b, client, plan } = await orderPlan(req.body?.brandId, { closeGaps: !!req.body?.closeGaps, extra: (req.body?.extraIds || []).join(','), skip: (req.body?.skipIds || []).join(','), ownEnd: req.body?.ownEnd });
    if (!plan.changes.length) { send({ type: 'done', dryRun, nothing: true, runId: null, log: [] }); sse.end(); return; }
    const run = startRunRecord('order', { brand: { id: b.id, vendor: b.vendor } });
    let n = 0;
    if (dryRun) {
      for (const c of plan.changes) {
        const line = { title: c.title, status: 'dry_run', result: `Would set ${sortNote(c)}${c.brandTo !== c.brandFrom ? `, brand "${c.brandTo}"` : ''}` };
        run.log.push(line); send({ type: 'item', done: ++n, total: plan.changes.length, ...line });
      }
    } else {
      for (let i = 0; i < plan.changes.length; i += 12) {
        if (stopRequests.has(stopId)) { send({ type: 'status', message: 'Stopped' }); run.stopped = true; break; }
        const part = plan.changes.slice(i, i + 12);
        try {
          await applySortChanges(client, run, part);
          for (const c of part) { const line = { title: c.title, status: 'ok', result: `Set ${sortNote(c)}${c.brandTo !== c.brandFrom ? `, brand "${c.brandTo}"` : ''}` }; run.log.push(line); send({ type: 'item', done: ++n, total: plan.changes.length, ...line }); }
        } catch (e) {
          logRunError('brand import: order apply', { brand: b.vendor }, e);
          for (const c of part) { const line = { title: c.title, status: 'error', result: e.message }; run.log.push(line); send({ type: 'item', done: ++n, total: plan.changes.length, ...line }); }
        }
      }
      saveRunRecord(run);
    }
    send({ type: 'done', dryRun, runId: dryRun ? null : run.id, log: run.log });
  } catch (e) { logRunError('brand import: order apply', {}, e); send({ type: 'error', message: e.message }); }
  stopRequests.delete(stopId);
  sse.end();
});

// Rebuild lost run records (Render wipes the disk) from the import marker every product / collection
// carries in Shopify: { runId, … }. Only "created" runs can be rebuilt — that is what Undo deletes.
router.post('/runs/rebuild', async (req, res) => {
  try {
    const b = brands.getBrand(req.body?.brandId);
    if (!b) throw new Error('Find the brand first');
    const client = graphqlClient();
    const found = new Map();   // runId → run
    const runFor = (runId, kind, at) => {
      if (!safeId(runId)) return null;
      if (!found.has(runId)) found.set(runId, { type: 'ud-brand-import-run', version: 1, id: runId, kind, createdAt: at || new Date().toISOString(),
        store: process.env.SHOPIFY_STORE, brandId: b.id, vendor: b.vendor, entries: [], log: [], rebuilt: true });
      const run = found.get(runId);
      if (at && at < run.createdAt) run.createdAt = at;
      return run;
    };
    for (const p of await importedProducts(client, b)) {
      const run = runFor(p.runId, 'products', p.record?.at);
      if (run) run.entries.push({ type: 'product', productId: p.id, handle: p.handle, title: p.title });
    }
    for (const c of await storeCollections(client)) {
      if (!c.record || c.record.vendor !== b.vendor) continue;
      const run = runFor(c.record.runId, 'collections', c.record.at);
      if (run) run.entries.push({ type: 'collection', collectionId: c.id, title: c.title, handle: c.handle, kind: c.record.kind, key: c.record.key });
    }
    let rebuilt = 0, added = 0;
    for (const run of found.values()) {
      const cur = loadRunRecord(run.id);
      if (!cur) { saveRunRecord(run); rebuilt++; added += run.entries.length; continue; }
      const have = new Set(cur.entries.map(e => e.productId || e.collectionId));
      const extra = run.entries.filter(e => !have.has(e.productId || e.collectionId));
      if (extra.length) { cur.entries.push(...extra); saveRunRecord(cur); added += extra.length; }
    }
    res.json({ ok: true, runs: found.size, rebuilt, added });
  } catch (e) { logRunError('brand import: rebuild runs', {}, e); res.status(400).json({ error: e.message }); }
});
router.post('/runs/upload', express.json({ limit: '20mb' }), (req, res) => {
  try {
    const r = req.body;
    if (!r || r.type !== 'ud-brand-import-run' || !safeId(r.id) || !Array.isArray(r.entries)) throw new Error('Not a brand import run file');
    if (r.store && process.env.SHOPIFY_STORE && r.store !== process.env.SHOPIFY_STORE) throw new Error(`This file is for another store (${r.store})`);
    const cur = loadRunRecord(r.id);
    if (cur) r.entries = r.entries.map((e, i) => ({ ...e, undoneAt: e.undoneAt || cur.entries[i]?.undoneAt }));
    saveRunRecord(r);
    res.json({ ok: true, id: r.id });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ── Undo ─────────────────────────────────────────────────────────────────────
// products     → delete the products this run created (only if they still carry this run's record)
// collections  → delete the collections this run created (same check)
// activate     → set those products back to Draft
// publish      → unpublish those collections from the channels this run added
router.post('/undo', async (req, res) => {
  const dryRun = req.body?.dryRun !== false && req.body?.dryRun !== 'false';
  const sse = openSse(res);
  const { send } = sse;
  try {
    const run = loadRunRecord(req.body?.runId);
    if (!run) throw new Error('Run not found — upload its file first');
    const client = graphqlClient();
    const todo = run.entries.map((e, i) => ({ e, i })).filter(x => !x.e.undoneAt);
    if (run.kind === 'match') todo.reverse();   // put back in the opposite order
    const cols = ['collections', 'match'].includes(run.kind) ? new Map((await storeCollections(client)).map(c => [c.id, c])) : null;
    let n = 0;
    for (const { e, i } of todo) {
      n++;
      const line = { title: e.title || e.handle || e.productId || e.collectionId };
      try {
        if (e.type === 'product') {
          const pr = await gql(client, Q_PRODUCT_RECORD, { id: e.productId });
          const rec = parseRecord(pr.product?.importRecord);
          if (!pr.product) { line.status = 'skipped'; line.message = 'Already deleted'; e.undoneAt = new Date().toISOString(); }
          else if (rec?.runId !== run.id) { line.status = 'skipped'; line.message = 'Not made by this run — left alone'; }
          else if (dryRun) { line.status = 'dry_run'; line.message = `Would delete "${pr.product.title}" (${pr.product.status.toLowerCase()}) and its photos`; }
          else { const d = await gql(client, M_PRODUCT_DELETE, { input: { id: e.productId } }); errs(d.productDelete, 'Deleting'); line.status = 'ok'; line.message = 'Deleted'; e.undoneAt = new Date().toISOString(); }
        } else if (e.type === 'collection') {
          const c = cols.get(e.collectionId);
          if (!c) { line.status = 'skipped'; line.message = 'Already deleted'; e.undoneAt = new Date().toISOString(); }
          else if (c.record?.runId !== run.id) { line.status = 'skipped'; line.message = 'Not made by this run — left alone'; }
          else if (dryRun) { line.status = 'dry_run'; line.message = `Would delete collection "${c.title}"`; }
          else { const d = await gql(client, M_COLLECTION_DELETE, { input: { id: e.collectionId } }); errs(d.collectionDelete, 'Deleting'); line.status = 'ok'; line.message = 'Deleted'; e.undoneAt = new Date().toISOString(); }
        } else if (e.type === 'status') {
          if (dryRun) { line.status = 'dry_run'; line.message = 'Would set back to Draft'; }
          else { const d = await gql(client, M_PRODUCT_STATUS, { product: { id: e.productId, status: e.before || 'DRAFT', ...(e.vendorBefore ? { vendor: e.vendorBefore } : {}) } }); errs(d.productUpdate, 'Setting Draft'); line.status = 'ok'; line.message = 'Set back to Draft'; e.undoneAt = new Date().toISOString(); }
        } else if (e.type === 'rerule') {
          const cur = (await storeCollections(client)).find(x => x.id === e.collectionId);
          if (!cur) { line.status = 'skipped'; line.message = 'Collection no longer exists'; e.undoneAt = new Date().toISOString(); }
          else if (!(cur.rules.length === 1 && cur.rules[0].condition === e.after)) { line.status = 'skipped'; line.message = 'Rule was changed after this run — left alone'; }
          else if (dryRun) { line.status = 'dry_run'; line.message = `Would put the rule back (${ruleText(e.before.rules)})`; }
          else { const d = await gql(client, M_COLLECTION_RULES, { input: { id: e.collectionId, ruleSet: e.before } }); errs(d.collectionUpdate, 'Restoring the rule'); line.status = 'ok'; line.message = 'Rule put back'; e.undoneAt = new Date().toISOString(); }
        } else if (e.type === 'removed') {
          const x = e.snapshot;
          const there = (await storeCollections(client)).find(c => c.handle === x.handle);
          if (there) { line.status = 'skipped'; line.message = 'A collection with this web address exists — left alone'; if (there.id === e.collectionId) e.undoneAt = new Date().toISOString(); }
          else if (dryRun) { line.status = 'dry_run'; line.message = 'Would create it again'; }
          else {
            if (e.redirectId) { try { const r = await gql(client, M_REDIRECT_DELETE, { id: e.redirectId }); errs(r.urlRedirectDelete, 'Removing the redirect'); } catch (err) { logRunError('brand import: undo redirect', { handle: x.handle }, err); } }
            const input = { title: x.title, handle: x.handle, descriptionHtml: x.descriptionHtml, ruleSet: { appliedDisjunctively: x.disjunctive, rules: x.rules },
              metafields: [{ ...B.IMPORT_MF, type: 'json', value: JSON.stringify(x.record) }] };
            if (x.sortOrder && x.sortOrder !== 'MOST_RELEVANT') input.sortOrder = x.sortOrder;   // MOST_RELEVANT is Shopify's own default
            if (x.templateSuffix) input.templateSuffix = x.templateSuffix;
            if (x.sortNumber != null) input.metafields.push({ ...B.SORT_MF, value: String(x.sortNumber) });
            if (x.brand) input.metafields.push({ ...B.BRAND_MF, value: x.brand });
            if (x.image && await imageReachable(x.image.src)) input.image = x.image;
            const d = await gql(client, M_COLLECTION_CREATE, { input }); errs(d.collectionCreate, 'Creating it again');
            e.undoneAt = new Date().toISOString();
            if (x.publicationIds.length) { const p = await gql(client, M_PUBLISH, { id: d.collectionCreate.collection.id, input: x.publicationIds.map(publicationId => ({ publicationId })) }); errs(p.publishablePublish, 'Publishing'); }
            line.status = 'ok'; line.message = `Created again${x.image && !input.image ? ' (the picture could not be restored)' : ''}`;
          }
        } else if (e.type === 'rename') {
          const cur = (await storeCollections(client)).find(x => x.id === e.collectionId);
          if (!cur) { line.status = 'skipped'; line.message = 'Collection no longer exists'; e.undoneAt = new Date().toISOString(); }
          else if (cur.title !== e.after) { line.status = 'skipped'; line.message = 'Name was changed after this run — left alone'; }
          else if (dryRun) { line.status = 'dry_run'; line.message = `Would rename back to "${e.before}"`; }
          else { const d = await gql(client, M_COLLECTION_RENAME, { input: { id: e.collectionId, title: e.before } }); errs(d.collectionUpdate, 'Renaming back'); line.status = 'ok'; line.message = `Renamed back to "${e.before}"`; e.undoneAt = new Date().toISOString(); }
        } else if (e.type === 'sort') {
          const cur = (await gql(client, Q_COLLECTION_SORT, { id: e.collectionId })).collection;
          if (!cur) { line.status = 'skipped'; line.message = 'Collection no longer exists'; e.undoneAt = new Date().toISOString(); }
          else if ((cur.sortMf?.value ?? null) !== e.afterSort) { line.status = 'skipped'; line.message = 'Sort order was changed after this run — left alone'; }
          else if (dryRun) { line.status = 'dry_run'; line.message = `Would put the sort order back to ${e.beforeSort ?? 'empty'}`; }
          else {
            const del = [], set = [];
            if (e.beforeSort == null) del.push({ ownerId: e.collectionId, namespace: B.SORT_MF.namespace, key: B.SORT_MF.key }); else set.push({ ownerId: e.collectionId, ...B.SORT_MF, value: String(e.beforeSort) });
            if ((e.beforeBrand ?? null) !== (e.afterBrand ?? null)) {
              if (e.beforeBrand == null) del.push({ ownerId: e.collectionId, namespace: B.BRAND_MF.namespace, key: B.BRAND_MF.key }); else set.push({ ownerId: e.collectionId, ...B.BRAND_MF, value: e.beforeBrand });
            }
            if (set.length) { const d = await gql(client, M_MF_SET, { m: set }); errs(d.metafieldsSet, 'Restoring the sort order'); }
            if (del.length) { const d = await gql(client, M_MF_DELETE, { m: del }); errs(d.metafieldsDelete, 'Clearing the sort order'); }
            line.status = 'ok'; line.message = `Sort order put back to ${e.beforeSort ?? 'empty'}`; e.undoneAt = new Date().toISOString();
          }
        } else if (e.type === 'publish') {
          if (dryRun) { line.status = 'dry_run'; line.message = `Would unpublish from ${e.publicationIds.length} sales channel(s)`; }
          else { const d = await gql(client, M_UNPUBLISH, { id: e.collectionId, input: e.publicationIds.map(publicationId => ({ publicationId })) }); errs(d.publishableUnpublish, 'Unpublishing'); line.status = 'ok'; line.message = 'Unpublished'; e.undoneAt = new Date().toISOString(); }
        }
      } catch (err) { line.status = 'error'; line.message = err.message; logRunError('brand import: undo', { handle: line.title }, err); }
      if (!dryRun) { run.entries[i] = e; saveRunRecord(run); }
      send({ type: 'item', done: n, total: todo.length, ...line });
    }
    // forget the deleted products / collections in any open session
    if (!dryRun) for (const s of sessions.values()) {
      for (const e of run.entries.filter(x => x.undoneAt)) {
        if (e.type === 'product') for (const [h, id] of Object.entries(s.created)) if (id === e.productId) delete s.created[h];
        if (e.type === 'collection') for (const [k, id] of Object.entries(s.createdCollections)) if (id === e.collectionId) delete s.createdCollections[k];
      }
    }
    send({ type: 'done', dryRun, nothing: !todo.length });
  } catch (e) { send({ type: 'error', message: e.message }); }
  sse.end();
});

module.exports = router;
module.exports._sessions = sessions;          // exposed for tests
module.exports._sleep = sleep;
