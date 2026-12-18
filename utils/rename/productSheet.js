/**
 * The team's per-product sheet: Product Id, Brand, Range, Product Name, Shopify SKU, Shopify Name, Shopify Name vShortDesc.
 *   products: the new title / description for each CFS product id
 *   rules:    the name changes read from old vs new title (Milan → Rio, Cadiz → Combe), used for FUTURE products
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

const isProductSheet = rows => !!rows[0] && 'Shopify Name' in rows[0] && ('Product Id' in rows[0] || 'Shopify SKU' in rows[0]);

function parseProductSheet(rows) {
  const products = {}, rules = new Map(), problems = [];
  const cell = (r, k) => String(r[k] ?? '').trim();
  rows.forEach((r, n) => {
    const cfsId = cell(r, 'Product Id') || (cell(r, 'Shopify SKU').match(/^UD-(\d+)/i) || [])[1];
    const from = cell(r, 'Product Name'), title = cell(r, 'Shopify Name');
    if (!title) return;   // not renamed
    if (!/^\d+$/.test(String(cfsId || ''))) return problems.push(`Row ${n + 2}: no Product Id`);
    products[cfsId] = { title, description: cell(r, 'Shopify Name vShortDesc') };
    const vendor = N.storeVendor(cell(r, 'Brand'));
    for (const run of changedRuns(from, title)) {
      const range = N.has(cell(r, 'Range'), run.from);
      const key = `${N.norm(vendor)}|${N.norm(run.from)}`, old = rules.get(key);
      if (old && N.norm(old.to) !== N.norm(run.to)) { problems.push(`Row ${n + 2}: "${run.from}" becomes "${run.to}" here but "${old.to}" elsewhere`); continue; }
      // a name that is not the range (a chair inside a dining set) is only renamed on that kind of product
      const kind = !range && /\bchairs?\b/i.test(run.after) ? 'chair' : '';
      if (!old) rules.set(key, { type: range ? 'range' : 'model', from: run.from, to: run.to, vendor, productType: kind });
    }
  });
  return { products, rules: [...rules.values()], problems: [...problems, ...N.checkRules([...rules.values()])] };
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
