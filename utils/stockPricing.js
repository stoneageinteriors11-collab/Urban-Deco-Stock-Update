/**
 * Stock pricing: the Shopify price for one brand from the CFS "Froogle" files.
 *
 *   Tab 1 (sale price):  CFS Sale Price × (1 − CFS %) ÷ (1 − Shopify %), then the round-off
 *   Tab 2 (cost):        cost × markup, then the round-off
 *                        cost = Supplier Offer Cost, else Supplier Cost, else Cost Price (0 / empty counts as empty)
 *
 * Round-off = the team's sheet formula  =(X - MOD(X,10) + IF(MOD(X,10)>=5,9,-1)) + 0.99  (nearest price ending 9.99).
 * Sets (a chair sold as 2 / 4 / 6 …): only the BASE variant (the lowest reqQty that is in Shopify) is calculated and
 * rounded; every other set variant = base price × (its reqQty ÷ the base's reqQty). Variants with reqQty 0 (sizes) are
 * each calculated and rounded on their own.
 */
// Cost tab only: a cost under £40 gets £30 added to the rounded price (every brand except Beehive)
const LOW_COST = 40, LOW_COST_ADD = 30, NO_LOW_COST_ADD = ['beehive'];
const lowCostAdd = (vendor, cost) => (cost < LOW_COST && !NO_LOW_COST_ADD.includes(String(vendor || '').toLowerCase().replace(/[^a-z]/g, '')) ? LOW_COST_ADD : 0);
const fixedTxt = n => (Math.round(n * 100) / 100).toFixed(2);
const cents = n => Math.round(n * 100) / 100;
const num = v => { const t = String(v ?? '').replace(/[£,\s]/g, ''); return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null; };
const positive = v => { const n = num(v); return n !== null && n > 0 ? n : null; };

/** The sheet's formula. A price under £5 would come out negative, so it becomes 4.99. */
function roundOff(x) {
  if (!(x > 0)) return null;
  const m = x % 10;
  const v = cents(x - m + (m >= 5 ? 9 : -1) + 0.99);
  return v > 0 ? v : 4.99;
}

/** Supplier Offer Cost, then Supplier Cost, then Cost Price; a 0 or empty value is skipped */
function pickCost({ offer, sup, cost } = {}) {
  for (const [value, source] of [[offer, 'Supplier Offer Cost'], [sup, 'Supplier Cost'], [cost, 'Cost Price']]) {
    const n = positive(value);
    if (n !== null) return { value: n, source };
  }
  return { value: null, source: '' };
}

function checkParams(mode, p) {
  if (mode === 'sale') {
    const c = num(p.cfsPct), s = num(p.shopifyPct);
    if (c === null || c < 0 || c >= 100) throw new Error('CFS % must be a number from 0 to 99.99');
    if (s === null || s < 0 || s >= 100) throw new Error('Shopify % must be a number from 0 to 99.99');
    return { cfsPct: c, shopifyPct: s };
  }
  if (mode === 'cost') {
    const m = num(p.markup);
    if (m === null || m <= 0) throw new Error('Markup must be a number above 0 (cost × markup = price)');
    return { markup: m };
  }
  throw new Error('Unknown tab');
}

// "2 Chairs", "4 x Stools", "10 Chairs": the leading number is a quantity, unless it is a measurement ("180cm Table") or a size ("2 Seater")
const NOT_QTY = /^(cm|mm|m|ft|foot|feet|in|inch|inches|kg|g|l|ltr|litre|litres|w|watt|watts|seater|seat|seats|door|doors|drawer|drawers|shelf|shelves|tier|tiers|piece|pieces)$/i;
function optionQty(option) {
  const m = String(option ?? '').match(/^\s*(\d+)\s*(?:x|×)?\s*([A-Za-z]+)/i);
  return m && !NOT_QTY.test(m[2]) ? Number(m[1]) : 0;
}
/**
 * The set quantity of each matched variant of one product: the file's reqQty when it has one, otherwise the number in the
 * option text, and only when the CFS prices really are multiples of the first one (2 Chairs 139.99, 4 Chairs 279.98 …).
 * Anything that is not a clean set gets 0 and is priced on its own.
 */
function setQuantities(list) {
  const qty = list.map(r => Number(r._rec.reqQty) > 0 ? Number(r._rec.reqQty) : optionQty(r._rec.option));
  if (qty.filter(q => q > 0).length < 2 || qty.some(q => q <= 0)) return list.map((r, i) => (Number(r._rec.reqQty) > 0 ? qty[i] : 0));
  const first = list.map((r, i) => ({ r, q: qty[i] })).sort((a, b) => a.q - b.q)[0];
  const base = positive(first.r._rec.price);
  if (base === null) return list.map(() => 0);
  const clean = list.every((r, i) => { const pr = positive(r._rec.price); return pr !== null && Math.abs(pr - base * qty[i] / first.q) <= 0.05 * Math.max(1, qty[i] / first.q); });
  return clean ? qty : list.map((r, i) => (Number(r._rec.reqQty) > 0 ? qty[i] : 0));
}

/** CFS number → { before: the unrounded price, base: what it started from, source } */
function calc(mode, p, rec) {
  if (mode === 'sale') {
    const base = positive(rec.price);
    if (base === null) return null;
    return { base, source: 'Sale Price', before: base * (1 - p.cfsPct / 100) / (1 - p.shopifyPct / 100) };
  }
  const c = pickCost(rec);
  if (c.value === null) return null;
  return { base: c.value, source: c.source, before: c.value * p.markup };
}

/**
 * cfs:     { products: [{ id, sku, price, offer, sup, cost }], variants: [{ productId, sku, option, price, offer, sup, cost, order, reqQty }] }
 * shopify: [{ variantId, productId, sku, title, variantTitle, price }]  (active products of the brand)
 * → { rows, summary }
 */
function plan(mode, params, cfs, shopify, { vendor = '' } = {}) {
  const p = checkParams(mode, params);
  const bySku = new Map();
  const withVariants = new Set(cfs.variants.map(v => String(v.productId)));
  for (const v of cfs.variants) if (v.sku) bySku.set(v.sku, { ...v, kind: 'variant' });
  for (const pr of cfs.products) if (pr.sku && !withVariants.has(String(pr.id))) bySku.set(pr.sku, { ...pr, kind: 'product', reqQty: 0 });

  const rows = [], byProduct = new Map();
  for (const s of shopify) {
    const rec = s.sku ? bySku.get(s.sku) : null;
    const row = { sku: s.sku || '', variantId: s.variantId, productId: s.productId, title: s.title, variantTitle: s.variantTitle || '',
      current: cents(Number(s.price)), cfsOption: rec?.option || '', reqQty: rec ? Number(rec.reqQty) || 0 : 0,
      base: null, source: '', before: null, newPrice: null, role: '', diff: null, status: '', reason: '' };
    rows.push(row);
    if (!rec) { row.status = 'Not in CFS file'; row.reason = s.sku ? 'This SKU is not in the CFS files for the chosen brand' : 'No SKU'; continue; }
    row._rec = rec;
    if (!byProduct.has(s.productId)) byProduct.set(s.productId, []);
    byProduct.get(s.productId).push(row);
  }

  for (const list of byProduct.values()) {
    setQuantities(list).forEach((q, i) => { list[i].reqQty = q; });
    const sets = list.filter(r => r.reqQty > 0).sort((a, b) => a.reqQty - b.reqQty || (Number(a._rec.order) || 0) - (Number(b._rec.order) || 0));
    const base = sets[0] || null;
    const bc = base ? calc(mode, p, base._rec) : null;
    const baseRound = bc ? roundOff(bc.before) : null;
    // cost tab: the cost that was used is under £40 → £30 is added to the rounded price (not for Beehive)
    const addBase = mode === 'cost' && bc ? lowCostAdd(vendor, bc.base) : 0;
    const baseNew = baseRound === null ? null : cents(baseRound + addBase);
    for (const r of list) {
      const inSet = r.reqQty > 0;
      const c = inSet ? (r === base ? bc : (bc && { ...bc })) : calc(mode, p, r._rec);
      if (!c) { r.status = mode === 'sale' ? 'No CFS price' : 'No CFS cost'; r.reason = mode === 'sale' ? 'The CFS sale price is empty or 0' : 'Supplier Offer Cost, Supplier Cost and Cost Price are all empty or 0'; continue; }
      r.base = cents(c.base); r.source = c.source; r.before = cents(c.before);
      const add = !inSet && mode === 'cost' ? lowCostAdd(vendor, c.base) : 0;
      const note = a => (a ? `, +£${a} (cost under £${LOW_COST})` : '');
      if (!inSet) { r.newPrice = cents(roundOff(c.before) + add); r.role = 'Single' + note(add); }
      else if (r === base) { r.newPrice = baseNew; r.role = (sets.length > 1 ? `Base of the set (${r.reqQty})` : 'Single') + note(addBase); }
      else { r.newPrice = cents(baseNew * r.reqQty / base.reqQty); r.role = `${r.reqQty} ÷ ${base.reqQty} × base price` + (addBase ? ` (base includes +£${addBase})` : ''); r.base = bc.base; r.before = cents(bc.before); }
      // the reason is shown under the status and in the CSV
      if (mode === 'cost') {
        if (!inSet || r === base) {
          if (c.base < LOW_COST) r.reason = (!inSet ? add : addBase) ? `Cost £${fixedTxt(c.base)} (${c.source}) is under £${LOW_COST}, so £${LOW_COST_ADD} was added to the rounded price` : `Cost £${fixedTxt(c.base)} is under £${LOW_COST}, but ${vendor} gets no extra`;
        } else if (addBase) r.reason = `The base cost £${fixedTxt(bc.base)} is under £${LOW_COST}: the £${LOW_COST_ADD} is in the base price this is a multiple of`;
      }
      r.diff = cents(r.newPrice - r.current);
      r.status = Math.abs(r.diff) < 0.005 ? 'Same' : 'Different';
    }
  }
  for (const r of rows) delete r._rec;
  const count = s => rows.filter(r => r.status === s).length;
  return { rows, summary: { total: rows.length, same: count('Same'), different: count('Different'), noPrice: count('No CFS price') + count('No CFS cost'), notInCfs: count('Not in CFS file') } };
}

module.exports = { LOW_COST, LOW_COST_ADD, lowCostAdd, roundOff, pickCost, plan, checkParams, num };
