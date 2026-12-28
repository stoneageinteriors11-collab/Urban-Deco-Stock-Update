/**
 * Scheduled catalog update for Urban Deco   (mounted at /api/catalog)
 *
 *   POST /scheduled-update   { dryRun }   run right after the stock sync (secured with CRON_SECRET)
 *   GET  /download-log                    the last run as CSV
 *
 * It only calls the pages' own routes, in the same order staff click them, so nothing is done twice in two ways:
 *   1. Remove  → /api/stock/compare-api (Step 3 compare) → /api/shopify/set-draft
 *                A product whose every live variant is orphaned / CFS-inactive is set to DRAFT (never deleted).
 *                Products with some good variants left are only listed. More than MAX_DRAFT in one run → nothing is done.
 *   2. Import  → /api/brand-import  load → plan → collections → create → activate → publish the collections made now
 *                Only products with photos are set Active (the activate route refuses a product with none).
 *
 * dryRun (default true) changes nothing: the compare, plan and create dry runs are run and reported.
 */
const express = require('express');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

const router = express.Router();
const LOG_FILE = path.join(__dirname, '../uploads/latest-catalog-log.json');
const MAX_DRAFT = () => Number(process.env.CATALOG_MAX_DRAFT) || 20;       // products set to Draft in one run
const MAX_CREATE = () => Number(process.env.CATALOG_MAX_CREATE) || 60;     // products created in one run (the rest next run)
const UD_BRAND_ID = () => Number(process.env.URBAN_DECO_BRAND_ID) || 215;  // CFS brand id of Urban Deco (Humz)
const REMOVABLE = new Set(['orphaned', 'cfs-inactive']);
const { _shared: S } = require('./brandsync');
const nameStore = require('../utils/rename/store');

const esc = t => String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** New names that still look un-renamed: "Humz …", or an old range name from the name book that is still in the title */
function findUnrenamed(items, names = []) {
  const out = [];
  for (const it of items) {
    const t = String(it.title || '');
    let why = '';
    if (/\bhumz\b/i.test(t)) why = 'still has "Humz" in the name';
    else for (const n of names) {
      if (!n.from || !n.to || n.from.length < 4) continue;
      if (new RegExp(`(^|[^a-z0-9])${esc(n.from)}([^a-z0-9]|$)`, 'i').test(t) && !new RegExp(esc(n.to), 'i').test(t)) { why = `still has the old name "${n.from}" (should be "${n.to}")`; break; }
    }
    if (why) out.push({ kind: it.kind, title: t, why });
  }
  return out;
}

let running = false;
let latest = null;

/** POST that returns JSON */
async function postJson(base, p, body, secret) {
  const r = await axios.post(base + p, body, { timeout: 0, maxContentLength: Infinity, maxBodyLength: Infinity, headers: { 'x-cron-secret': secret || '' } });
  return r.data;
}

/** POST to one of the pages' SSE routes; every event goes to onEvent, the last "done" / "error" event is returned */
async function postSse(base, p, body, secret, onEvent = () => {}) {
  const res = await axios.post(base + p, body, { responseType: 'stream', timeout: 0, headers: { 'x-cron-secret': secret || '' } });
  let last = null;
  await new Promise((resolve, reject) => {
    let buf = '';
    res.data.on('data', chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const line = block.split('\n').find(l => l.startsWith('data: '));
        if (!line) continue;
        let ev; try { ev = JSON.parse(line.slice(6)); } catch (_) { continue; }
        if (ev.type === 'done' || ev.type === 'error') last = ev;
        onEvent(ev);
      }
    });
    res.data.on('end', resolve);
    res.data.on('error', reject);
  });
  if (!last) throw new Error(`${p} ended without a result`);
  if (last.type === 'error') throw new Error(last.message || `${p} failed`);
  return last;
}

/** Products whose every live variant is orphaned / CFS-inactive can be drafted; others are only listed */
function pickRemovals(results) {
  const byHandle = new Map();
  for (const r of results || []) {
    if (!r.handle) continue;
    if (!byHandle.has(r.handle)) byHandle.set(r.handle, []);
    byHandle.get(r.handle).push(r);
  }
  const draft = [], partial = [];
  for (const [handle, vs] of byHandle) {
    const live = vs.filter(v => v.matchStatus !== 'draft');
    const bad = live.filter(v => REMOVABLE.has(v.matchStatus));
    if (!bad.length) continue;
    if (bad.length === live.length) draft.push({ handle, title: vs[0].title || handle, variants: vs, kinds: [...new Set(bad.map(v => v.matchStatus))] });
    else partial.push({ handle, title: vs[0].title || handle, badVariants: bad.length, liveVariants: live.length });
  }
  return { draft, partial };
}

async function removeJob(base, secret, dryRun) {
  const out = { ran: true, drafted: 0, failed: 0, wouldDraft: 0, partial: [], skippedReason: '', products: [] };
  const cmp = await postJson(base, '/api/stock/compare-api', {}, secret);
  if (!cmp?.success) throw new Error(cmp?.error || 'The comparison did not finish');
  if (!(cmp.cfsProductIds || []).length) { out.skippedReason = 'CFS returned no products, so nothing was changed'; return out; }
  const { draft, partial } = pickRemovals(cmp.results);
  out.partial = partial;
  out.found = draft.length;
  if (!draft.length) return out;
  if (draft.length > MAX_DRAFT()) {
    out.skippedReason = `${draft.length} products would be set to Draft, more than the limit of ${MAX_DRAFT()} — nothing was changed. Check CFS, then run Step 3 by hand.`;
    out.products = draft.map(d => ({ handle: d.handle, title: d.title, kinds: d.kinds, status: 'held_back' }));
    return out;
  }
  const variants = draft.flatMap(d => d.variants.filter(v => REMOVABLE.has(v.matchStatus)));
  const r = await postJson(base, '/api/shopify/set-draft', { variants, dryRun, brandId: null }, secret);
  out.drafted = r.drafted || 0; out.failed = r.failed || 0;
  out.wouldDraft = dryRun ? draft.length : 0;
  out.undoId = r.undoId || null;
  out.products = draft.map(d => ({ handle: d.handle, title: d.title, kinds: d.kinds, status: dryRun ? 'dry_run' : (r.log || []).find(l => l.handle === d.handle)?.status || 'unknown' }));
  return out;
}

async function importJob(base, secret, dryRun) {
  const out = { ran: true, planned: 0, toCreate: 0, collections: { created: 0 }, created: 0, photoProblems: 0, activated: 0, published: 0, failed: 0, skipped: 0, notes: [], products: [], unrenamed: [] };
  const brandId = UD_BRAND_ID();
  const loaded = await postSse(base, '/api/brand-import/load', { brandId }, secret);
  const sessionId = loaded.sessionId;
  if (!loaded.brand?.setUp) throw new Error(`Brand ${brandId} is not set up in Import new brand, so it cannot run on its own`);
  const planned = await postSse(base, '/api/brand-import/plan', { sessionId }, secret);
  if (planned.stockProblem) throw new Error(`CFS stock feed problem: ${planned.stockProblem}`);
  out.planned = planned.rows.length;
  const left = planned.rows.filter(r => ['ready', 'no-colour'].includes(r.status));
  const check = planned.rows.filter(r => r.status === 'needs-check').length;
  if (check) out.notes.push(`${check} product(s) need a person to check them and were not created`);
  out.toCreate = left.length;
  if (!left.length) return out;
  const handles = left.map(r => r.handle).slice(0, MAX_CREATE());
  if (left.length > handles.length) out.notes.push(`${left.length - handles.length} more product(s) wait for the next run (limit ${MAX_CREATE()} per run)`);

  // collections first, like the page (products made afterwards join the manual ones)
  const keys = (planned.collections || []).filter(c => c.ticked && c.status !== 'created').map(c => c.key);
  const madeCollections = [], madeNames = [];
  if (keys.length) {
    await postSse(base, '/api/brand-import/collections', { sessionId, keys, overrides: {}, dryRun }, secret, ev => {
      if (ev.type === 'collection') {
        if (ev.status === 'error') out.failed++;
        else if (ev.collectionId) { madeCollections.push(ev.collectionId); out.collections.created++; madeNames.push({ kind: 'collection', title: ev.title }); }
        else if (dryRun && ev.status === 'dry_run') out.collections.created++;
      }
    });
  }

  const madeProducts = [];
  await postSse(base, '/api/brand-import/create', { sessionId, handles, dryRun, parallel: 5, skipWhiteBg: true, skipNonSquare: true }, secret, ev => {
    if (ev.type !== 'product') return;
    out.products.push({ handle: ev.handle, title: ev.title, status: ev.status, message: ev.message });
    if (ev.title && /^(created|created_photo_problem|dry_run)$/.test(ev.status)) madeNames.push({ kind: 'product', title: ev.title });
    if (ev.status === 'created') { out.created++; if (ev.productId) madeProducts.push(ev.productId); }
    else if (ev.status === 'created_photo_problem') { out.created++; out.photoProblems++; }
    else if (ev.status === 'dry_run') out.created++;
    else if (ev.status === 'skipped') out.skipped++;
    else if (ev.status === 'error') out.failed++;
  });
  // a name that still looks un-renamed is reported (the book is read again, so what the run really used is checked)
  try { out.unrenamed = findUnrenamed(madeNames, (await nameStore.loadBook(S.gql, S.graphqlClient())).names); }
  catch (e) { out.notes.push(`Could not check the new names against the name book: ${e.message}`); }
  if (out.unrenamed.length) out.notes.push(`${out.unrenamed.length} new name(s) look un-renamed — see the log`);
  if (dryRun) return out;

  if (madeProducts.length) {   // only products whose photos are fine; the route also refuses a product with no photos
    await postSse(base, '/api/brand-import/activate', { productIds: madeProducts, dryRun: false }, secret, ev => {
      if (ev.type !== 'product') return;
      if (ev.status === 'ok') out.activated++;
      else if (ev.status === 'error') out.failed++;
      else out.notes.push(`${ev.title || ev.handle || ev.productId}: ${ev.message}`);
    });
  }
  if (madeCollections.length) {   // only the collections made in this run
    await postSse(base, '/api/brand-import/publish-collections', { collectionIds: madeCollections, dryRun: false }, secret, ev => {
      if (ev.type !== 'collection') return;
      if (ev.status === 'ok') out.published++;
      else if (ev.status === 'error') out.failed++;
    });
  }
  return out;
}

router.post('/scheduled-update', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret || !require('../utils/session').safeEqual(req.headers['x-cron-secret'], secret)) return res.status(401).json({ error: 'Unauthorised' });
  if (running) return res.status(409).json({ error: 'A catalog update is already running' });
  running = true;
  const dryRun = req.body?.dryRun !== false && req.body?.dryRun !== 'false';
  const base = process.env.CATALOG_BASE_URL || `http://127.0.0.1:${req.socket.localPort}`;
  const result = { startedAt: new Date().toISOString(), dryRun, remove: null, import: null };
  console.log(`[catalog-update] starting (dryRun=${dryRun})`);
  try {
    try { result.remove = await removeJob(base, secret, dryRun); }
    catch (e) { result.remove = { ran: false, error: e.message }; console.error('[catalog-update] remove failed:', e.message); }
    try { result.import = await importJob(base, secret, dryRun); }
    catch (e) { result.import = { ran: false, error: e.message }; console.error('[catalog-update] import failed:', e.message); }
  } finally { running = false; }
  result.finishedAt = new Date().toISOString();
  latest = result;
  try { fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true }); fs.writeFileSync(LOG_FILE, JSON.stringify(result), 'utf8'); } catch (e) { console.warn('[catalog-update] could not save the log:', e.message); }
  console.log('[catalog-update] done');
  res.json(result);
});

const csvCell = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
router.get('/download-log', (req, res) => {
  if (!latest) { try { latest = JSON.parse(fs.readFileSync(LOG_FILE, 'utf8')); } catch (_) { /* none yet */ } }
  if (!latest) return res.status(404).json({ error: 'No catalog update has run yet' });
  const rows = [['step', 'handle', 'title', 'status', 'message']];
  for (const p of latest.remove?.products || []) rows.push(['remove', p.handle, p.title, p.status, (p.kinds || []).join(' + ')]);
  for (const p of latest.remove?.partial || []) rows.push(['remove', p.handle, p.title, 'left_for_staff', `${p.badVariants} of ${p.liveVariants} live variants missing in CFS`]);
  for (const p of latest.import?.products || []) rows.push(['import', p.handle, p.title, p.status, p.message]);
  for (const u of latest.import?.unrenamed || []) rows.push(['import', '', u.title, 'check_name', `${u.kind}: ${u.why}`]);
  for (const n of latest.import?.notes || []) rows.push(['import', '', '', 'note', n]);
  if (latest.remove?.skippedReason) rows.push(['remove', '', '', 'not_run', latest.remove.skippedReason]);
  if (latest.remove?.error) rows.push(['remove', '', '', 'error', latest.remove.error]);
  if (latest.import?.error) rows.push(['import', '', '', 'error', latest.import.error]);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="catalog-update-${(latest.startedAt || '').slice(0, 16).replace(/[:T]/g, '-')}.csv"`);
  res.send('\ufeff' + rows.map(r => r.map(csvCell).join(',')).join('\n'));
});

module.exports = router;
module.exports._pickRemovals = pickRemovals;
module.exports._findUnrenamed = findUnrenamed;
