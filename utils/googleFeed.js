/**
 * Google sale price feed: pure logic, no network calls (so it is easy to test).
 * Shopify keeps the normal price; a sitewide automatic discount (e.g. BOX15) is only applied at checkout.
 * Google needs a sale price, so this builds a small tab separated file: id, sale_price, dates (+ price for compare-at products).
 */
const HOURS = 3600 * 1000;
const WINDOW_MS = 96 * HOURS;           // the sale price expires by itself 96 hours after a build
const MAX_PERCENT = 50;                 // a bigger discount is not published automatically
const COUNT_CHANGE = 0.2;               // more than 20% more or fewer items than the last build needs approval
const COUNTRY = 'GB', CURRENCY = 'GBP';

const idOf = gid => String(gid || '').split('/').pop();
const penceOf = v => Math.round(parseFloat(v) * 100);
const money = pence => `${(pence / 100).toFixed(2)} ${CURRENCY}`;
const when = ms => new Date(ms).toISOString().slice(0, 16) + '+0000';   // 2026-12-28T00:00+0000

/**
 * Sale price in pence: price − floor(price × % ÷ 100), worked out in whole pence.
 * Same as the theme and Shopify's checkout (999.99 at 15% → 850.00).
 * percent100 = the percentage × 100 (15% → 1500) so there is no floating point drift.
 */
function salePence(pricePence, percent100) {
  return pricePence - Math.floor((pricePence * percent100) / 10000);
}

/**
 * The offer to publish. Only an ACTIVE automatic "percentage off products" discount that is open to every customer
 * with no minimum spend counts. The two "Trade Price" ones (customers only) are ignored.
 * nodes = discountNodes(...).nodes → { state: 'none' | 'one' | 'many', offer, titles }
 */
function pickOffer(nodes, now = Date.now()) {
  const found = [];
  for (const n of nodes || []) {
    const d = n && n.discount;
    if (!d || d.__typename !== 'DiscountAutomaticBasic' || d.status !== 'ACTIVE') continue;
    if (d.startsAt && Date.parse(d.startsAt) > now) continue;
    if (d.endsAt && Date.parse(d.endsAt) <= now) continue;
    if (!d.customerGets || !d.customerGets.value || d.customerGets.value.__typename !== 'DiscountPercentage') continue;
    if (!d.context || d.context.__typename !== 'DiscountBuyerSelectionAll') continue;
    if (d.minimumRequirement) continue;
    const it = d.customerGets.items || {};
    let items;
    if (it.__typename === 'AllDiscountItems') items = { kind: 'all' };
    else if (it.__typename === 'DiscountCollections') items = { kind: 'collections', collectionIds: (it.collections?.nodes || []).map(c => c.id) };
    else if (it.__typename === 'DiscountProducts') items = { kind: 'products', productIds: (it.products?.nodes || []).map(p => p.id) };
    else continue;
    found.push({ id: n.id, title: d.title, startsAt: d.startsAt ? Date.parse(d.startsAt) : null, endsAt: d.endsAt ? Date.parse(d.endsAt) : null,
      percent100: Math.round(d.customerGets.value.percentage * 10000), items });
  }
  if (!found.length) return { state: 'none', offer: null, titles: [] };
  if (found.length > 1) return { state: 'many', offer: null, titles: found.map(o => o.title) };
  return { state: 'one', offer: found[0], titles: [found[0].title] };
}

/**
 * products: [{ id, status, published, variants: [{ id, price, compareAt }] }] (published = on the online store)
 * inCollections: Set of product ids that are in the discount's collection(s) (for a collection discount)
 * Only ACTIVE, published products in the discount's scope. Richmond Interiors etc. are simply not in the collection.
 */
function buildItems(offer, products, inCollections = new Set(), now = Date.now(), stats = {}) {
  const start = offer.startsAt || now - 24 * HOURS;
  const end = Math.min(offer.endsAt || Infinity, now + WINDOW_MS);
  const inScope = p => offer.items.kind === 'all' ? true : offer.items.kind === 'collections' ? inCollections.has(p.id) : offer.items.productIds.includes(p.id);
  const items = [];
  for (const p of products) {
    if (p.status !== 'ACTIVE' || !p.published || !inScope(p)) continue;
    for (const v of p.variants) {
      const price = penceOf(v.price);
      if (!Number.isFinite(price)) continue;
      // a £0.00 variant (e.g. a package priced through its parts) cannot have a sale price: left out, and counted
      if (price <= 0) { (stats.zeroPrice = stats.zeroPrice || []).push(`${p.id} / ${v.id}`); continue; }
      const compareAt = v.compareAt ? penceOf(v.compareAt) : 0;
      items.push({ id: `shopify_${COUNTRY}_${idOf(p.id)}_${idOf(v.id)}`, productId: p.id, price, sale: salePence(price, offer.percent100),
        // a real compare-at price: Simprosys sends it as the normal price, so the file also says what the page shows
        sendPrice: compareAt > price, start, end });
    }
  }
  return items;
}

/** The text of the file Google downloads (tab separated, header first) */
function fileText(items) {
  const withPrice = items.some(i => i.sendPrice);
  const head = ['id', 'sale_price', 'sale_price_effective_date'].concat(withPrice ? ['price'] : []);
  const lines = [head.join('\t')];
  for (const i of items) {
    const row = [i.id, money(i.sale), `${when(i.start)}/${when(i.end)}`];
    if (withPrice) row.push(i.sendPrice ? money(i.price) : '');
    lines.push(row.join('\t'));
  }
  return lines.join('\n') + '\n';
}

/**
 * Offer off: the last item list again, but with end dates in the past, so Google drops the sale price at its next
 * download. (An empty file might be refused, which would leave the old prices in place.)
 */
function offerOffText(lastText, now = Date.now()) {
  const lines = String(lastText || '').split('\n').filter(Boolean);
  if (lines.length < 2) return '';
  const range = `${when(now - 48 * HOURS)}/${when(now - 24 * HOURS)}`;
  return [lines[0]].concat(lines.slice(1).map(l => { const c = l.split('\t'); c[2] = range; return c.join('\t'); })).join('\n') + '\n';
}

/** How many item rows a file text has */
const countRows = text => Math.max(0, String(text || '').split('\n').filter(Boolean).length - 1);

/**
 * Reasons NOT to publish a new file (the last good one stays). `force` approves a big change in the item count.
 * Returns [{ code, message, forceable }]
 */
function safetyChecks({ items, offer, lastCount = 0, readComplete = true, force = false }) {
  const out = [];
  if (!readComplete) out.push({ code: 'incomplete', message: 'The read from Shopify was incomplete, so the last good file was kept.' });
  if (offer && !items.length) out.push({ code: 'zero', message: `An offer (${offer.title}) is on but 0 products were found, so the last good file was kept.` });
  if (offer && offer.percent100 / 100 > MAX_PERCENT) out.push({ code: 'percent', message: `The discount is ${offer.percent100 / 100}%, over the ${MAX_PERCENT}% limit, so the last good file was kept.` });
  const bad = items.filter(i => !(i.sale > 0) || i.sale >= i.price);
  if (bad.length) out.push({ code: 'price', message: `${bad.length} item(s) have a sale price that is 0 or not lower than the normal price (e.g. ${bad[0].id}), so the last good file was kept.` });
  if (lastCount > 0 && items.length && Math.abs(items.length - lastCount) / lastCount > COUNT_CHANGE && !force) {
    out.push({ code: 'count', forceable: true, message: `The item count changed from ${lastCount} to ${items.length} (more than ${COUNT_CHANGE * 100}%). Check it, then use "Rebuild now" to approve.` });
  }
  return out;
}

module.exports = { WINDOW_MS, MAX_PERCENT, COUNT_CHANGE, idOf, salePence, pickOffer, buildItems, fileText, offerOffText, countRows, safetyChecks, when, money };
