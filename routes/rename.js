/**
 * SEO renaming   (mounted at /api/rename)
 *
 *   GET  /book                      saved name list
 *   POST /book        multipart     upload the team's Excel / CSV (replaces the list)
 *   POST /scan        (SSE)         read-only: what still uses an old name, with the proposed new text
 *   POST /apply       (SSE)         { products:[{id, updatedAt, edits}], collections:[{id}], dryRun }
 *   POST /undo        (SSE)         { entries } from an undo file, or { id } of a run kept on the server
 *   GET  /runs/:id                  undo file of a run
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const XLSX = require('xlsx');
const { _shared: S } = require('./brandsync');
const N = require('../utils/rename/nameBook');
const P = require('../utils/rename/productSheet');
const store = require('../utils/rename/store');
const { getWriter } = require('../utils/rename/writers');
const { logRunError } = require('../utils/shopifyGql');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } });
const DIR = path.join(__dirname, '../uploads/rename-undo');
const runFile = id => (/^rename-\d{14}$/.test(String(id)) ? path.join(DIR, `${id}.json`) : null);
let busy = false;   // one apply / undo at a time

const summary = b => ({ rules: b.names || b.rules, products: Object.keys(b.products || {}).length, collections: (b.collections || []).length, useSheetText: !!b.useSheetText });

router.get('/book', async (req, res) => {
  try { res.json({ ...summary(await store.loadBook(S.gql, S.graphqlClient())), writer: getWriter().id }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

router.post('/book', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) throw new Error('No file');
    const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
    const sheet = P.isProductSheet(rows) ? P.parseProductSheet(rows) : { ...N.parseRows(rows), products: {}, collections: [] };
    if (sheet.problems.length) return res.status(400).json({ error: sheet.problems.join('\n') });
    if (!sheet.rules.length && !Object.keys(sheet.products).length) throw new Error('The sheet has no names');
    const client = S.graphqlClient();
    // sheets arrive one range at a time, so they add to the list unless "replace" is ticked
    const old = req.body?.replace === 'true' ? { names: [], rules: [], products: {}, collections: [] } : await store.loadBook(S.gql, client);
    const key = r => `${N.norm(r.vendor)}|${N.norm(r.from)}|${N.norm(r.productType)}`;
    const byKey = new Map(old.names.map(r => [key(r), r]));
    for (const r of sheet.rules) byKey.set(key(r), byKey.has(key(r)) ? N.carry(byKey.get(key(r)), r) : r);
    const rules = [...byKey.values()];
    const clashes = N.checkRules(rules);
    if (clashes.length) return res.status(400).json({ error: `Clashes with the saved list:\n${clashes.join('\n')}` });
    const named = new Map((old.collections || []).map(c => [N.norm(c.from), c]));
    for (const c of sheet.collections || []) named.set(N.norm(c.from), c);
    // a sheet that brings its own names for every product is used as it is
    const book = { rules, products: { ...old.products, ...sheet.products }, collections: [...named.values()], useSheetText: req.body?.useSheetText === 'true' || !!sheet.ownText || !!old.useSheetText };
    await store.saveBook(S.gql, client, book);
    // tell staff what this file changed: a second upload of the same file says so
    res.json({ ...summary(book), upload: { ...P.compare(old, sheet), collections: (sheet.collections || []).length } });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Edit or remove one saved name. Only the list changes here; step 2 and 3 change the store.
router.post('/book/name', async (req, res) => {
  try {
    const client = S.graphqlClient();
    const old = await store.loadBook(S.gql, client);
    const book = N.editBook({ rules: old.names, products: old.products, collections: old.collections, useSheetText: old.useSheetText }, req.body || {}, req.body?.to ?? null);
    await store.saveBook(S.gql, client, book);
    res.json(summary(book));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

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

router.post('/scan', async (req, res) => {
  const { send, end } = sse(res);
  try {
    const client = S.graphqlClient();
    const book = await store.loadBook(S.gql, client);
    if (!book.rules.length && !Object.keys(book.products).length) throw new Error('Upload the name list first');
    send({ type: 'done', ...(await store.scan(S.gql, client, book, getWriter(), message => send({ type: 'status', message }), { wholeStore: req.body?.wholeStore === true })) });
  } catch (e) { logRunError('rename: scan', {}, e); send({ type: 'error', message: e.message }); }
  end();
});

router.post('/apply', async (req, res) => {
  const { products = [], collections = [] } = req.body || {};
  const dryRun = req.body?.dryRun !== false;
  if (!products.length && !collections.length) return res.status(400).json({ error: 'Nothing selected' });
  if (!dryRun && busy) return res.status(409).json({ error: 'Another rename is running' });
  if (!dryRun) busy = true;
  const { send, end } = sse(res);
  const id = `rename-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`;
  const entries = [];
  const onBefore = e => {
    entries.push(e);
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(runFile(id), JSON.stringify({ id, store: process.env.SHOPIFY_STORE, entries }));
    send({ type: 'undo-entry', entry: e });   // the browser keeps a copy: Render's disk is wiped on restart
  };
  try {
    const client = S.graphqlClient();
    const book = await store.loadBook(S.gql, client);
    const writer = getWriter();
    // collections after products, so a failed run leaves the collection name pointing at unrenamed products
    const jobs = [...products.map(it => () => store.applyProduct(S.gql, client, it, book, writer, { dryRun, onBefore })),
      ...collections.map(it => () => store.applyCollection(S.gql, client, it, book, { dryRun, onBefore }))];
    for (let i = 0; i < jobs.length; i++) {
      let row;
      try { row = await jobs[i](); }
      catch (e) { logRunError('rename: apply', {}, e); row = { status: 'error', message: e.message }; }
      send({ type: 'progress', done: i + 1, total: jobs.length, row });
    }
    if (entries.length) S.clearStoreCache();
    send({ type: 'done', dryRun, undoId: entries.length ? id : null });
  } catch (e) { logRunError('rename: apply', {}, e); send({ type: 'error', message: e.message }); }
  finally { if (!dryRun) busy = false; }
  end();
});

router.post('/undo', async (req, res) => {
  let entries = req.body?.entries;
  if (!entries && runFile(req.body?.id)) { try { entries = JSON.parse(fs.readFileSync(runFile(req.body.id), 'utf8')).entries; } catch (_) { /* reported below */ } }
  if (!Array.isArray(entries) || !entries.length) return res.status(400).json({ error: 'No undo record found' });
  if (req.body?.store && req.body.store !== process.env.SHOPIFY_STORE) return res.status(400).json({ error: `This undo file is for another store (${req.body.store})` });
  if (busy) return res.status(409).json({ error: 'Another rename is running' });
  busy = true;
  const { send, end } = sse(res);
  try {
    const client = S.graphqlClient();
    for (let i = entries.length - 1, n = 1; i >= 0; i--, n++) {
      let row;
      try { row = { status: 'undone', message: await store.undoEntry(S.gql, client, entries[i]) }; }
      catch (e) { row = { status: 'error', message: `${e.message} · ${entries[i]?.before?.title}` }; }
      send({ type: 'progress', done: n, total: entries.length, row });
    }
    S.clearStoreCache();
    send({ type: 'done' });
  } catch (e) { send({ type: 'error', message: e.message }); }
  finally { busy = false; }
  end();
});

module.exports = router;
