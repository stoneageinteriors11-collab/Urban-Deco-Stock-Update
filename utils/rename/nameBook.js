/**
 * The "name book": old name → new name, from the team's Excel. Pure logic.
 *   rule: { type: 'range'|'model', from, to, vendor?, productType? }
 *   range = a collection name (Milan → Monaco): products and the collection
 *   model = one product name inside a category (Diego chair): every colour, now and later
 */
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const norm = s => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
// CFS calls Urban Deco's own brand "Humz"; in the store it is "Urban Deco"
const storeVendor = v => (norm(v) === 'humz' ? 'Urban Deco' : String(v || '').trim());
/** Whole word only: "Milan" never matches "Milano" */
const wordRe = (name, flags = 'gi') => new RegExp(`(?<![A-Za-z0-9])${esc(name).replace(/ +/g, '[ \\-]+')}(?![A-Za-z0-9])`, flags);
const has = (text, name) => wordRe(name, 'i').test(String(text || ''));

// Column headings are matched loosely because the team's sheet is not fixed yet
const COLUMNS = {
  from: /^(old|current|existing|cfs|from)\b|^(name|product name|collection name)$/i,
  to: /^(new|to|rename|renamed|changed|ud)\b/i,
  type: /^(type|kind|level)$/i,
  vendor: /^(brand|vendor|supplier)$/i,
  productType: /^(category|product type)$/i,
};

/** Sheet rows (objects keyed by heading) → { rules, problems } */
function parseRows(rows) {
  const heads = [...new Set(rows.flatMap(r => Object.keys(r)))];
  const col = {};
  for (const [key, re] of Object.entries(COLUMNS)) col[key] = heads.find(h => re.test(h.trim()) && !Object.values(col).includes(h));
  if (!col.from || !col.to) return { rules: [], problems: [`The sheet needs an "Old name" and a "New name" column. Found: ${heads.join(', ') || 'nothing'}`] };
  const rules = [];
  const cell = (r, k) => String((col[k] && r[col[k]]) ?? '').trim();
  for (const r of rows) {
    const from = cell(r, 'from'), to = cell(r, 'to');
    if (!from && !to) continue;
    rules.push({ type: /model|product|item/i.test(cell(r, 'type')) ? 'model' : 'range', from, to, vendor: cell(r, 'vendor'), productType: cell(r, 'productType') });
  }
  return { rules, problems: checkRules(rules) };
}

const overlaps = (a, b) => !a || !b || norm(a) === norm(b);

function checkRules(rules) {
  const problems = [];
  rules.forEach((r, i) => {
    const at = `Row ${i + 2} (${r.from || '?'} → ${r.to || '?'})`;
    if (!r.from || !r.to) return problems.push(`${at}: old and new name are both needed`);
    if (has(r.to, r.from)) problems.push(`${at}: the new name still contains the old one`);
    rules.forEach((o, j) => {
      if (i === j || !overlaps(r.vendor, o.vendor)) return;
      if (j < i && norm(o.from) === norm(r.from) && norm(r.productType) === norm(o.productType)) problems.push(`${at}: "${r.from}" is listed twice`);
      if (o.from && has(r.to, o.from)) problems.push(`${at}: the new name "${r.to}" is itself being renamed`);
      if (j < i && norm(o.to) === norm(r.to) && norm(o.from) !== norm(r.from)) problems.push(`${at}: two names would both become "${r.to}"`);
    });
  });
  return problems;
}

/** Rules that apply to a product ({ title, vendor, productType, tags }). Longest old name first. */
function rulesFor(product, rules) {
  return rules.filter(r => {
    if (r.vendor && norm(storeVendor(r.vendor)) !== norm(storeVendor(product.vendor))) return false;
    if (r.productType && !norm(`${product.productType} ${product.title}`).includes(norm(r.productType))) return false;
    if (has(product.title, r.from)) return true;
    // range: also products that only carry the CFS range as a tag ("Urban Deco Milan")
    return r.type === 'range' && (product.tags || []).some(t => has(t, r.from));
  }).sort((a, b) => (b.productType ? 1 : 0) - (a.productType ? 1 : 0) || b.from.length - a.from.length);   // a rule for one kind of product comes first
}

// keep the case of what was there: MILAN → MONACO, milan → monaco
const sameCase = (found, to) => (found === found.toUpperCase() && /[A-Z]{2}/.test(found) ? to.toUpperCase() : found === found.toLowerCase() ? to.toLowerCase() : to);

function swapText(text, rules) {
  let out = String(text ?? '');
  for (const r of rules) out = out.replace(wordRe(r.from), m => sameCase(m, r.to));
  return out;
}

/** HTML: only visible text and alt/title attributes change. Links and picture addresses stay as they are. */
function swapHtml(html, rules) {
  return String(html ?? '').split(/(<[^>]*>)/).map(part => (part.startsWith('<')
    ? part.replace(/\b(alt|title)=("[^"]*"|'[^']*')/gi, (m, a, v) => `${a}=${swapText(v, rules)}`)
    : swapText(part, rules))).join('');
}

const slug = s => norm(s).replace(/ /g, '-');
/** URL: swap the old name inside the handle ("urban-deco-milan-white" → "urban-deco-monaco-white") */
function swapHandle(handle, rules) {
  let out = `-${handle}-`;
  for (const r of rules) out = out.split(`-${slug(r.from)}-`).join(`-${slug(r.to)}-`);
  return out.slice(1, -1);
}

/** The sheet's collection entry for a store collection title. The sheet says "Humz Milan White Marble"; the store says "Urban Deco Milan White Marble". */
/** Admin titles of Urban Deco collections start with "Urban Deco" (the theme hides it); URL, SEO title and description never carry it */
const brandPrefix = title => (/^(urban deco|humz)\s+/i.test(String(title || '')) ? 'Urban Deco ' : '');
const collectionHit = (title, named = []) => named.find(n => [n.from, String(n.from).replace(/^humz\s+/i, 'Urban Deco ')].some(t => norm(t) === norm(title))) || null;

const mentions = (text, rules) => rules.filter(r => has(text, r.from)).map(r => r.from);

/** An edited name keeps its earlier new names (`was`): products already renamed to one of those follow the edit */
const expand = names => names.flatMap(r => [r, ...(r.was || []).map(w => ({ ...r, from: w, was: undefined, renamed: true }))]);

const sameEntry = (a, b) => norm(a.from) === norm(b.from) && norm(a.vendor) === norm(b.vendor) && norm(a.productType) === norm(b.productType);
/** `next` replaces `old`: remember old.to if it is a different name */
const carry = (old, next) => {
  const was = [...(old.was || []), old.to].filter((w, i, all) => norm(w) !== norm(next.to) && norm(w) !== norm(next.from) && all.indexOf(w) === i);
  return was.length ? { ...next, was } : next;
};

/** Change (to = the new name) or remove (to = null) one saved name. book: { rules: saved names, products } → new book */
function editBook(book, id, to) {
  const old = book.rules.find(r => sameEntry(r, id));
  if (!old) throw new Error('That name is no longer in the list');
  const next = to === null ? null : String(to).trim();
  if (next === '') throw new Error('Type the new name');
  const rules = book.rules.flatMap(r => (r !== old ? [r] : next === null ? [] : [carry(old, { ...old, to: next, was: undefined })]));
  const problems = checkRules(rules);
  if (problems.length) throw new Error(problems.join('; ').replace(/Row \d+ /g, ''));
  const rule = [{ ...old, from: old.to, to: next === null ? old.from : next }];
  const products = {};
  for (const [cfsId, row] of Object.entries(book.products || {})) {
    const out = { title: swapText(row.title, rule), description: swapText(row.description, rule) };
    // a product with no name left to change leaves the list
    if (next !== null || rules.some(r => has(out.title, r.to))) products[cfsId] = out;
  }
  return { ...book, rules, products };
}

module.exports = { brandPrefix, collectionHit, expand, sameEntry, carry, editBook, parseRows, checkRules, rulesFor, swapText, swapHtml, swapHandle, mentions, has, norm, slug, storeVendor };
