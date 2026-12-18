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
const store = require('../utils/rename/store');
const { getWriter } = require('../utils/rename/writers');
const { logRunError } = require('../utils/shopifyGql');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } });
const DIR = path.join(__dirname, '../uploads/rename-undo');
const runFile = id => (/^rename-\d{14}$/.test(String(id)) ? path.join(DIR, `${id}.json`) : null);
let busy = false;   // one apply / undo at a time

router.get('/book', async (req, res) => {
  try { res.json({ rules: (await store.loadBook(S.gql, S.graphqlClient())).rules, writer: getWriter().id }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

router.post('/book', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) throw new Error('No file');
    const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
    const { rules, problems } = N.parseRows(XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' }));
    if (problems.length) return res.status(400).json({ error: problems.join('\n') });
    if (!rules.length) throw new Error('The sheet has no names');
    await store.saveBook(S.gql, S.graphqlClient(), rules);
    res.json({ rules });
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
    const { rules } = await store.loadBook(S.gql, client);
    if (!rules.length) throw new Error('Upload the name list first');
    send({ type: 'done', ...(await store.scan(S.gql, client, rules, getWriter(), message => send({ type: 'status', message }))) });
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
    const { rules } = await store.loadBook(S.gql, client);
    const writer = getWriter();
    // collections after products, so a failed run leaves the collection name pointing at unrenamed products
    const jobs = [...products.map(it => () => store.applyProduct(S.gql, client, it, rules, writer, { dryRun, onBefore })),
      ...collections.map(it => () => store.applyCollection(S.gql, client, it, rules, { dryRun, onBefore }))];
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
