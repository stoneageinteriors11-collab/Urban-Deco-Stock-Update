/**
 * Image Sync (Step 7) — CFS gallery images → Urban Deco Shopify products, or one of the
 * other brands (brandId: products with that brand's vendor). The CFSUD last-photo rule is
 * no longer used (27 Oct); Urban Deco skips white-background + non-square photos only.
 *
 * Manual only. Not part of /scheduled-sync or the GitHub Actions job.
 *
 * Flow:  Dry run  →  Backup zip (download + verify)  →  Apply  →  (Restore)  →  Clean-up
 *
 * Endpoints (mounted at /api/images):
 *   GET  /status                       connection + access-scope check
 *   POST /dry-run            (SSE)     build read-only plan
 *   GET  /plan/:id                     plan JSON
 *   POST /plan/:id/choices             featured / detach / include choices → re-plan one product
 *   GET  /plan/:id/csv                 preview as CSV
 *   POST /backup             (SSE)     build backup zip for selected products
 *   GET  /backup/:id/download          download the zip
 *   POST /backup/:id/confirm           browser sends sha256 of what it downloaded
 *   POST /apply              (SSE)     apply plan (needs confirmed backup)
 *   POST /pause                        pause a running apply/restore after the current product
 *   GET  /jobs/:id                     job progress
 *   POST /restore/upload               upload a backup zip
 *   POST /restore            (SSE)     restore products from an uploaded zip
 *   POST /cleanup/scan       (SSE)     list detached photos older than 7 days
 *   POST /cleanup/delete               permanently delete selected detached photos
 *
 * Needs Shopify scopes: read_products, write_products, read_files, write_files
 */

const express  = require('express');
const axios    = require('axios');
const crypto   = require('crypto');
const fs       = require('fs');
const path     = require('path');
const multer   = require('multer');
const archiver = require('archiver');
const yauzl    = require('yauzl');
const sharp    = require('sharp');
const { parse: parseCsv } = require('csv-parse/sync');
require('dotenv').config();

const core = require('../utils/imageSyncCore');
const { getBrand } = require('../utils/brands');

const router = express.Router();

// ── Settings ─────────────────────────────────────────────────────────────────
const FEED_URL        = 'https://www.choicefurnituresuperstore.co.uk/cronItemGalleryUrls_Json.php';
const FEED_CSV_URL    = 'https://www.choicefurnituresuperstore.co.uk/cronItemGalleryUrls.php';   // same data as CSV (fallback)
const FEED_TTL_MS     = 30 * 60 * 1000;
const MF_NAMESPACE    = 'ud_image_sync';
const MF_KEY          = 'record';
const DETACH_KEEP_DAYS = 7;
const DOWNLOAD_CONCURRENCY = 6;
const MAX_BATCH       = 100;
const PAGE_SIZE       = 10;   // products per Shopify page (media + variants are heavy)

const ROOT        = path.join(__dirname, '../uploads/image-sync');
const DIRS = {
  plans:   path.join(ROOT, 'plans'),
  backups: path.join(ROOT, 'backups'),
  jobs:    path.join(ROOT, 'jobs'),
  restore: path.join(ROOT, 'restore'),
};
for (const d of Object.values(DIRS)) fs.mkdirSync(d, { recursive: true });

// ── Small helpers ────────────────────────────────────────────────────────────
const sleep  = ms => new Promise(r => setTimeout(r, ms));
const newId  = p => `${p}-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
const safeId = id => /^[a-z]+-\d{14}-[0-9a-f]{6}$/.test(String(id || ''));
const numId  = gid => String(gid || '').split('/').pop();

function writeJson(file, obj) { fs.writeFileSync(file, JSON.stringify(obj)); }
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; } }

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx], idx); }
  });
  await Promise.all(workers);
  return out;
}

// ── Keep Render awake during long jobs ───────────────────────────────────────
// Render's free plan sleeps after ~15 min without incoming requests. While any
// image-sync job runs we ping our own public /health URL every 4 minutes
// (same idea as the scheduled sync, which uses RENDER_EXTERNAL_URL).
// The job also keeps running on the server if the browser tab is closed.
let awakeJobs = 0;
let awakeTimer = null;
const AWAKE_EVERY_MS = 4 * 60 * 1000;
function selfPingUrl() {
  const base = process.env.RENDER_EXTERNAL_URL || process.env.APP_URL;
  return base ? `${base.replace(/\/$/, '')}/health` : null;
}
function startKeepAwake() {
  awakeJobs++;
  if (awakeTimer || !selfPingUrl()) return;
  awakeTimer = setInterval(() => {
    axios.get(selfPingUrl(), { timeout: 20000 }).catch(e => console.warn('  ⚠ keep-awake ping failed:', e.message));
  }, AWAKE_EVERY_MS);
  console.log('  ☕ Image sync: keep-awake on');
}
function stopKeepAwake() {
  awakeJobs = Math.max(0, awakeJobs - 1);
  if (awakeJobs === 0 && awakeTimer) { clearInterval(awakeTimer); awakeTimer = null; console.log('  ☕ Image sync: keep-awake off'); }
}

function openSse(res) {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (res.socket) res.socket.setNoDelay(true);
  res.flushHeaders();
  // SSE keepalive comment every 15s (same as the other steps) so the connection isn't dropped
  const keepalive = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 15000);
  startKeepAwake();
  let ended = false;
  return {
    // If the browser disconnects, writes are ignored and the job carries on.
    send: obj => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`); },
    end:  () => { if (ended) return; ended = true; clearInterval(keepalive); stopKeepAwake(); if (!res.writableEnded) res.end(); },
  };
}

// ── Shopify GraphQL ──────────────────────────────────────────────────────────
function graphqlClient() {
  const store   = process.env.SHOPIFY_STORE;
  const token   = process.env.SHOPIFY_ACCESS_TOKEN || process.env.SHOPIFY_API_TOKEN;
  const version = process.env.SHOPIFY_API_VERSION || '2026-07';
  if (!store || !token) throw new Error('Not connected to Shopify. Please click "Connect to Shopify" first.');
  return {
    url: `https://${store}/admin/api/${version}/graphql.json`,
    headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' },
  };
}

// Shared caller (utils/shopifyGql.js): THROTTLED waits for the cost bucket to refill;
// 429 / 5xx / network errors retried up to 4 times (2s, 4s, 6s, 8s) as before.
const { createGql, logRunError } = require('../utils/shopifyGql');
const gql = createGql({ timeout: 60000, retryNetwork: true, httpRetries: 4 });

function userErrorsOf(payload) {
  return [...(payload?.userErrors || []), ...(payload?.mediaUserErrors || [])];
}
function assertNoUserErrors(payload, what) {
  const errs = userErrorsOf(payload);
  if (errs.length) throw new Error(`${what}: ${errs.map(e => e.message).join('; ')}`);
}

const PRODUCT_FIELDS = `
  id handle title status vendor updatedAt
  featuredMedia { id }
  options { name position values }
  media(first: 250) { nodes {
    id alt mediaContentType status
    ... on MediaImage { image { url width height } originalSource { url fileSize } }
  } }
  variants(first: 250) { nodes {
    id sku title position selectedOptions { name value }
    media(first: 5) { nodes { id } }
  } }
  metafield(namespace: "${MF_NAMESPACE}", key: "${MF_KEY}") { id value }
`;

const Q_PRODUCTS = `query P($first:Int!,$after:String,$query:String){
  products(first:$first, after:$after, query:$query){ pageInfo{hasNextPage endCursor} nodes{ ${PRODUCT_FIELDS} } } }`;
const Q_PRODUCT = `query P($id:ID!){ product(id:$id){ ${PRODUCT_FIELDS} } }`;
// Light list for the product-type filter: one cursor per product, so a batch can stop on any product
const Q_PRODUCTS_LIGHT = `query L($first:Int!,$after:String,$query:String){
  products(first:$first, after:$after, query:$query){ pageInfo{hasNextPage endCursor} edges{ cursor node{ id title vendor productType } } } }`;
const Q_NODES_PRODUCTS = `query N($ids:[ID!]!){ nodes(ids:$ids){ ... on Product { ${PRODUCT_FIELDS} } } }`;
const Q_PRODUCT_BY_HANDLE = `query P($h:String!){ productByHandle(handle:$h){ ${PRODUCT_FIELDS} } }`;
const Q_VARIANT_PRODUCTS = `query V($q:String!){ productVariants(first:50, query:$q){ nodes{ product{ id } } } }`;
const Q_SCOPES = `query { currentAppInstallation { accessScopes { handle } } }`;
const Q_NODES_MEDIA = `query S($ids:[ID!]!){ nodes(ids:$ids){ ... on MediaImage{ id status fileStatus alt createdAt image{url} mediaErrors{ code message } } } }`;
const Q_JOB = `query J($id:ID!){ job(id:$id){ id done } }`;
const Q_RECORDS_PAGE = `query R($first:Int!,$after:String){ products(first:$first, after:$after){ pageInfo{hasNextPage endCursor}
  nodes{ id handle title metafield(namespace:"${MF_NAMESPACE}", key:"${MF_KEY}"){ id value } } } }`;

const M_FILE_CREATE = `mutation FC($files:[FileCreateInput!]!){ fileCreate(files:$files){
  files{ id fileStatus alt ... on MediaImage{ status image{url} } } userErrors{ field message code } } }`;
const M_FILE_UPDATE = `mutation F($files:[FileUpdateInput!]!){ fileUpdate(files:$files){
  files{ id alt fileStatus } userErrors{ field message code } } }`;
const M_FILE_DELETE = `mutation X($fileIds:[ID!]!){ fileDelete(fileIds:$fileIds){ deletedFileIds userErrors{ field message code } } }`;
const M_REORDER = `mutation R($id:ID!,$moves:[MoveInput!]!){ productReorderMedia(id:$id, moves:$moves){
  job{ id done } mediaUserErrors{ field message code } } }`;
const M_VARIANT_APPEND = `mutation A($productId:ID!,$variantMedia:[ProductVariantAppendMediaInput!]!){
  productVariantAppendMedia(productId:$productId, variantMedia:$variantMedia){ productVariants{ id } userErrors{ field message code } } }`;
const M_VARIANT_DETACH = `mutation D($productId:ID!,$variantMedia:[ProductVariantDetachMediaInput!]!){
  productVariantDetachMedia(productId:$productId, variantMedia:$variantMedia){ productVariants{ id } userErrors{ field message code } } }`;
const M_METAFIELDS_SET = `mutation M($metafields:[MetafieldsSetInput!]!){ metafieldsSet(metafields:$metafields){
  metafields{ id } userErrors{ field message code } } }`;
const M_STAGED = `mutation U($input:[StagedUploadInput!]!){ stagedUploadsCreate(input:$input){
  stagedTargets{ url resourceUrl parameters{ name value } } userErrors{ field message } } }`;

async function fetchProduct(client, id) {
  const d = await gql(client, Q_PRODUCT, { id });
  return d.product;
}

function parseRecord(product) {
  try { return product?.metafield?.value ? JSON.parse(product.metafield.value) : null; }
  catch (_) { return null; }
}

async function saveRecord(client, productId, record) {
  record.v = 1;
  record.updatedAt = new Date().toISOString();
  const d = await gql(client, M_METAFIELDS_SET, { metafields: [{
    ownerId: productId, namespace: MF_NAMESPACE, key: MF_KEY, type: 'json', value: JSON.stringify(record) }] });
  assertNoUserErrors(d.metafieldsSet, 'Saving image record');
}

// Snapshot = the parts of a product we promise to put back on restore.
function snapshotOf(product) {
  return {
    mediaIds: (product.media?.nodes || []).map(m => m.id),
    alts: Object.fromEntries((product.media?.nodes || []).map(m => [m.id, m.alt || ''])),
    featured: product.featuredMedia?.id || null,
    variantMedia: Object.fromEntries((product.variants?.nodes || []).map(v => [v.id, (v.media?.nodes || []).map(n => n.id)])),
  };
}
function sameSnapshot(a, b) {
  return JSON.stringify([a.mediaIds, a.featured, a.variantMedia]) === JSON.stringify([b.mediaIds, b.featured, b.variantMedia]);
}

// ── CFS feed (cached) ────────────────────────────────────────────────────────
let feedCache = null; // { at, generated, byId: Map }
// The JSON feed is the normal source. If it's broken (e.g. damaged file) or empty,
// the same data is read from the CSV export instead. If BOTH fail we stop —
// an empty / broken feed is never treated as "no images".
async function readJsonFeed() {
  const res = await axios.get(FEED_URL, { timeout: 240000, maxContentLength: 200 * 1024 * 1024, responseType: 'text', transformResponse: r => r });
  let data;
  try { data = JSON.parse(res.data); } catch (e) { throw new Error(`JSON feed is damaged (${e.message.slice(0, 60)})`); }
  const products = data?.products;
  if (!Array.isArray(products) || !products.length) throw new Error('JSON feed has no products');
  return { products, generated: data.generated || null };
}
// Rows of the gallery CSV (columns iProductId, vSKU, Main Image, Gallery Count, Gallery Image1…) → products
function galleryRowsToProducts(rows, what = 'CSV feed') {
  if (!rows.length || !('iProductId' in rows[0])) throw new Error(`${what} has no products / unexpected columns (needs iProductId, vSKU, Main Image, Gallery Image1…)`);
  const products = rows.filter(r => String(r.iProductId ?? '').trim()).map(r => {
    // gallery columns are "Gallery Image1", "Gallery Image2", … in order
    const gallery = Object.keys(r).filter(k => /^Gallery Image\d+$/i.test(k))
      .sort((a, b) => parseInt(a.replace(/\D/g, ''), 10) - parseInt(b.replace(/\D/g, ''), 10))
      .map(k => r[k]).filter(Boolean);
    return { iProductId: String(r.iProductId).trim(), vSKU: r.vSKU, mainImage: r['Main Image'], galleryCount: Number(r['Gallery Count']), galleryImages: gallery.map(String) };
  });
  if (!products.length) throw new Error(`${what} has no products`);
  if (!products.some(p => /^https?:\/\//i.test(String(p.mainImage || '')))) throw new Error(`${what}: no photo web addresses found in "Main Image"`);
  return products;
}
async function readCsvFeed() {
  const res = await axios.get(FEED_CSV_URL, { timeout: 240000, maxContentLength: 200 * 1024 * 1024, responseType: 'text', transformResponse: r => r });
  const rows = parseCsv(res.data, { columns: true, bom: true, skip_empty_lines: true, relax_column_count: true, trim: true });
  return { products: galleryRowsToProducts(rows), generated: null };
}

// ── Backup gallery file (uploaded by hand) ───────────────────────────────────
// Used only when BOTH CFS feed pages fail (like the stock update's backup Froogle upload).
// CSV (same columns as cronItemGalleryUrls.php), Excel (.xlsx, same columns) or the old JSON.
// Kept on the server's disk until removed — Render's free plan clears it on a restart.
const UPLOADED_FEED = path.join(ROOT, 'gallery-feed-upload.json');
function parseGalleryFile(buf, name) {
  const what = `"${name}"`;
  if (/\.json$/i.test(name)) {
    let data; try { data = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '')); } catch (e) { throw new Error(`${what} is not valid JSON`); }
    const products = (data?.products || []).filter(p => p && p.iProductId != null);
    if (!products.length) throw new Error(`${what} has no products`);
    return { products, generated: data.generated || null };
  }
  let rows;
  if (/\.xlsx?$/i.test(name)) {
    const XLSX = require('xlsx');
    const wb = XLSX.read(buf, { type: 'buffer' });
    rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '', raw: false });
  } else {
    rows = parseCsv(buf.toString('utf8'), { columns: true, bom: true, skip_empty_lines: true, relax_column_count: true, trim: true });
  }
  return { products: galleryRowsToProducts(rows, what), generated: (name.match(/(20\d{2})[-_]?(\d{2})[-_]?(\d{2})/) || []).slice(1).join('-') || null };
}
// "Use the uploaded file instead of the live feed" — a tick on the page; switches itself off after 24 hours
// so an old file is not used by accident (the scheduled catalog update reads this feed too).
const PREFER_MS = 24 * 60 * 60 * 1000;
const preferActive = j => !!(j && j.preferUploadedAt && Date.now() - new Date(j.preferUploadedAt).getTime() < PREFER_MS);
function uploadedFeedInfo() {
  const j = readJson(UPLOADED_FEED);
  return j ? { name: j.name, uploadedAt: j.uploadedAt, generated: j.generated, total: j.products.length,
    prefer: preferActive(j), preferUntil: preferActive(j) ? new Date(new Date(j.preferUploadedAt).getTime() + PREFER_MS).toISOString() : null } : null;
}
async function readUploadedFeed() {
  const j = readJson(UPLOADED_FEED);
  if (!j?.products?.length) throw new Error('no backup gallery file uploaded');
  return { products: j.products, generated: j.generated, name: j.name, uploadedAt: j.uploadedAt };
}
async function getFeed(force = false) {
  if (!force && feedCache && Date.now() - feedCache.at < FEED_TTL_MS) return feedCache;
  let got, source, jsonProblem = null;
  const up = readJson(UPLOADED_FEED);
  try {
    if (preferActive(up) && up.products?.length) {
      got = await readUploadedFeed();
      source = `uploaded file "${got.name}"${got.generated ? ` (dated ${got.generated})` : ''} — used instead of the live feed because you ticked it`;
    } else { got = await readJsonFeed(); source = 'JSON feed'; }
  }
  catch (e) {
    jsonProblem = e.message;
    console.warn(`  ⚠ CFS image JSON feed unusable (${jsonProblem}) — using the CSV export instead`);
    try { got = await readCsvFeed(); source = 'CSV export (JSON feed unavailable)'; }
    catch (e2) {
      // Last resort: the backup gallery file uploaded on the Image Sync page
      try {
        got = await readUploadedFeed();
        source = `uploaded backup file "${got.name}"${got.generated ? ` (dated ${got.generated})` : ''} — CFS feed pages unavailable`;
        jsonProblem = `${jsonProblem}; CSV: ${e2.message}`;
        console.warn(`  ⚠ CFS image feed pages unavailable — using the uploaded backup file ${got.name}`);
      } catch (_) {
        throw new Error(`CFS image feed unavailable — JSON: ${jsonProblem}; CSV: ${e2.message} — nothing was changed. To carry on: open ${FEED_CSV_URL} in a browser where you are logged in to the CFS admin (an account allowed to download it), save it, then upload a backup gallery CSV (that file) on the Image Sync page.`);
      }
    }
  }
  const byId = new Map(got.products.map(p => [String(p.iProductId), p]));
  feedCache = { at: Date.now(), generated: got.generated, total: got.products.length, byId, source, jsonProblem };
  return feedCache;
}

// ── Image download + fingerprint ─────────────────────────────────────────────
async function downloadImage(url, attempt = 1) {
  try {
    const res = await axios.get(url, { responseType: 'arraybuffer', timeout: 60000, maxContentLength: 50 * 1024 * 1024 });
    const buf = Buffer.from(res.data);
    if (!buf.length) throw new Error('empty file');
    const type = String(res.headers['content-type'] || '');
    if (type && !/^image\//i.test(type) && !/octet-stream/i.test(type)) throw new Error(`not an image (${type})`);
    return { buf, sha: sha256(buf), bytes: buf.length, type, ...(await visualFingerprint(buf)) };
  } catch (err) {
    const status = err.response?.status;
    if (attempt < 3 && status !== 404 && status !== 403) { await sleep(1000 * attempt); return downloadImage(url, attempt + 1); }
    throw new Error(status ? `HTTP ${status}` : err.message);
  }
}

// Visual fingerprint used to tell "same picture, re-saved" from "different picture".
//   thumb = 32x32 colour thumbnail (base64 of raw RGB) — survives re-saving, resizing and format changes
//   w/h   = size (for the shape: portrait vs landscape)
// Returns {} if the file can't be decoded — the comparison then falls back to file name only.
async function visualFingerprint(buf) {
  try {
    const meta = await sharp(buf, { failOn: 'none' }).metadata();
    const raw = await sharp(buf, { failOn: 'none' }).rotate().flatten({ background: '#ffffff' })
      .resize(32, 32, { fit: 'fill', kernel: 'cubic' }).removeAlpha().raw().toBuffer();
    const rotated = (meta.orientation || 1) >= 5;
    return { thumb: raw.toString('base64'), edgeWhite: await edgeWhiteness(buf),
      w: rotated ? meta.height : meta.width, h: rotated ? meta.width : meta.height };
  } catch (_) { return {}; }
}

// Share of the photo's border (2px ring of a 64x64 copy, averaged over the 4 sides) that is
// plain white: near-white (all channels >= 235) and not coloured (channel spread <= 18).
// Cut-outs on white measure ~0.95–1.0; room photos and close-ups ~0–0.15 (checked on real CFS photos).
async function edgeWhiteness(buf) {
  try {
    const N = 64;
    const px = await sharp(buf, { failOn: 'none' }).rotate().flatten({ background: '#ffffff' })
      .resize(N, N, { fit: 'fill' }).removeAlpha().raw().toBuffer();
    const white = (x, y) => { const i = (y * N + x) * 3; const mn = Math.min(px[i], px[i + 1], px[i + 2]), mx = Math.max(px[i], px[i + 1], px[i + 2]); return mn >= 235 && mx - mn <= 18; };
    const sides = [0, 0, 0, 0];
    for (let k = 0; k < N; k++) for (const t of [0, 1]) {
      sides[0] += white(k, t); sides[1] += white(k, N - 1 - t); sides[2] += white(t, k); sides[3] += white(N - 1 - t, k);
    }
    return +(sides.reduce((a, b) => a + b, 0) / (4 * 2 * N)).toFixed(3);
  } catch (_) { return null; }
}

// Shopify CDN can resize on the fly — a 600px copy is plenty for the visual check.
function shopifyThumb(url) { return url ? url + (url.includes('?') ? '&' : '?') + 'width=600' : url; }

async function hashUrls(urls, cache, onProgress, check) {
  const todo = [...new Set(urls)].filter(u => u && !cache.has(u));
  let done = 0;
  await mapLimit(todo, DOWNLOAD_CONCURRENCY, async u => {
    if (check) check();
    try { const r = await downloadImage(u); cache.set(u, { sha: r.sha, bytes: r.bytes, thumb: r.thumb, edgeWhite: r.edgeWhite, w: r.w, h: r.h }); }
    catch (e) { cache.set(u, { error: e.message }); }
    done++; if (onProgress && done % 10 === 0) onProgress(done, todo.length);
  });
}

async function fingerprintShopify(products, session, send, check) {
  const need = [];
  for (const p of products) for (const m of p.media?.nodes || []) {
    if (m.mediaContentType !== 'IMAGE' || session.shopHash[m.id]) continue;
    const url = m.image?.url || m.originalSource?.url; if (url) need.push([m.id, shopifyThumb(url)]);
  }
  if (!need.length) return;
  if (send) send({ type: 'status', message: `Checking ${need.length} current Shopify photos by picture…` });
  const tmp = new Map();
  await hashUrls(need.map(x => x[1]), tmp, send ? (d, t) => send({ type: 'progress', phase: 'shopify-images', done: d, total: t }) : null, check);
  for (const [mid, url] of need) {
    const h = tmp.get(url);
    if (h && !h.error) session.shopHash[mid] = { sha: h.sha, thumb: h.thumb, w: h.w, h: h.h };
  }
}

// ── Plans (dry runs) ─────────────────────────────────────────────────────────
const plans = new Map(); // id → plan session (RAM), also saved to disk
function loadPlan(id) {
  if (!safeId(id)) return null;
  if (plans.has(id)) return plans.get(id);
  const p = readJson(path.join(DIRS.plans, `${id}.json`));
  if (p) plans.set(id, p);
  return p;
}
function savePlan(p) { plans.set(p.id, p); writeJson(path.join(DIRS.plans, `${p.id}.json`), p); }

function planFor(session, productId, feed) {
  const raw = session.raw[productId];
  const cfsHash = new Map(Object.entries(session.cfsHash || {}));
  const shopHash = new Map(Object.entries(session.shopHash || {}));
  const plan = core.buildProductPlan({
    product: raw, feedById: feed.byId, cfsHash, shopHash,
    record: parseRecord(raw),
    // per-product choices; "Replace with CFS photos" falls back to the dry-run-wide setting
    choices: { replaceMode: !!session.replaceMode, skipWhiteBg: session.skipWhiteBg !== false,
      skipNonSquare: session.skipNonSquare !== false, ...(session.choices[productId] || {}) },
  });
  plan.include = session.include[productId] !== undefined ? session.include[productId] : (plan.ok && !plan.noChange);
  if (!plan.ok) plan.include = false;
  return plan;
}

async function resolveProducts(client, tokens, send) {
  const ids = new Set();
  const out = [];
  for (const t of tokens) {
    let found = [];
    try {
      if (/^gid:\/\/shopify\/Product\/\d+$/.test(t)) {
        const p = await fetchProduct(client, t); if (p) found = [p];
      } else if (/^(UD-)?\d+(-\d+)?$/i.test(t)) {
        const cfsId = t.replace(/^UD-/i, '').split('-')[0];
        const d = await gql(client, Q_VARIANT_PRODUCTS, { q: `sku:UD-${cfsId}*` });
        const pids = [...new Set((d.productVariants?.nodes || []).map(n => n.product.id))];
        for (const pid of pids) { const p = await fetchProduct(client, pid); if (p) found.push(p); }
      } else {
        const d = await gql(client, Q_PRODUCT_BY_HANDLE, { h: t });
        if (d.productByHandle) found = [d.productByHandle];
      }
    } catch (e) { send({ type: 'warn', message: `Could not look up "${t}": ${e.message}` }); }
    if (!found.length) send({ type: 'warn', message: `Nothing found for "${t}"` });
    for (const p of found) if (!ids.has(p.id)) { ids.add(p.id); out.push(p); }
  }
  return out;
}

// ── Stop / pause ─────────────────────────────────────────────────────────────
// Every long step sends { type: 'run', runId } first; the page's Stop button posts
// that id to /stop. Read-only steps (dry run, backup, clean-up scan) stop at once;
// apply/restore finish the product they are on, then stop (never half a product).
const stopRequests = new Set();
class StoppedError extends Error { constructor() { super('Stopped'); this.stopped = true; } }
function startRun(send, id = newId('run')) { send({ type: 'run', runId: id }); return id; }
const stopCheck = runId => () => { if (stopRequests.has(runId)) throw new StoppedError(); };
function endRun(runId) { setTimeout(() => stopRequests.delete(runId), 60000); }

// ── Jobs (apply / restore) ───────────────────────────────────────────────────
const pauseRequests = new Set();
let activeRun = null; // { kind, jobId } — only one write job at a time

function jobFile(id) { return path.join(DIRS.jobs, `${id}.json`); }
function saveJob(job) { job.updatedAt = new Date().toISOString(); writeJson(jobFile(job.id), job); }

// ════════════════════════════════════════════════════════════════════════════
// GET /thumb?u=<image url> — small preview images for the page.
// CFS blocks its photos from being shown on other websites, so the browser can't
// load them directly; the server fetches them and sends a 300px copy.
// Only CFS and Shopify image hosts are allowed (not an open proxy).
// ════════════════════════════════════════════════════════════════════════════
const THUMB_HOSTS = ['images.choicefurnituresuperstore.co.uk', 'www.choicefurnituresuperstore.co.uk', 'cdn.shopify.com'];
const thumbCache = new Map(); // url → Buffer (most recent 600)
router.get('/thumb', async (req, res) => {
  const u = String(req.query.u || '');
  let host;
  try { host = new URL(u).hostname; } catch (_) { return res.status(400).end(); }
  if (!THUMB_HOSTS.includes(host)) return res.status(403).end();
  try {
    let out = thumbCache.get(u);
    if (!out) {
      const r = await axios.get(u, { responseType: 'arraybuffer', timeout: 30000, maxContentLength: 50 * 1024 * 1024 });
      out = await sharp(Buffer.from(r.data), { failOn: 'none' }).rotate().resize(300, 300, { fit: 'inside' }).jpeg({ quality: 75 }).toBuffer();
      thumbCache.set(u, out);
      if (thumbCache.size > 600) thumbCache.delete(thumbCache.keys().next().value);
    }
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(out);
  } catch (e) {
    res.status(502).end();
  }
});

// ════════════════════════════════════════════════════════════════════════════
// GET /status
// ════════════════════════════════════════════════════════════════════════════
// ── Backup gallery file: upload / info / remove ───────────────────────────────
const feedUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 200 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(/\.(csv|xlsx|xls|json)$/i.test(file.originalname) ? null : new Error('Please upload the gallery file as .csv, .xlsx or .json'), true) });
router.post('/feed/upload', (req, res) => {
  feedUpload.single('file')(req, res, err => {
    try {
      if (err) throw err;
      if (!req.file) throw new Error('No file received');
      const got = parseGalleryFile(req.file.buffer, req.file.originalname);
      writeJson(UPLOADED_FEED, { name: req.file.originalname, uploadedAt: new Date().toISOString(), generated: got.generated, products: got.products });
      feedCache = null;   // next dry run reads the feed again (live pages first, then this file)
      console.log(`  ✓ Image Sync backup gallery file uploaded: ${req.file.originalname} (${got.products.length} products)`);
      res.json({ ok: true, uploadedFeed: uploadedFeedInfo() });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
});
router.post('/feed/prefer', (req, res) => {
  const j = readJson(UPLOADED_FEED);
  if (!j?.products?.length) return res.status(400).json({ error: 'Upload the gallery file first' });
  if (req.body?.on === true) j.preferUploadedAt = new Date().toISOString(); else delete j.preferUploadedAt;
  writeJson(UPLOADED_FEED, j);
  feedCache = null;   // next dry run reads the feed again
  res.json({ ok: true, uploadedFeed: uploadedFeedInfo() });
});
router.get('/feed/info', (req, res) => res.json({ uploadedFeed: uploadedFeedInfo(), feedSource: feedCache?.source || null }));
router.post('/feed/clear', (req, res) => {
  try { fs.unlinkSync(UPLOADED_FEED); } catch (_) {}
  feedCache = null;
  res.json({ ok: true, uploadedFeed: null });
});

router.get('/status', async (req, res) => {
  try {
    const client = graphqlClient();
    const d = await gql(client, Q_SCOPES);
    const scopes = (d.currentAppInstallation?.accessScopes || []).map(s => s.handle);
    const need = ['read_products', 'write_products', 'read_files', 'write_files'];
    const keepAwake = !!selfPingUrl();
  const missing = need.filter(s => !scopes.includes(s) && !(s.startsWith('read_') && scopes.includes(s.replace('read_', 'write_'))));
    res.json({ connected: true, scopes, missing, activeRun, keepAwake, feedCachedAt: feedCache?.at || null, uploadedFeed: uploadedFeedInfo() });
  } catch (e) {
    res.json({ connected: false, error: e.message });
  }
});

// ════════════════════════════════════════════════════════════════════════════
// POST /dry-run   body: { tokens?: string[], limit?, after?, includeDrafts? }
// ════════════════════════════════════════════════════════════════════════════
// ── Collections (for the filter tick list) ───────────────────────────────────────
// GET /collections → { collections:[{ id, title, count }] }  every collection of the store, by name
const Q_COLLECTIONS_LIST = `query C($after:String){ collections(first:250, after:$after){ pageInfo{hasNextPage endCursor} nodes{ id title productsCount{ count } } } }`;
const Q_COLLECTION_PRODUCTS = `query CP($id:ID!,$after:String){ collection(id:$id){ title products(first:250, after:$after){ pageInfo{hasNextPage endCursor} nodes{ id } } } }`;
router.get('/collections', async (req, res) => {
  try {
    const client = graphqlClient();
    const out = [];
    let after = null;
    do {
      const d = await gql(client, Q_COLLECTIONS_LIST, { after });
      for (const c of d.collections.nodes) out.push({ id: c.id, title: c.title, count: c.productsCount?.count ?? 0 });
      after = d.collections.pageInfo.hasNextPage ? d.collections.pageInfo.endCursor : null;
    } while (after);
    out.sort((a, b) => a.title.localeCompare(b.title));
    res.json({ collections: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/** product ids of the given collections (a product in any of them counts) + their names */
async function collectionProducts(client, ids, check) {
  const members = new Set(), names = [];
  for (const id of ids) {
    let after = null;
    do {
      check();
      const d = await gql(client, Q_COLLECTION_PRODUCTS, { id, after });
      if (!d.collection) throw new Error('A ticked collection no longer exists: refresh the page');
      if (!after) names.push(d.collection.title);
      d.collection.products.nodes.forEach(p => members.add(p.id));
      after = d.collection.products.pageInfo.hasNextPage ? d.collection.products.pageInfo.endCursor : null;
    } while (after);
  }
  return { members, names };
}

// ── Product types of a brand (for the filter tick list) ───────────────────────
// GET /types?brandId=&includeDrafts=1 → { vendor, total, blank, types:[{ type, label, count }] }
router.get('/types', async (req, res) => {
  try {
    const client = graphqlClient();
    const brand = req.query.brandId ? getBrand(req.query.brandId) : null;
    if (req.query.brandId && !brand) return res.status(400).json({ error: 'Unknown brand' });
    const vendor = brand ? brand.vendor : 'Urban Deco';
    const q = `vendor:"${vendor}"${req.query.includeDrafts === '1' ? '' : ' status:active'}`;
    const counts = new Map();
    let after = null, total = 0, blank = 0;
    do {
      const d = await gql(client, Q_PRODUCTS_LIGHT, { first: 250, after, query: q });
      for (const { node } of d.products.edges) {
        if (String(node.vendor || '').trim().toLowerCase() !== vendor.toLowerCase()) continue;
        total++;
        const t = String(node.productType || '').trim();
        if (!t) { blank++; continue; }
        counts.set(t, (counts.get(t) || 0) + 1);
      }
      after = d.products.pageInfo.hasNextPage ? d.products.pageInfo.endCursor : null;
    } while (after);
    const types = [...counts].map(([type, count]) => ({ type, label: core.typeLabel(type), count }))
      .sort((a, b) => a.label.localeCompare(b.label));
    res.json({ vendor, total, blank, types });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/dry-run', async (req, res) => {
  let client;
  try { client = graphqlClient(); } catch (e) { return res.status(400).json({ error: e.message }); }
  const sse = openSse(res);
  const { send } = sse;
  const runId = startRun(send);
  const check = stopCheck(runId);
  const at = { brand: req.body?.brandId ? `brand ${req.body.brandId}` : 'Urban Deco', handle: '-' };
  try {
    const tokens = (req.body?.tokens || []).map(s => String(s).trim()).filter(Boolean);
    const limit = Math.max(1, Math.min(MAX_BATCH, parseInt(req.body?.limit, 10) || 25));
    const includeDrafts = !!req.body?.includeDrafts;
    const brand = req.body?.brandId ? getBrand(req.body.brandId) : null;
    if (req.body?.brandId && !brand) throw new Error('Unknown brand');
    const vendor = brand ? brand.vendor : 'Urban Deco';
    if (brand) send({ type: 'status', message: `Brand: ${vendor} — all CFS photos copied unless you tick the skip options` });
    // Product-type filter: ticked product types and/or words in the title (empty = all products)
    // Collections: only products that are in the ticked ones (together with the types / words, if any are chosen too)
    const collIds = [...new Set((req.body?.collections || []).map(String).filter(Boolean))];
    let members = null, collectionNames = [];
    if (collIds.length && !tokens.length) {
      send({ type: 'status', message: `Reading the products of ${collIds.length} collection(s)…` });
      ({ members, names: collectionNames } = await collectionProducts(client, collIds, check));
    }
    const typeFilter = core.makeProductFilter({ types: req.body?.types, words: req.body?.words, members, collectionNames });
    if ((typeFilter || collIds.length) && tokens.length) send({ type: 'warn', message: 'Product types, title words and collections are ignored when products are listed in the box' });
    let filterInfo = null;

    send({ type: 'status', message: 'Loading CFS image feed (can take ~90 seconds)…' });
    const feed = await getFeed(!!req.body?.refreshFeed);
    send({ type: 'status', message: `CFS photos from: ${feed.source} — ${feed.total} products${feed.generated ? ` (generated ${feed.generated})` : ''}` });
    if (feed.jsonProblem) send({ type: 'warn', message: `CFS JSON feed problem: ${feed.jsonProblem} — using the CSV export` });

    // 1. Which products?
    let products = [];
    let nextCursor = null;
    if (tokens.length) {
      send({ type: 'status', message: `Looking up ${tokens.length} product reference(s)…` });
      products = await resolveProducts(client, tokens, send);
    } else if (typeFilter) {
      // Walk the brand's products (light list), keep those of the chosen types, stop at the batch size.
      // The cursor is the last product taken, so "Next batch" carries on right after it.
      const q = `vendor:"${vendor}"${includeDrafts ? '' : ' status:active'}`;
      let after = req.body?.after || null, checked = 0;
      const ids = [];
      outer: while (true) {
        check();
        const d = await gql(client, Q_PRODUCTS_LIGHT, { first: 250, after, query: q });
        const page = d.products;
        for (const e of page.edges) {
          after = e.cursor;
          if (String(e.node.vendor || '').trim().toLowerCase() !== vendor.toLowerCase()) continue;
          checked++;
          if (typeFilter(e.node)) { ids.push(e.node.id); if (ids.length >= limit) break outer; }
        }
        send({ type: 'status', message: `Checked ${checked} ${vendor} products — ${ids.length} match the filter…` });
        if (!page.pageInfo.hasNextPage) { after = null; break; }
        after = page.pageInfo.endCursor;
      }
      // more products after the last one taken? (cheap check, 1 product)
      if (after) { const more = await gql(client, Q_PRODUCTS_LIGHT, { first: 1, after, query: q }); if (!more.products.edges.length) after = null; }
      nextCursor = after;
      for (let i = 0; i < ids.length; i += PAGE_SIZE) {
        check();
        const d = await gql(client, Q_NODES_PRODUCTS, { ids: ids.slice(i, i + PAGE_SIZE) });
        products.push(...(d.nodes || []).filter(Boolean));
        send({ type: 'status', message: `Fetched ${products.length} of ${ids.length} products…` });
      }
      filterInfo = { describe: typeFilter.describe, checked, matched: ids.length };
      send({ type: 'status', message: `Filter: ${typeFilter.describe} — ${ids.length} product(s) in this batch (checked ${checked})` });
      if (!products.length) throw new Error(`No ${vendor} products matching the filter${req.body?.after ? ' left' : ''} (checked ${checked}) — check the ticked types / collections / title words`);
    } else {
      const q = `vendor:"${vendor}"${includeDrafts ? '' : ' status:active'}`;
      let after = req.body?.after || null;
      while (products.length < limit) {
        check();
        const d = await gql(client, Q_PRODUCTS, { first: Math.min(PAGE_SIZE, limit - products.length), after, query: q });
        const page = d.products;
        // exact vendor match (search can be loose)
        products.push(...page.nodes.filter(p => String(p.vendor || '').trim().toLowerCase() === vendor.toLowerCase()));
        send({ type: 'status', message: `Fetched ${products.length} Shopify products…` });
        if (!page.pageInfo.hasNextPage) { after = null; break; }
        after = page.pageInfo.endCursor;
      }
      nextCursor = after;
    }
    if (!products.length) throw new Error('No products to check');

    // 2. Download + fingerprint every CFS image those products need
    const cfsUrls = [];
    for (const p of products) {
      for (const v of p.variants?.nodes || []) {
        const parsed = core.parseUdSku(v.sku); if (!parsed) continue;
        const rec = feed.byId.get(parsed.cfsId); if (!rec) continue;
        cfsUrls.push(rec.mainImage, ...(rec.galleryImages || []));
      }
    }
    const cfsHash = new Map();
    send({ type: 'status', message: `Checking ${new Set(cfsUrls).size} CFS images…` });
    await hashUrls(cfsUrls, cfsHash, (d, t) => send({ type: 'progress', phase: 'cfs-images', done: d, total: t }), check);

    // 3. Session + Shopify photo fingerprints
    const session = {
      id: newId('plan'), createdAt: new Date().toISOString(), feedGenerated: feed.generated,
      nextCursor, raw: {}, choices: {}, include: {}, replaceMode: !!req.body?.replaceMode,
      brandId: brand ? brand.id : null, brand: vendor, filter: filterInfo,
      skipWhiteBg: req.body?.skipWhiteBg !== false, skipNonSquare: req.body?.skipNonSquare !== false,
      cfsHash: Object.fromEntries(cfsHash), shopHash: {},
    };
    for (const p of products) session.raw[p.id] = p;

    // Fingerprint every current Shopify photo so name matches can be checked by picture
    await fingerprintShopify(products, session, send, check);

    // 4. Final plans
    const out = products.map(p => planFor(session, p.id, feed));
    savePlan(session);
    const summary = summarise(out);
    send({ type: 'done', planId: session.id, nextCursor, replaceMode: session.replaceMode, brandId: session.brandId, brand: session.brand, filter: filterInfo,
      skipWhiteBg: session.skipWhiteBg, skipNonSquare: session.skipNonSquare, summary, plans: out });
  } catch (e) {
    if (e.stopped) send({ type: 'stopped', message: 'Dry run stopped — nothing was changed' });
    else { logRunError('image sync: dry run', at, e); send({ type: 'error', message: e.message }); }
  }
  endRun(runId);
  sse.end();
});

function summarise(planList) {
  const s = { products: planList.length, ready: 0, noChange: 0, skipped: 0, notInCfs: 0, uploads: 0, reuse: 0, excluded: 0, detach: 0, manual: 0, review: 0 };
  for (const p of planList) {
    if (!p.ok) s.skipped++; else if (p.noChange) s.noChange++; else s.ready++;
    if (p.notInCfs) s.notInCfs++;
    s.uploads += p.counts.upload; s.reuse += p.counts.reuse; s.excluded += p.counts.excluded;
    s.detach += p.counts.detach; s.manual += p.counts.manual; s.review += p.counts.review;
  }
  return s;
}

// ════════════════════════════════════════════════════════════════════════════
// Plan read / choices / CSV
// ════════════════════════════════════════════════════════════════════════════
router.get('/plan/:id', async (req, res) => {
  const s = loadPlan(req.params.id);
  if (!s) return res.status(404).json({ error: 'Dry run not found (server may have restarted) — run it again' });
  try {
    const feed = await getFeed();
    const out = Object.keys(s.raw).map(pid => planFor(s, pid, feed));
    res.json({ planId: s.id, nextCursor: s.nextCursor, summary: summarise(out), plans: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// body: { productId, include?, featured?, detach?: { mediaId: bool } }
router.post('/plan/:id/choices', async (req, res) => {
  const s = loadPlan(req.params.id);
  if (!s) return res.status(404).json({ error: 'Dry run not found — run it again' });
  const { productId, include, featured, detach, reuseUnsure, replaceMode } = req.body || {};
  if (!s.raw[productId]) return res.status(400).json({ error: 'Product is not in this dry run' });
  const c = s.choices[productId] || {};
  if (featured !== undefined) c.featured = featured || undefined;
  if (detach) c.detach = { ...(c.detach || {}), ...detach };
  if (reuseUnsure) c.reuseUnsure = { ...(c.reuseUnsure || {}), ...reuseUnsure };
  if (replaceMode !== undefined) { c.replaceMode = !!replaceMode; delete c.detach; }   // switching mode resets single-photo ticks
  s.choices[productId] = c;
  if (include !== undefined) s.include[productId] = !!include;
  savePlan(s);
  try { res.json({ plan: planFor(s, productId, await getFeed()) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Change dry-run-wide options without re-running: { replaceMode?, skipWhiteBg?, skipNonSquare? }
// (old route /replace-mode {on} kept working). Per-product overrides for changed options are cleared.
router.post(['/plan/:id/options', '/plan/:id/replace-mode'], async (req, res) => {
  const s = loadPlan(req.params.id);
  if (!s) return res.status(404).json({ error: 'Dry run not found — run it again' });
  const b = req.body || {};
  if (b.on !== undefined) b.replaceMode = b.on;
  for (const k of ['replaceMode', 'skipWhiteBg', 'skipNonSquare']) {
    if (b[k] === undefined) continue;
    s[k] = !!b[k];
    for (const c of Object.values(s.choices)) { delete c[k]; delete c.detach; }
  }
  savePlan(s);
  try {
    const feed = await getFeed();
    const out = Object.keys(s.raw).map(pid => planFor(s, pid, feed));
    res.json({ planId: s.id, replaceMode: !!s.replaceMode, skipWhiteBg: s.skipWhiteBg !== false, skipNonSquare: s.skipNonSquare !== false,
      summary: summarise(out), plans: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/plan/:id/csv', async (req, res) => {
  const s = loadPlan(req.params.id);
  if (!s) return res.status(404).send('Dry run not found');
  const feed = await getFeed();
  let out = Object.keys(s.raw).map(pid => planFor(s, pid, feed));
  const onlySelected = req.query.only === 'selected';
  if (onlySelected) out = out.filter(p => p.include && p.ok && !p.noChange);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="image-sync-${onlySelected ? 'to-apply' : 'dry-run'}_${s.id}.csv"`);
  res.send('\uFEFF' + core.plansToCsv(out));   // \uFEFF: Excel reads it as UTF-8
});

// ════════════════════════════════════════════════════════════════════════════
// POST /backup   body: { planId, productIds }
// ════════════════════════════════════════════════════════════════════════════
router.post('/backup', async (req, res) => {
  let client;
  try { client = graphqlClient(); } catch (e) { return res.status(400).json({ error: e.message }); }
  const sse = openSse(res);
  const { send } = sse;
  const backupId = newId('backup');
  const zipPath = path.join(DIRS.backups, `${backupId}.zip`);
  const runId = startRun(send);
  const check = stopCheck(runId);
  let archive = null;
  try {
    // Either products from an Image Sync dry run (planId + productIds) or, for Step 3,
    // any products by id / handle (no dry run needed).
    const s = req.body?.planId ? loadPlan(req.body.planId) : null;
    if (req.body?.planId && !s) throw new Error('Dry run not found — run it again');
    let productIds = s ? (req.body?.productIds || []).filter(id => s.raw[id]) : [...(req.body?.productIds || [])];
    for (const h of (s ? [] : req.body?.handles || [])) {
      const d = await gql(client, Q_PRODUCT_BY_HANDLE, { h });
      if (d.productByHandle) productIds.push(d.productByHandle.id);
      else send({ type: 'warn', message: `Product "${h}" not found — not in the backup` });
    }
    productIds = [...new Set(productIds)];
    if (!productIds.length) throw new Error('No products selected');
    const maxProducts = s ? MAX_BATCH : 300;   // Step 3 can touch more products in one go
    if (productIds.length > maxProducts) throw new Error(`Max ${maxProducts} products per backup`);

    const output = fs.createWriteStream(zipPath);
    archive = archiver('zip', { zlib: { level: 0 } }); // photos are already compressed
    const closed = new Promise((resolve, reject) => { output.on('close', resolve); archive.on('error', reject); output.on('error', reject); });
    archive.pipe(output);

    const manifest = { type: 'urban-deco-image-backup', version: 1, backupId, createdAt: new Date().toISOString(),
      store: process.env.SHOPIFY_STORE, planId: s ? s.id : null, source: s ? 'image-sync' : (req.body?.source || 'step-3'), products: [] };
    let n = 0;
    for (const pid of productIds) {
      n++;
      const p = await fetchProduct(client, pid);
      if (!p) { send({ type: 'warn', message: `Product ${pid} no longer exists — skipped` }); continue; }
      // Short paths inside the zip (Windows can't extract paths over ~260 characters).
      // The real handle and original file names are kept in manifest.json.
      const folder = `p${String(manifest.products.length + 1).padStart(3, '0')}-${numId(p.id)}`;
      const media = [];
      const nodes = p.media?.nodes || [];
      for (let i = 0; i < nodes.length; i++) {
        check();
        const m = nodes[i];
        const entry = { id: m.id, position: i + 1, alt: m.alt || '', type: m.mediaContentType,
          url: m.image?.url || m.originalSource?.url || null };
        if (m.mediaContentType === 'IMAGE' && entry.url) {
          const dl = await downloadImage(m.originalSource?.url || entry.url).catch(() => null)
                  || await downloadImage(entry.url); // throws if both fail → whole backup fails
          const original = core.fileNameFromUrl(entry.url);
          const ext = (path.extname(original).toLowerCase().match(/^\.(jpe?g|png|webp|gif)$/) || ['.jpg'])[0];
          entry.file = `${folder}/${String(i + 1).padStart(2, '0')}${ext}`;
          entry.originalName = original;
          entry.sha256 = dl.sha; entry.bytes = dl.bytes; entry.mimeType = dl.type || 'image/jpeg';
          archive.append(dl.buf, { name: entry.file });
        }
        media.push(entry);
      }
      manifest.products.push({
        productId: p.id, handle: p.handle, title: p.title, updatedAt: p.updatedAt,
        featuredMediaId: p.featuredMedia?.id || null,
        media,
        variants: (p.variants?.nodes || []).map(v => ({ id: v.id, sku: v.sku, title: v.title, mediaIds: (v.media?.nodes || []).map(x => x.id) })),
        snapshot: snapshotOf(p),
        record: parseRecord(p),
      });
      send({ type: 'progress', done: n, total: productIds.length, message: `Backed up ${p.handle} (${media.length} photos)` });
    }
    archive.append(JSON.stringify(manifest, null, 2), { name: 'manifest.json' });
    archive.append(
      `Urban Deco image backup ${backupId}\nCreated ${manifest.createdAt}\nProducts: ${manifest.products.length}\n\n` +
      `Keep this zip for at least 30 days.\nTo restore: Image Sync page → Restore → upload this zip (no need to extract it).\n\n` +
      `Folders:\n` + manifest.products.map((p, i) => `  p${String(i + 1).padStart(3, '0')}-${numId(p.productId)}  =  ${p.handle}`).join('\n') + '\n',
      { name: 'README.txt' });
    await archive.finalize();
    await closed;

    // Verify: read the zip back and check every photo against the manifest.
    send({ type: 'status', message: 'Verifying backup zip…' });
    const verify = await verifyZip(zipPath);
    if (!verify.ok) throw new Error(`Backup verification failed: ${verify.error}`);
    const zipSha = await fileSha(zipPath);
    const bytes = fs.statSync(zipPath).size;
    const meta = { id: backupId, createdAt: manifest.createdAt, planId: s ? s.id : null, zipSha, bytes, confirmed: false,
      products: manifest.products.map(p => ({ productId: p.productId, handle: p.handle, snapshot: p.snapshot })) };
    writeJson(path.join(DIRS.backups, `${backupId}.json`), meta);
    send({ type: 'done', backupId, bytes, zipSha, products: meta.products.length, photos: verify.photos });
  } catch (e) {
    if (archive) { try { archive.abort(); } catch (_) {} }
    try { fs.unlinkSync(zipPath); } catch (_) {}
    if (e.stopped) send({ type: 'stopped', message: 'Backup stopped — no zip was made and nothing was changed' });
    else { logRunError('image sync: backup', {}, e); send({ type: 'error', message: e.message }); }
  }
  endRun(runId);
  sse.end();
});

function fileSha(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', d => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

// Read a zip: returns { names: string[], read(name) → Promise<Buffer>, close() }
function openZip(file) {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, autoClose: false }, (err, zip) => {
      if (err) return reject(err);
      const entries = new Map();
      zip.on('entry', e => { entries.set(e.fileName, e); zip.readEntry(); });
      zip.on('end', () => resolve({
        names: [...entries.keys()],
        read: name => new Promise((res2, rej2) => {
          const e = entries.get(name); if (!e) return rej2(new Error(`${name} missing from zip`));
          zip.openReadStream(e, (er, stream) => {
            if (er) return rej2(er);
            const chunks = []; stream.on('data', c => chunks.push(c)); stream.on('end', () => res2(Buffer.concat(chunks))); stream.on('error', rej2);
          });
        }),
        close: () => zip.close(),
      }));
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}

async function verifyZip(file) {
  let z;
  try {
    z = await openZip(file);
    const manifest = JSON.parse((await z.read('manifest.json')).toString('utf8'));
    if (manifest.type !== 'urban-deco-image-backup') return { ok: false, error: 'not an Urban Deco image backup' };
    let photos = 0;
    for (const p of manifest.products) for (const m of p.media) {
      if (!m.file) continue;
      const buf = await z.read(m.file);
      if (sha256(buf) !== m.sha256) return { ok: false, error: `${m.file} is damaged` };
      photos++;
    }
    return { ok: true, manifest, photos };
  } catch (e) { return { ok: false, error: e.message }; }
  finally { if (z) z.close(); }
}

router.get('/backup/:id/download', (req, res) => {
  if (!safeId(req.params.id)) return res.status(400).send('Bad id');
  const f = path.join(DIRS.backups, `${req.params.id}.zip`);
  if (!fs.existsSync(f)) return res.status(404).send('Backup zip not found on server (it may have restarted) — create it again');
  const date = new Date().toISOString().slice(0, 10);
  res.download(f, `ud-images_${date}_${req.params.id.slice(-6)}.zip`);
});

router.post('/backup/:id/confirm', (req, res) => {
  if (!safeId(req.params.id)) return res.status(400).json({ error: 'Bad id' });
  const metaFile = path.join(DIRS.backups, `${req.params.id}.json`);
  const meta = readJson(metaFile);
  if (!meta) return res.status(404).json({ error: 'Backup not found' });
  if (String(req.body?.sha256 || '').toLowerCase() !== meta.zipSha) {
    return res.status(400).json({ error: 'The downloaded file does not match the backup — download it again' });
  }
  meta.confirmed = true; meta.confirmedAt = new Date().toISOString();
  writeJson(metaFile, meta);
  res.json({ ok: true, backupId: meta.id });
});

// ════════════════════════════════════════════════════════════════════════════
// POST /pause  body: { jobId }
// ════════════════════════════════════════════════════════════════════════════
router.post('/pause', (req, res) => {
  const id = req.body?.jobId || activeRun?.jobId;
  if (id) pauseRequests.add(id);
  res.json({ ok: true, jobId: id || null });
});

// POST /stop  body: { runId } — works for every step
router.post('/stop', (req, res) => {
  const id = String(req.body?.runId || '');
  if (!id) return res.status(400).json({ error: 'runId missing' });
  stopRequests.add(id);
  pauseRequests.add(id);            // apply/restore: runId is the job id
  res.json({ ok: true, runId: id });
});

router.get('/jobs/:id/csv', (req, res) => {
  if (!safeId(req.params.id)) return res.status(400).send('Bad id');
  const j = readJson(jobFile(req.params.id));
  if (!j) return res.status(404).send('Job not found (server may have restarted)');
  const rows = [['job', 'kind', 'product_id', 'handle', 'result', 'reason', 'photos_before', 'photos_after', 'uploaded', 'reused',
    'excluded_cfsud', 'detached', 'alt_fixed', 'variant_photos_changed', 'steps']];
  for (const [pid, p] of Object.entries(j.products)) {
    const c = p.counts || {};
    rows.push([j.id, j.kind, pid, p.handle, p.state, p.reason || p.error || '', c.current ?? '', c.proposed ?? '', c.upload ?? '', c.reuse ?? '',
      c.excluded ?? '', c.detach ?? p.detached ?? '', c.altFix ?? '', c.variantChanges ?? '', (p.log || []).join(' | ')]);
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="image-sync-results_${j.id}.csv"`);
  res.send('\uFEFF' + core.toCsv(rows));
});

router.get('/jobs/:id', (req, res) => {
  if (!safeId(req.params.id)) return res.status(400).json({ error: 'Bad id' });
  const j = readJson(jobFile(req.params.id));
  if (!j) return res.status(404).json({ error: 'Job not found' });
  res.json(j);
});

// ════════════════════════════════════════════════════════════════════════════
// POST /apply   body: { planId, backupId, productIds, jobId? (resume) }
// ════════════════════════════════════════════════════════════════════════════
router.post('/apply', async (req, res) => {
  let client;
  try { client = graphqlClient(); } catch (e) { return res.status(400).json({ error: e.message }); }
  if (activeRun) return res.status(409).json({ error: `Another ${activeRun.kind} is running (${activeRun.jobId})` });
  const sse = openSse(res);
  const { send } = sse;
  let job;
  try {
    const s = loadPlan(req.body?.planId);
    if (!s) throw new Error('Dry run not found — run it again');
    const meta = readJson(path.join(DIRS.backups, `${req.body?.backupId}.json`));
    if (!meta || !safeId(req.body?.backupId)) throw new Error('Backup not found — create and download the backup first');
    if (!meta.confirmed) throw new Error('Backup has not been confirmed as downloaded — download it first');
    const inBackup = new Map(meta.products.map(p => [p.productId, p]));
    const productIds = (req.body?.productIds || []).filter(id => s.raw[id]);
    const notBacked = productIds.filter(id => !inBackup.has(id));
    if (notBacked.length) throw new Error(`${notBacked.length} selected product(s) are not in this backup`);
    if (!productIds.length) throw new Error('No products selected');

    // Resume or new job
    if (req.body?.jobId && safeId(req.body.jobId)) {
      job = readJson(jobFile(req.body.jobId));
      if (!job) throw new Error('Job to resume not found');
      job.status = 'running';
    } else {
      job = { id: newId('job'), kind: 'apply', planId: s.id, backupId: meta.id, createdAt: new Date().toISOString(),
        status: 'running', products: Object.fromEntries(productIds.map(id => [id, { handle: s.raw[id].handle, state: 'waiting' }])) };
    }
    stopRequests.delete(job.id); pauseRequests.delete(job.id);
    activeRun = { kind: 'apply', jobId: job.id };
    saveJob(job);
    send({ type: 'job', jobId: job.id });
    startRun(send, job.id);

    send({ type: 'status', message: 'Loading CFS image feed…' });
    const feed = await getFeed(); // throws on empty/failed feed → nothing touched

    let i = 0;
    for (const pid of Object.keys(job.products)) {
      i++;
      const jp = job.products[pid];
      if (jp.state === 'done' || jp.state === 'skipped') continue;
      if (pauseRequests.has(job.id)) { job.status = 'paused'; break; }
      send({ type: 'progress', done: i - 1, total: Object.keys(job.products).length, message: `Working on ${jp.handle}…` });
      delete jp.error; delete jp.reason;   // clear results from an earlier failed attempt
      try {
        const result = await applyOne({ client, session: s, feed, pid, job, backup: inBackup.get(pid), send });
        Object.assign(jp, result);
      } catch (e) {
        logRunError('image sync: apply', { handle: jp.handle }, e);
        jp.state = 'failed'; jp.error = e.message;
      }
      saveJob(job);
      send({ type: 'product', productId: pid, handle: jp.handle, ...jp });
    }
    if (job.status === 'running') job.status = 'finished';
    saveJob(job);
    const states = Object.values(job.products).reduce((a, p) => { a[p.state] = (a[p.state] || 0) + 1; return a; }, {});
    send({ type: 'done', jobId: job.id, status: job.status, states });
  } catch (e) {
    logRunError('image sync: apply', {}, e);
    if (job) { job.status = 'stopped'; job.error = e.message; saveJob(job); }
    send({ type: 'error', message: e.message });
  } finally {
    if (job) pauseRequests.delete(job.id);
    activeRun = null;
  }
  sse.end();
});

async function waitForReady(client, ids, label) {
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    const d = await gql(client, Q_NODES_MEDIA, { ids });
    const nodes = d.nodes || [];
    const failed = nodes.find(n => n && (n.status === 'FAILED' || n.fileStatus === 'FAILED'));
    if (failed) throw new Error(`${label}: Shopify could not process an image (${failed.mediaErrors?.map(x => x.message).join('; ') || 'FAILED'})`);
    if (nodes.length === ids.length && nodes.every(n => n && (n.status === 'READY' || n.fileStatus === 'READY'))) return nodes;
    await sleep(2500);
  }
  throw new Error(`${label}: images were still processing after 3 minutes`);
}

async function waitForJob(client, jobObj) {
  if (!jobObj || jobObj.done) return;
  for (let k = 0; k < 60; k++) {
    await sleep(1000);
    const d = await gql(client, Q_JOB, { id: jobObj.id });
    if (d.job?.done) return;
  }
  throw new Error('Reordering photos took too long');
}

async function reorderTo(client, productId, orderedIds) {
  const moves = orderedIds.map((id, idx) => ({ id, newPosition: String(idx) }));
  for (let k = 0; k < moves.length; k += 250) {
    const d = await gql(client, M_REORDER, { id: productId, moves: moves.slice(k, k + 250) });
    assertNoUserErrors(d.productReorderMedia, 'Reordering photos');
    await waitForJob(client, d.productReorderMedia.job);
  }
}

async function setVariantMedia(client, productId, wanted, current) {
  // wanted/current: Map variantId → mediaId|null
  const detach = [], append = [];
  for (const [vid, mid] of wanted) {
    const cur = current.get(vid) || [];
    if (mid && cur.length === 1 && cur[0] === mid) continue;
    if (!mid && cur.length === 0) continue;
    if (cur.length) detach.push({ variantId: vid, mediaIds: cur });
    if (mid) append.push({ variantId: vid, mediaIds: [mid] });
  }
  if (detach.length) {
    const d = await gql(client, M_VARIANT_DETACH, { productId, variantMedia: detach });
    assertNoUserErrors(d.productVariantDetachMedia, 'Clearing variant photos');
  }
  if (append.length) {
    const d = await gql(client, M_VARIANT_APPEND, { productId, variantMedia: append });
    assertNoUserErrors(d.productVariantAppendMedia, 'Setting variant photos');
  }
  return { changed: detach.length + append.length };
}

async function fileUpdateBatched(client, files, what) {
  for (let k = 0; k < files.length; k += 25) {
    const d = await gql(client, M_FILE_UPDATE, { files: files.slice(k, k + 25) });
    assertNoUserErrors(d.fileUpdate, what);
  }
}

async function applyOne({ client, session, feed, pid, job, backup, send }) {
  const log = [];
  const say = m => { log.push(m); send({ type: 'log', productId: pid, message: m }); };

  // 1. Live product must still match the backup (or be a resume of this job)
  let product = await fetchProduct(client, pid);
  if (!product) return { state: 'skipped', reason: 'Product no longer exists', log };
  let record = parseRecord(product) || {};
  const live = snapshotOf(product);
  const isResume = record.pending?.jobId === job.id;
  if (record.lastApply?.jobId === job.id) return { state: 'done', reason: 'Already applied in this job', log };
  if (!isResume && !sameSnapshot(live, backup.snapshot)) {
    return { state: 'skipped', reason: 'Photos changed since the backup was taken — run a new dry run + backup', log };
  }

  // 2. Re-plan with live data and the choices made in the preview
  session.raw[pid] = product;
  const missing = [];
  for (const v of product.variants?.nodes || []) {
    const parsed = core.parseUdSku(v.sku); const rec = parsed && feed.byId.get(parsed.cfsId);
    if (rec) for (const u of [rec.mainImage, ...(rec.galleryImages || [])]) if (!session.cfsHash[u]) missing.push(u);
  }
  if (missing.length) {
    const tmp = new Map(); await hashUrls(missing, tmp);
    for (const [u, h] of tmp) session.cfsHash[u] = h;
  }
  await fingerprintShopify([product], session, null);
  const plan = planFor(session, pid, feed);
  if (!plan.ok) return { state: 'skipped', reason: plan.errors.join(' | '), log };
  if (plan.noChange) {
    return { state: 'done', reason: 'Nothing to change', log };
  }

  // 3. Upload new photos to Shopify Files (NOT attached to the product yet)
  const uploads = plan.proposed.filter(o => o.action === 'upload');
  const keyToMedia = new Map(plan.proposed.filter(o => o.mediaId).map(o => [o.key, o.mediaId]));
  const pendingUploads = record.pending?.jobId === job.id ? (record.pending.uploads || []) : [];
  for (const pu of pendingUploads) if (pu.key) keyToMedia.set(pu.key, pu.mediaId);
  const toCreate = uploads.filter(u => !keyToMedia.has(u.key));
  if (toCreate.length) {
    say(`Uploading ${toCreate.length} new photo(s)…`);
    const d = await gql(client, M_FILE_CREATE, { files: toCreate.map(u => ({
      originalSource: u.src, alt: u.alt, contentType: 'IMAGE',
      filename: core.fileNameFromUrl(u.src), duplicateResolutionMode: 'APPEND_UUID' })) });
    assertNoUserErrors(d.fileCreate, 'Uploading photos');
    const files = d.fileCreate.files || [];
    if (files.length !== toCreate.length) throw new Error('Shopify returned an unexpected number of uploaded files');
    toCreate.forEach((u, idx) => {
      keyToMedia.set(u.key, files[idx].id);
      pendingUploads.push({ key: u.key, mediaId: files[idx].id, src: u.src, sha: u.sha || null, at: new Date().toISOString() });
    });
    record.pending = { jobId: job.id, uploads: pendingUploads };
    await saveRecord(client, pid, record);   // so a retry never uploads these again
  }
  const newIds = uploads.map(u => keyToMedia.get(u.key));
  if (newIds.length) {
    say('Waiting for Shopify to finish processing uploads…');
    await waitForReady(client, newIds, product.handle);
  }

  // 4. Attach the verified uploads to the product (they land at the end, then we reorder)
  product = await fetchProduct(client, pid);
  const attachedNow = new Set((product.media?.nodes || []).map(m => m.id));
  const toAttach = newIds.filter(id => !attachedNow.has(id));
  if (toAttach.length) {
    await fileUpdateBatched(client, toAttach.map(id => ({ id, referencesToAdd: [pid] })), 'Attaching photos');
    say(`Attached ${toAttach.length} photo(s)`);
  }

  // 5. Alt text fixes (colour names the theme filters on)
  const altFixes = plan.proposed.filter(o => o.altFix && o.mediaId).map(o => ({ id: o.mediaId, alt: o.alt }));
  if (altFixes.length) { await fileUpdateBatched(client, altFixes, 'Updating alt text'); say(`Corrected alt text on ${altFixes.length} photo(s)`); }

  // 6. Order (featured first), then variant photos
  const finalIds = plan.proposed.map(o => o.mediaId || keyToMedia.get(o.key));
  if (finalIds.some(x => !x)) throw new Error('Internal: a proposed photo has no Shopify id');
  await reorderTo(client, pid, finalIds);
  say('Photos reordered');

  product = await fetchProduct(client, pid);
  const currentVM = new Map((product.variants?.nodes || []).map(v => [v.id, (v.media?.nodes || []).map(n => n.id)]));
  const wantedVM = new Map(plan.variantAssign.map(v => [v.variantId, v.targetMediaId || keyToMedia.get(v.targetKey) || null]));
  const vm = await setVariantMedia(client, pid, wantedVM, currentVM);
  if (vm.changed) say(`Updated ${vm.changed} variant photo link(s)`);

  // 7. Detach (not delete) photos marked for removal — kept in Shopify Files
  const detachIds = plan.detach.map(d => d.mediaId).filter(id => !finalIds.includes(id));
  if (detachIds.length) {
    await fileUpdateBatched(client, detachIds.map(id => ({ id, referencesToRemove: [pid] })), 'Detaching photos');
    say(`Detached ${detachIds.length} photo(s) (kept in Shopify Files for ${DETACH_KEEP_DAYS} days)`);
  }

  // 8. Verify
  product = await fetchProduct(client, pid);
  const after = snapshotOf(product);
  const problems = [];
  if (after.mediaIds.join(',') !== finalIds.join(',')) problems.push('photo order does not match the plan');
  for (const [vid, mid] of wantedVM) if (mid && (after.variantMedia[vid] || [])[0] !== mid) problems.push(`variant ${numId(vid)} photo not set`);

  // 9. Save the record (what the app manages from now on)
  const recById = new Map((record.images || []).map(r => [r.mediaId, r]));
  const images = plan.proposed.filter(o => o.src).map(o => {
    const mid = o.mediaId || keyToMedia.get(o.key);
    return { mediaId: mid, src: o.src, sha: o.sha || recById.get(mid)?.sha || null, cfsId: o.cfsId, group: o.group, role: o.role };
  });
  const now = new Date().toISOString();
  record = {
    images,
    detached: [...(record.detached || []), ...plan.detach.filter(d => detachIds.includes(d.mediaId))
      .map(d => ({ mediaId: d.mediaId, at: now, reason: d.kind, src: recById.get(d.mediaId)?.src || null, url: d.url || null }))],
    excluded: plan.groups.flatMap(g => g.excluded.map(x => ({ cfsId: g.cfsId, url: x.url, reason: x.reason }))),
    lastApply: { jobId: job.id, backupId: job.backupId, at: now, before: backup.snapshot.mediaIds, after: after.mediaIds },
  };
  await saveRecord(client, pid, record);

  if (problems.length) return { state: 'failed', reason: `Applied but check failed: ${problems.join('; ')}`, log, counts: plan.counts };
  return { state: 'done', log, counts: plan.counts };
}

// ════════════════════════════════════════════════════════════════════════════
// Restore
// ════════════════════════════════════════════════════════════════════════════
const zipUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, DIRS.restore),
    filename: (req, file, cb) => cb(null, `${newId('restore')}.zip`),
  }),
  limits: { fileSize: 4 * 1024 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(/\.zip$/i.test(file.originalname) ? null : new Error('Please upload the backup .zip'), true),
});

router.post('/restore/upload', zipUpload.single('zip'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No zip uploaded' });
  const restoreId = path.basename(req.file.filename, '.zip');
  const v = await verifyZip(req.file.path);
  if (!v.ok) { try { fs.unlinkSync(req.file.path); } catch (_) {} return res.status(400).json({ error: `Zip check failed: ${v.error}` }); }
  res.json({
    restoreId, backupId: v.manifest.backupId, createdAt: v.manifest.createdAt, photos: v.photos,
    products: v.manifest.products.map(p => ({ productId: p.productId, handle: p.handle, title: p.title, photos: p.media.length })),
  });
});

// body: { restoreId, productIds, force }
router.post('/restore', async (req, res) => {
  let client;
  try { client = graphqlClient(); } catch (e) { return res.status(400).json({ error: e.message }); }
  if (activeRun) return res.status(409).json({ error: `Another ${activeRun.kind} is running (${activeRun.jobId})` });
  const sse = openSse(res);
  const { send } = sse;
  let z, job;
  try {
    const restoreId = req.body?.restoreId;
    if (!safeId(restoreId)) throw new Error('Upload the backup zip first');
    const zipPath = path.join(DIRS.restore, `${restoreId}.zip`);
    if (!fs.existsSync(zipPath)) throw new Error('Uploaded zip not found (server may have restarted) — upload it again');
    z = await openZip(zipPath);
    const manifest = JSON.parse((await z.read('manifest.json')).toString('utf8'));
    const wanted = new Set(req.body?.productIds || []);
    const items = manifest.products.filter(p => wanted.has(p.productId));
    if (!items.length) throw new Error('No products selected');

    job = { id: newId('job'), kind: 'restore', backupId: manifest.backupId, createdAt: new Date().toISOString(), status: 'running',
      products: Object.fromEntries(items.map(p => [p.productId, { handle: p.handle, state: 'waiting' }])) };
    activeRun = { kind: 'restore', jobId: job.id };   // also blocks image sync while restoring
    saveJob(job);
    send({ type: 'job', jobId: job.id });
    startRun(send, job.id);

    let i = 0;
    for (const item of items) {
      i++;
      const jp = job.products[item.productId];
      if (pauseRequests.has(job.id)) { job.status = 'paused'; break; }
      send({ type: 'progress', done: i - 1, total: items.length, message: `Restoring ${item.handle}…` });
      try { Object.assign(jp, await restoreOne({ client, z, item, force: !!req.body?.force, send })); }
      catch (e) { logRunError('image sync: restore', { handle: item.handle }, e); jp.state = 'failed'; jp.error = e.message; }
      saveJob(job);
      send({ type: 'product', productId: item.productId, ...jp });
    }
    if (job.status === 'running') job.status = 'finished';
    saveJob(job);
    send({ type: 'done', jobId: job.id, status: job.status });
  } catch (e) {
    logRunError('image sync: restore', {}, e);
    if (job) { job.status = 'stopped'; job.error = e.message; saveJob(job); }
    send({ type: 'error', message: e.message });
  } finally {
    if (z) z.close();
    if (job) pauseRequests.delete(job.id);
    activeRun = null;
  }
  sse.end();
});

async function reuploadFromZip(client, z, m) {
  const buf = await z.read(m.file);
  // original Shopify file name (new zips) — older zips stored it in the path itself
  const filename = (m.originalName || path.basename(m.file).replace(/^\d+-/, '')).replace(/_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\.)/i, '');
  const st = await gql(client, M_STAGED, { input: [{ resource: 'IMAGE', filename, mimeType: m.mimeType || 'image/jpeg',
    httpMethod: 'POST', fileSize: String(buf.length) }] });
  assertNoUserErrors(st.stagedUploadsCreate, 'Preparing upload');
  const t = st.stagedUploadsCreate.stagedTargets[0];
  const form = new FormData();
  for (const p of t.parameters) form.append(p.name, p.value);
  form.append('file', new Blob([buf], { type: m.mimeType || 'image/jpeg' }), filename);
  const up = await fetch(t.url, { method: 'POST', body: form });
  if (!up.ok) throw new Error(`Upload of ${filename} failed (HTTP ${up.status})`);
  const d = await gql(client, M_FILE_CREATE, { files: [{ originalSource: t.resourceUrl, alt: m.alt || '', contentType: 'IMAGE',
    filename, duplicateResolutionMode: 'APPEND_UUID' }] });
  assertNoUserErrors(d.fileCreate, 'Re-uploading photo');
  return d.fileCreate.files[0].id;
}

async function restoreOne({ client, z, item, force, send }) {
  const say = m => send({ type: 'log', productId: item.productId, message: m });
  let product = await fetchProduct(client, item.productId);
  if (!product) return { state: 'skipped', reason: 'Product no longer exists in Shopify' };
  const record = parseRecord(product) || {};
  const live = snapshotOf(product);

  if (sameSnapshot(live, item.snapshot)) return { state: 'done', reason: 'Already matches the backup' };
  // Conflict: someone edited photos after the image sync ran
  if (record.lastApply && live.mediaIds.join(',') !== (record.lastApply.after || []).join(',') && !force) {
    return { state: 'conflict', reason: 'Photos were edited after the image sync — tick "Overwrite edits" to restore anyway' };
  }

  // Which backed-up photos still exist in Shopify Files?
  const imageMedia = item.media.filter(m => m.type === 'IMAGE');
  const ids = item.media.map(m => m.id);
  const exist = new Set();
  for (let k = 0; k < ids.length; k += 100) {
    const d = await gql(client, Q_NODES_MEDIA, { ids: ids.slice(k, k + 100) });
    for (const n of d.nodes || []) if (n && n.id) exist.add(n.id);
  }
  const idMap = new Map(); // backup id → current id
  const attached = new Set(live.mediaIds);
  const reattach = [];
  const reuploaded = [];
  for (const m of item.media) {
    if (attached.has(m.id)) { idMap.set(m.id, m.id); continue; }
    if (exist.has(m.id)) { idMap.set(m.id, m.id); reattach.push(m.id); continue; }
    if (m.type !== 'IMAGE' || !m.file) { say(`Cannot restore ${m.type} ${numId(m.id)} — not in backup`); continue; }
    const nid = await reuploadFromZip(client, z, m);
    idMap.set(m.id, nid); reuploaded.push(nid);
  }
  if (reuploaded.length) { say(`Re-uploaded ${reuploaded.length} photo(s) from the zip`); await waitForReady(client, reuploaded, item.handle); }
  const toAttach = [...reattach, ...reuploaded];
  if (toAttach.length) { await fileUpdateBatched(client, toAttach.map(id => ({ id, referencesToAdd: [item.productId] })), 'Re-attaching photos'); say(`Re-attached ${toAttach.length} photo(s)`); }

  // Alt text back
  product = await fetchProduct(client, item.productId);
  const curAlt = new Map((product.media?.nodes || []).map(m => [m.id, m.alt || '']));
  const altBack = imageMedia.filter(m => idMap.has(m.id) && curAlt.get(idMap.get(m.id)) !== (m.alt || ''))
    .map(m => ({ id: idMap.get(m.id), alt: m.alt || '' }));
  if (altBack.length) await fileUpdateBatched(client, altBack, 'Restoring alt text');

  // Order exactly as in the backup
  const ordered = item.media.map(m => idMap.get(m.id)).filter(Boolean);
  await reorderTo(client, item.productId, ordered);

  // Variant photos
  product = await fetchProduct(client, item.productId);
  const currentVM = new Map((product.variants?.nodes || []).map(v => [v.id, (v.media?.nodes || []).map(n => n.id)]));
  const wantedVM = new Map(item.variants.filter(v => currentVM.has(v.id)).map(v => [v.id, v.mediaIds[0] ? (idMap.get(v.mediaIds[0]) || null) : null]));
  await setVariantMedia(client, item.productId, wantedVM, currentVM);

  // Detach (never delete) photos that were not in the backup — e.g. added by the sync
  const keep = new Set(ordered);
  const extra = (product.media?.nodes || []).map(m => m.id).filter(id => !keep.has(id));
  if (extra.length) {
    await fileUpdateBatched(client, extra.map(id => ({ id, referencesToRemove: [item.productId] })), 'Detaching sync photos');
    say(`Detached ${extra.length} photo(s) added after the backup (kept in Shopify Files)`);
  }

  // Record: back to the backed-up record, but remember what we detached so clean-up can find it
  const now = new Date().toISOString();
  const restoredRecord = item.record ? { ...item.record } : {};
  restoredRecord.detached = [...(restoredRecord.detached || []), ...(record.detached || []),
    ...extra.map(id => ({ mediaId: id, at: now, reason: 'restore' }))]
    .filter((d, idx, arr) => arr.findIndex(x => x.mediaId === d.mediaId) === idx)
    .filter(d => !keep.has(d.mediaId))
    .filter(d => !(ids.includes(d.mediaId) && !exist.has(d.mediaId)));   // file already gone (re-uploaded instead)
  restoredRecord.restoredAt = now;
  delete restoredRecord.pending;
  await saveRecord(client, item.productId, restoredRecord);

  product = await fetchProduct(client, item.productId);
  const after = snapshotOf(product);
  if (after.mediaIds.join(',') !== ordered.join(',')) return { state: 'failed', reason: 'Restored, but photo order check failed' };
  return { state: 'done', reattached: reattach.length, reuploaded: reuploaded.length, detached: extra.length };
}

// ════════════════════════════════════════════════════════════════════════════
// Clean-up (manual): delete detached photos older than 7 days
// ════════════════════════════════════════════════════════════════════════════
router.post('/cleanup/scan', async (req, res) => {
  let client;
  try { client = graphqlClient(); } catch (e) { return res.status(400).json({ error: e.message }); }
  const sse = openSse(res);
  const { send } = sse;
  const runId = startRun(send);
  const check = stopCheck(runId);
  try {
    const cutoff = Date.now() - DETACH_KEEP_DAYS * 86400000;
    const candidates = [];
    const inUse = new Set(); // media ids any product's record still uses
    let after = null, scanned = 0;
    do {
      check();
      const d = await gql(client, Q_RECORDS_PAGE, { first: 100, after });
      for (const p of d.products.nodes) {
        scanned++;
        if (!p.metafield?.value) continue;
        let r; try { r = JSON.parse(p.metafield.value); } catch (_) { continue; }
        for (const im of r.images || []) inUse.add(im.mediaId);
        for (const dt of r.detached || []) {
          if (dt.deletedAt) continue;
          candidates.push({ productId: p.id, handle: p.handle, ...dt, old: new Date(dt.at).getTime() <= cutoff });
        }
      }
      send({ type: 'progress', message: `Scanned ${scanned} products…` });
      after = d.products.pageInfo.hasNextPage ? d.products.pageInfo.endCursor : null;
    } while (after);

    // Is the file still attached to anything we know about? Still exists?
    const ids = [...new Set(candidates.map(c => c.mediaId))];
    const exists = new Map();
    for (let k = 0; k < ids.length; k += 100) {
      const d = await gql(client, Q_NODES_MEDIA, { ids: ids.slice(k, k + 100) });
      for (const n of d.nodes || []) if (n && n.id) exists.set(n.id, n);
    }
    const items = candidates.map(c => ({
      ...c,
      exists: exists.has(c.mediaId),
      preview: exists.get(c.mediaId)?.image?.url || c.url || null,
      shared: inUse.has(c.mediaId),
      deletable: c.old && exists.has(c.mediaId) && !inUse.has(c.mediaId),
    }));
    send({ type: 'done', scanned, items });
  } catch (e) {
    if (e.stopped) send({ type: 'stopped', message: 'Scan stopped — nothing was deleted' });
    else { logRunError('image sync: clean-up scan', {}, e); send({ type: 'error', message: e.message }); }
  }
  endRun(runId);
  sse.end();
});

// body: { items: [{ productId, mediaId }] }
router.post('/cleanup/delete', async (req, res) => {
  let client;
  try { client = graphqlClient(); } catch (e) { return res.status(400).json({ error: e.message }); }
  if (activeRun) return res.status(409).json({ error: `Wait — a ${activeRun.kind} is running` });
  try {
    const items = (req.body?.items || []).filter(x => x.productId && x.mediaId);
    const byProduct = new Map();
    for (const it of items) { if (!byProduct.has(it.productId)) byProduct.set(it.productId, []); byProduct.get(it.productId).push(it.mediaId); }
    const cutoff = Date.now() - DETACH_KEEP_DAYS * 86400000;
    const deleted = [], refused = [];
    for (const [pid, mids] of byProduct) {
      const product = await fetchProduct(client, pid);
      const record = parseRecord(product) || {};
      const attachedHere = new Set((product?.media?.nodes || []).map(m => m.id));
      const ok = mids.filter(mid => {
        const d = (record.detached || []).find(x => x.mediaId === mid && !x.deletedAt);
        const why = !d ? 'not in this product\'s detached list' : new Date(d.at).getTime() > cutoff ? `detached less than ${DETACH_KEEP_DAYS} days ago`
          : attachedHere.has(mid) ? 'attached to the product again' : (record.images || []).some(im => im.mediaId === mid) ? 'in use' : null;
        if (why) refused.push({ productId: pid, mediaId: mid, reason: why });
        return !why;
      });
      if (!ok.length) continue;
      const d = await gql(client, M_FILE_DELETE, { fileIds: ok });
      const errs = userErrorsOf(d.fileDelete);
      const gone = new Set(d.fileDelete.deletedFileIds || []);
      for (const mid of ok) (gone.has(mid) ? deleted : refused).push({ productId: pid, mediaId: mid, reason: gone.has(mid) ? null : (errs[0]?.message || 'not deleted') });
      const now = new Date().toISOString();
      record.detached = (record.detached || []).map(x => gone.has(x.mediaId) ? { ...x, deletedAt: now } : x);
      await saveRecord(client, pid, record);
    }
    res.json({ deleted, refused });
  } catch (e) { res.status(500).json({ error: e.message }); }
});


// ════════════════════════════════════════════════════════════════════════════
// Helpers used by Step 3 (routes/shopify.js): photos of deleted variants
// ════════════════════════════════════════════════════════════════════════════
const removalPlans = new Map(); // id → { id, createdAt, byHandle: { handle: plan } }
function saveRemovalPlan(p) { removalPlans.set(p.id, p); writeJson(path.join(DIRS.plans, `${p.id}.json`), p); }
function loadRemovalPlan(id) {
  if (!safeId(id)) return null;
  if (removalPlans.has(id)) return removalPlans.get(id);
  const p = readJson(path.join(DIRS.plans, `${id}.json`));
  if (p) removalPlans.set(id, p);
  return p;
}
const fpCache = new Map(); // url → fingerprint, shared across Step 3 runs (most recent 4000)
async function cachedHash(urls, check) {
  const want = [...new Set(urls.filter(Boolean))];
  const todo = want.filter(u => !fpCache.has(u));
  const tmp = new Map();
  await hashUrls(todo, tmp, null, check);
  for (const [u, h] of tmp) { fpCache.set(u, h); if (fpCache.size > 4000) fpCache.delete(fpCache.keys().next().value); }
  return new Map(want.map(u => [u, fpCache.get(u)]));
}

// items: [{ handle, removedSkus: [...] }]  → stores and returns a removal plan
async function buildRemovalPlan({ client, items, send = () => {}, check = () => {} }) {
  const plan = { id: newId('rmplan'), createdAt: new Date().toISOString(), byHandle: {} };
  if (!items.length) { saveRemovalPlan(plan); return plan; }   // nothing to check → don't load the 20 MB feed
  let feed = null;
  const feedWasCached = !!feedCache;
  try { feed = await getFeed(); send({ type: 'progress', done: 0, total: items.length, message: `CFS photos from: ${feed.source}` }); }
  catch (e) { send({ type: 'warn', message: `CFS image feed unavailable (${e.message}) — photos will be matched by alt text / variant photo only` }); }
  let n = 0;
  for (const it of items) {
    check();
    n++;
    send({ type: 'progress', done: n - 1, total: items.length, message: `Checking photos of ${it.handle}…` });
    const d = await gql(client, Q_PRODUCT_BY_HANDLE, { h: it.handle });
    const product = d.productByHandle;
    if (!product) { plan.byHandle[it.handle] = { error: 'Product not found' }; continue; }
    const skuSet = new Set(it.removedSkus || []);
    const removedVariantIds = (product.variants?.nodes || []).filter(v => skuSet.has(v.sku)).map(v => v.id);
    // fingerprints: CFS photos of every variant's CFS product + current Shopify photos
    const byId = feed ? feed.byId : new Map();
    const cfsUrls = [];
    for (const v of product.variants?.nodes || []) {
      const p = core.parseUdSku(v.sku); const rec = p && byId.get(p.cfsId);
      if (rec) cfsUrls.push(rec.mainImage, ...(rec.galleryImages || []));
    }
    const shopPairs = (product.media?.nodes || []).filter(m => m.mediaContentType === 'IMAGE')
      .map(m => [m.id, shopifyThumb(m.image?.url || m.originalSource?.url)]).filter(x => x[1]);
    const hashes = await cachedHash([...cfsUrls, ...shopPairs.map(x => x[1])], check);
    const shopHash = new Map(shopPairs.map(([id, u]) => [id, hashes.get(u)]).filter(x => x[1] && !x[1].error));
    const r = core.planVariantRemoval({ product, removedVariantIds, feedById: byId, cfsHash: hashes, shopHash });
    plan.byHandle[it.handle] = { ...r, removedSkus: [...skuSet] };
  }
  send({ type: 'progress', done: items.length, total: items.length, message: 'Photo check done' });
  saveRemovalPlan(plan);
  // Free the feed's memory again if Step 3 was the one that loaded it (Render has limited memory)
  if (!feedWasCached) feedCache = null;
  return plan;
}

function backupCovers(backupId, productId) {
  if (!safeId(backupId)) return false;
  const meta = readJson(path.join(DIRS.backups, `${backupId}.json`));
  return !!(meta && meta.confirmed && meta.products.some(p => p.productId === productId));
}

// Detach (never delete) photos from a product and remember them for the 7-day clean-up.
async function detachPhotos(client, productId, photos, reasonTag) {
  if (!photos.length) return [];
  const product = await fetchProduct(client, productId);
  const orderBefore = (product?.media?.nodes || []).map(m => m.id);   // for Undo: put the old order back
  const attached = new Set(orderBefore);
  const todo = photos.filter(p => attached.has(p.mediaId));
  todo.orderBefore = orderBefore;
  if (!todo.length) return todo;
  await fileUpdateBatched(client, todo.map(p => ({ id: p.mediaId, referencesToRemove: [productId] })), 'Detaching photos');
  const record = parseRecord(product) || {};
  const now = new Date().toISOString();
  record.detached = [...(record.detached || []), ...todo.map(p => ({ mediaId: p.mediaId, at: now, reason: reasonTag, url: p.url || null }))];
  record.images = (record.images || []).filter(im => !todo.some(t => t.mediaId === im.mediaId));
  await saveRecord(client, productId, record);
  return todo;
}

// Undo for detached photos: re-attach the ones that still exist in Shopify Files,
// put the old photo order back, and take them off the clean-up list.
async function reattachPhotos(client, productId, mediaIds, orderBefore = []) {
  const exist = new Set();
  for (let k = 0; k < mediaIds.length; k += 100) {
    const d = await gql(client, Q_NODES_MEDIA, { ids: mediaIds.slice(k, k + 100) });
    for (const n of d.nodes || []) if (n && n.id) exist.add(n.id);
  }
  const missing = mediaIds.filter(id => !exist.has(id));
  let product = await fetchProduct(client, productId);
  if (!product) throw new Error('Product no longer exists');
  const attached = new Set((product.media?.nodes || []).map(m => m.id));
  const toAttach = mediaIds.filter(id => exist.has(id) && !attached.has(id));
  if (toAttach.length) await fileUpdateBatched(client, toAttach.map(id => ({ id, referencesToAdd: [productId] })), 'Re-attaching photos');
  // old order first, then anything added since
  product = await fetchProduct(client, productId);
  const now = (product.media?.nodes || []).map(m => m.id);
  const ordered = [...orderBefore.filter(id => now.includes(id)), ...now.filter(id => !orderBefore.includes(id))];
  if (ordered.join(',') !== now.join(',')) await reorderTo(client, productId, ordered);
  const record = parseRecord(product) || {};
  if (record.detached) {
    record.detached = record.detached.filter(d => !mediaIds.includes(d.mediaId) || missing.includes(d.mediaId));
    await saveRecord(client, productId, record);
  }
  return { reattached: toAttach.length, alreadyThere: mediaIds.filter(id => attached.has(id)).length, missing };
}

// ════════════════════════════════════════════════════════════════════════════
// Brand import — photos for NEW products, with exactly the same engine as Apply
// ════════════════════════════════════════════════════════════════════════════
// Photos come from the CFS gallery feed (or the backup gallery file — getFeed's normal order).
// CFS products that are in neither get the export file's own photos (extraRecords, built by
// utils/brandImport.exportPhotoRecords); the result says which ones ("photos from export file").
// The 5-photo limit, white-background / non-square filters, alt text = colour, variant photos and the
// picture check are all buildProductPlan / applyOne, unchanged. No backup zip: a new product has no
// photos to lose.
/** Import only: if every CFS photo feed page is down, carry on with the export file's photos alone */
async function feedOrEmpty(extraRecords) {
  try { return await getFeed(); }
  catch (e) {
    if (!extraRecords || !extraRecords.size) throw e;
    console.warn(`  ⚠ Import: CFS photo feed unavailable (${e.message}) — using the photos in the export file`);
    return { byId: new Map(), source: 'photos from the export file (CFS photo feed unavailable)', unavailable: true };
  }
}
function feedWithExtras(feed, extraRecords) {
  const byId = new Map(feed.byId);
  const fromExport = [];
  for (const [id, rec] of extraRecords || []) if (!byId.has(String(id))) { byId.set(String(id), rec); fromExport.push(String(id)); }
  return { feed: { ...feed, byId }, fromExport };
}
function importSession({ skipWhiteBg, skipNonSquare }) {
  return { id: newId('plan'), raw: {}, choices: {}, include: {}, replaceMode: false, cfsHash: {}, shopHash: {},
    skipWhiteBg: !!skipWhiteBg, skipNonSquare: !!skipNonSquare };
}
async function hashFor(session, product, feed, check) {
  const urls = [];
  for (const v of product.variants?.nodes || []) {
    const parsed = core.parseUdSku(v.sku); const rec = parsed && feed.byId.get(parsed.cfsId);
    if (rec) for (const u of [rec.mainImage, ...(rec.galleryImages || [])]) if (u && !session.cfsHash[u]) urls.push(u);
  }
  if (!urls.length) return;
  const tmp = new Map(); await hashUrls(urls, tmp, null, check);
  for (const [u, h] of tmp) session.cfsHash[u] = h;
}
/**
 * Dry run for a product that doesn't exist yet.
 *   draft: { handle, title, options: [{name, values}], variants: [{ sku, title, selectedOptions }] }
 * Returns { plan, fromExport, feedSource }
 */
async function importPhotoPlan({ draft, extraRecords, skipWhiteBg, skipNonSquare, check }) {
  const base = await feedOrEmpty(extraRecords);
  const { feed, fromExport } = feedWithExtras(base, extraRecords);
  const id = `new:${draft.handle}`;
  const product = { id, handle: draft.handle, title: draft.title, status: 'DRAFT', featuredMedia: null, media: { nodes: [] },
    options: draft.options.map((o, i) => ({ name: o.name, position: i + 1, values: o.values })),
    variants: { nodes: draft.variants.map((v, i) => ({ id: `${id}:${i}`, sku: v.sku, title: v.title, position: i + 1, selectedOptions: v.selectedOptions, media: { nodes: [] } })) },
    metafield: null };
  const session = importSession({ skipWhiteBg, skipNonSquare });
  session.raw[id] = product;
  await hashFor(session, product, feed, check);
  return { plan: planFor(session, id, feed), fromExport, feedSource: base.source };
}
/** Live: run Apply's applyOne for a product that was just created (no photos yet). */
async function importPhotoApply({ client, productId, extraRecords, skipWhiteBg, skipNonSquare, jobId, send = () => {} }) {
  const base = await feedOrEmpty(extraRecords);
  const { feed, fromExport } = feedWithExtras(base, extraRecords);
  const product = await fetchProduct(client, productId);
  if (!product) throw new Error('Product not found after creating it');
  const session = importSession({ skipWhiteBg, skipNonSquare });
  session.raw[productId] = product;
  await hashFor(session, product, feed);
  const job = { id: jobId || newId('job'), backupId: null };
  const result = await applyOne({ client, session, feed, pid: productId, job, backup: { snapshot: snapshotOf(product) }, send });
  return { ...result, fromExport, feedSource: base.source };
}

router.helpers = { graphqlClient, gql, openSse, startRun, stopCheck, endRun, buildRemovalPlan, loadRemovalPlan, backupCovers, detachPhotos, reattachPhotos,
  isBusy: () => activeRun, importPhotoPlan, importPhotoApply };
router._visualFingerprint = visualFingerprint;
router._getFeed = getFeed;                     // exposed for tests // exposed for tests
module.exports = router;
