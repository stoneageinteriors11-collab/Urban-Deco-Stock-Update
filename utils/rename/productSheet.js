/**
 * The team's per-product sheet. Two layouts are read:
 *   first sample: Product Id, Brand, Range, Product Name, Shopify SKU, Shopify Name, Shopify Name vShortDesc
 *   pilot batch:  Product Id, Range Name, Product Name, Shopify SKU, UDUK Name, UDUK vShortDesc, UDUK Range Name,
 *                 UDUK tDescription, UDUK tMetaTitle, UDUK vMetaDescription (no Brand column: it is Humz = Urban Deco)
 *   products:    the new title / description for each CFS product id
 *   rules:       the name changes (Milan → Rio, Cadiz → Combe), used for FUTURE products
 *   collections: the new range name with its description and SEO text, for the old collection of that range
 */
const N = require('./nameBook');

const words = s => String(s).trim().split(/\s+/);
/** Word-level difference → [{ from, to, after }] for each replaced run */
function changedRuns(a, b) {
  const x = words(a), y = words(b), L = Array.from({ length: x.length + 1 }, () => new Array(y.length + 1).fill(0));
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const runs = [];
  let i = 0, j = 0, from = [], to = [];
  const flush = () => { if (from.length && to.length) runs.push({ from: from.join(' '), to: to.join(' '), after: x.slice(i).join(' ') }); from = []; to = []; };
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) { flush(); i++; j++; } else if (j >= y.length || (i < x.length && L[i + 1][j] >= L[i][j + 1])) from.push(x[i++]); else to.push(y[j++]);
  }
  flush();
  return runs;
}

const isProductSheet = rows => !!rows[0] && ('Shopify Name' in rows[0] || 'UDUK Name' in rows[0]) && ('Product Id' in rows[0] || 'Shopify SKU' in rows[0]);

const pick = (r, names) => { const k = names.find(n => n in r); return k ? String(r[k] ?? '').trim() : ''; };
// a name is capitalised plain words ("Deepwood Lodge"), never a size, a number or a feature
const isName = s => /^[A-Z][A-Za-z'’]*( [A-Z][A-Za-z'’]*)*$/.test(s);

/** "Humz Milan White Marble" → "Abbey Court White Marble": the part that differs, found from the end ("Milan" → "Abbey Court") */
function rangeRule(oldRange, newRange) {
  const a = words(String(oldRange).replace(/^humz\s+/i, '')), b = words(newRange);
  while (a.length && b.length && a[a.length - 1].toLowerCase() === b[b.length - 1].toLowerCase()) { a.pop(); b.pop(); }
  return a.length && b.length && isName(a.join(' ')) && isName(b.join(' ')) ? { from: a.join(' '), to: b.join(' ') } : null;
}

function parseProductSheet(rows) {
  const products = {}, rules = new Map(), problems = [], collections = new Map(), conflicts = new Map();
  const cell = (r, k) => String(r[k] ?? '').trim();
  const key = (vendor, from, kind) => `${N.norm(vendor)}|${N.norm(from)}|${kind}`;
  const vendorOf = r => N.storeVendor(pick(r, ['Brand']) || 'Humz');
  const strict = rows.length > 0 && 'UDUK Name' in rows[0];   // the pilot layout: only real names count, not sizes or wording
  const runsOf = r => changedRuns(cell(r, 'Product Name'), pick(r, ['Shopify Name', 'UDUK Name']))
    .filter(run => !strict || (isName(run.from) && isName(run.to)));

  // pass 1: a range name rule counts only when the products of that range really carry the new word
  // ("Humz Swivel Chairs" → "Rotation Chairs" renames a collection, never the word Swivel in every title)
  const confirmed = new Set();
  for (const r of rows) {
    const oldRange = pick(r, ['Range', 'Range Name']);
    for (const run of runsOf(r)) if (N.has(oldRange, run.from)) confirmed.add(`${N.norm(vendorOf(r))}|${N.norm(run.from)}|${N.norm(run.to)}`);
  }
  for (const r of rows) {
    const oldRange = pick(r, ['Range', 'Range Name']), newRange = pick(r, ['UDUK Range Name']);
    if (!oldRange || !newRange) continue;
    if (!collections.has(N.norm(oldRange))) collections.set(N.norm(oldRange), { from: oldRange, to: newRange, descriptionHtml: pick(r, ['UDUK tDescription']), seoTitle: pick(r, ['UDUK tMetaTitle']), seoDescription: pick(r, ['UDUK vMetaDescription']) });
    const rule = rangeRule(oldRange, newRange), vendor = vendorOf(r);
    if (rule && confirmed.has(`${N.norm(vendor)}|${N.norm(rule.from)}|${N.norm(rule.to)}`) && !rules.has(key(vendor, rule.from, ''))) rules.set(key(vendor, rule.from, ''), { type: 'range', ...rule, vendor, productType: '' });
  }

  // pass 2: the product names
  let withTitle = 0;
  rows.forEach((r, n) => {
    const cfsId = cell(r, 'Product Id') || (cell(r, 'Shopify SKU').match(/^UD-(\d+)/i) || [])[1];
    const title = pick(r, ['Shopify Name', 'UDUK Name']);
    if (!title) return;   // not renamed
    if (!/^\d+$/.test(String(cfsId || ''))) return problems.push(`Row ${n + 2}: no Product Id`);
    withTitle++;
    products[cfsId] = { title, description: pick(r, ['Shopify Name vShortDesc', 'UDUK vShortDesc']) };
    const vendor = vendorOf(r), oldRange = pick(r, ['Range', 'Range Name']);
    for (const run of runsOf(r)) {
      const range = N.has(oldRange, run.from);
      // a name that is not the range (a chair inside a dining set) is only renamed on that kind of product
      const kind = !range && /\bchairs?\b/i.test(run.after) ? 'chair' : '';
      const k = key(vendor, run.from, kind), old = rules.get(k);
      if (!kind && range && rules.has(key(vendor, run.from, ''))) continue;   // the range rule covers it
      if (old && N.norm(old.to) !== N.norm(run.to)) {
        const c = conflicts.get(`${run.from}|${run.to}|${old.to}`) || { run, old, rows: [] };
        c.rows.push(n + 2); conflicts.set(`${run.from}|${run.to}|${old.to}`, c);
        continue;
      }
      if (!old) rules.set(k, { type: range ? 'range' : 'model', from: run.from, to: run.to, vendor, productType: kind });
    }
  });
  for (const { run, old, rows: at } of conflicts.values()) problems.push(`"${run.from}" becomes "${run.to}" in row${at.length > 1 ? 's' : ''} ${at.slice(0, 6).join(', ')}${at.length > 6 ? ` and ${at.length - 6} more` : ''}, but "${old.to}" elsewhere`);
  const list = [...rules.values()];
  return { products, rules: list, collections: [...collections.values()], ownText: withTitle > 0 && strict, problems: [...problems, ...N.checkRules(list)] };
}

/** What an upload adds to the saved list: entries that are new, changed, or already there */
function compare(old, sheet) {
  const out = { total: 0, added: 0, changed: 0, same: 0 };
  const count = (before, now) => { out.total++; out[before === undefined ? 'added' : before === now ? 'same' : 'changed']++; };
  const rows = Object.entries(sheet.products);
  if (rows.length) for (const [id, row] of rows) count(old.products?.[id] && JSON.stringify(old.products[id]), JSON.stringify(row));
  else for (const r of sheet.rules) count((old.rules || []).find(o => N.norm(o.from) === N.norm(r.from) && N.norm(o.vendor) === N.norm(r.vendor))?.to, r.to);
  return { ...out, unit: rows.length ? 'product' : 'name' };
}

module.exports = { isProductSheet, parseProductSheet, changedRuns, compare };
