// node test/stockPricing.test.js
const assert = require('assert');
const P = require('../utils/stockPricing');

// round-off = the team's sheet formula
assert.strictEqual(P.roundOff(74.10705882352941), 69.99);   // from the sample sheet
assert.strictEqual(P.roundOff(75), 79.99);
assert.strictEqual(P.roundOff(124.9), 119.99);
assert.strictEqual(P.roundOff(125), 129.99);
assert.strictEqual(P.roundOff(100), 99.99);
assert.strictEqual(P.roundOff(3.2), 4.99);   // under £5 never goes negative
assert.strictEqual(P.roundOff(0), null);

// cost order: Supplier Offer Cost → Supplier Cost → Cost Price; 0 and empty are skipped
assert.deepStrictEqual(P.pickCost({ offer: '118.09', sup: '50', cost: '60' }), { value: 118.09, source: 'Supplier Offer Cost' });
assert.deepStrictEqual(P.pickCost({ offer: '0.00', sup: '50', cost: '60' }), { value: 50, source: 'Supplier Cost' });
assert.deepStrictEqual(P.pickCost({ offer: '', sup: '0.00', cost: '60' }), { value: 60, source: 'Cost Price' });
assert.deepStrictEqual(P.pickCost({ offer: '0', sup: '0', cost: '0.00' }), { value: null, source: '' });

assert.throws(() => P.plan('sale', { cfsPct: 'x', shopifyPct: 15 }, { products: [], variants: [] }, []), /CFS %/);
assert.throws(() => P.plan('sale', { cfsPct: 10, shopifyPct: 100 }, { products: [], variants: [] }, []), /Shopify %/);
assert.throws(() => P.plan('cost', { markup: 0 }, { products: [], variants: [] }, []), /Markup/);

// tab 1, the sample sheet: 69.99 − 10% ÷ 85% → 69.99
const one = P.plan('sale', { cfsPct: 10, shopifyPct: 15 },
  { products: [{ id: '1226301', sku: 'UD-1226301', price: '69.99' }], variants: [] },
  [{ variantId: 'v1', productId: 'p1', sku: 'UD-1226301', title: 'Ladder', price: '75.00' }]);
assert.strictEqual(one.rows[0].newPrice, 69.99); assert.strictEqual(one.rows[0].status, 'Different'); assert.strictEqual(one.rows[0].diff, -5.01);

// sets: Edinboro chair. Shopify has 2, 4, 6 chairs (no single chair). Only the 2-chair base is rounded.
const cfs = { products: [{ id: '1261655', sku: 'UD-1261655', price: '264.995', offer: '0', sup: '0', cost: '100' }], variants: [
  { productId: '1261655', sku: 'UD-1261655-1', option: '1 x Chair', price: '264.995', reqQty: 1, order: 1, offer: '0', sup: '0', cost: '100' },
  { productId: '1261655', sku: 'UD-1261655-2', option: '2 Chairs', price: '529.99', reqQty: 2, order: 2, offer: '0', sup: '0', cost: '200' },
  { productId: '1261655', sku: 'UD-1261655-4', option: '4 Chairs', price: '1059.98', reqQty: 4, order: 3, offer: '0', sup: '0', cost: '400' },
  { productId: '1261655', sku: 'UD-1261655-6', option: '6 Chairs', price: '1589.97', reqQty: 6, order: 4, offer: '0', sup: '0', cost: '600' }] };
const sh = [['2', 'UD-1261655-2'], ['4', 'UD-1261655-4'], ['6', 'UD-1261655-6']].map(([n, sku]) => ({ variantId: 'v' + n, productId: 'pc', sku, title: 'Chair', variantTitle: n + ' Chairs', price: '1' }));
const sets = P.plan('sale', { cfsPct: 0, shopifyPct: 0 }, cfs, sh).rows;
assert.deepStrictEqual(sets.map(r => r.newPrice), [529.99, 1059.98, 1589.97]);   // base 529.99 → 99.99 ending, others multiples
assert.deepStrictEqual(sets.map(r => r.reqQty), [2, 4, 6]);
// with a discount the base is rounded once and the others are exact multiples of it
const disc = P.plan('sale', { cfsPct: 10, shopifyPct: 15 }, cfs, sh).rows;   // 529.99 × .9 ÷ .85 = 561.17 → 559.99
assert.deepStrictEqual(disc.map(r => r.newPrice), [559.99, 1119.98, 1679.97]);
// cost tab: base cost 200 × 2.5 = 500 → 499.99; ×2 and ×3
const cost = P.plan('cost', { markup: 2.5 }, cfs, sh).rows;
assert.deepStrictEqual(cost.map(r => r.newPrice), [499.99, 999.98, 1499.97]);
assert.strictEqual(cost[0].source, 'Cost Price');

// sizes (reqQty 0) are each calculated and rounded on their own; a product with no CFS price is reported
const sizes = P.plan('sale', { cfsPct: 0, shopifyPct: 0 },
  { products: [], variants: [{ productId: '9', sku: 'UD-9-1', option: '180cm', price: '899.99', reqQty: 0 }, { productId: '9', sku: 'UD-9-2', option: '200cm', price: '999.99', reqQty: 0 }, { productId: '9', sku: 'UD-9-3', option: '220cm', price: '0.00', reqQty: 0 }] },
  [1, 2, 3, 4].map(n => ({ variantId: 'v' + n, productId: 'p9', sku: n < 4 ? `UD-9-${n}` : 'UD-NOPE', title: 'Table', price: '1' })));
assert.deepStrictEqual(sizes.rows.map(r => [r.newPrice, r.status]), [[899.99, 'Different'], [999.99, 'Different'], [null, 'No CFS price'], [null, 'Not in CFS file']]);
assert.deepStrictEqual([sizes.summary.different, sizes.summary.noPrice, sizes.summary.notInCfs], [2, 1, 1]);
// House Nordic: reqQty is 0 but the options are "2 Chairs", "4 Chairs" … and the CFS prices are exact multiples → a set
const hn = (n, price, cost) => ({ productId: '1242464', sku: `UD-1242464-${n}`, option: `${n} Chairs`, price, reqQty: 0, order: n, cost });
const hnCfs = { products: [], variants: [hn(2, '139.99', '71.30'), hn(4, '279.98', '142.61'), hn(6, '419.97', '213.91')] };
const hnShop = [2, 4, 6].map(n => ({ variantId: 'h' + n, productId: 'ph', sku: `UD-1242464-${n}`, title: 'Estepona', price: '1' }));
assert.deepStrictEqual(P.plan('sale', { cfsPct: 10, shopifyPct: 15 }, hnCfs, hnShop).rows.map(r => r.newPrice), [149.99, 299.98, 449.97]);   // 139.99 → 148.22 → 149.99, then ×2, ×3
assert.deepStrictEqual(P.plan('cost', { markup: 2 }, hnCfs, hnShop).rows.map(r => r.newPrice), [139.99, 279.98, 419.97]);   // 71.30 × 2 = 142.6 → 139.99
// a measurement or a size is NOT a set even when the numbers happen to line up (180cm 899.99 → 200cm 999.99)
const mir = P.plan('sale', { cfsPct: 0, shopifyPct: 0 }, { products: [], variants: [
  { productId: '5', sku: 'UD-5-1', option: '180cm Table', price: '899.99', reqQty: 0 }, { productId: '5', sku: 'UD-5-2', option: '200cm Table', price: '999.99', reqQty: 0 }] },
  [1, 2].map(n => ({ variantId: 'm' + n, productId: 'pm', sku: `UD-5-${n}`, title: 'Table', price: '1' }))).rows;
assert.deepStrictEqual(mir.map(r => [r.newPrice, r.role]), [[899.99, 'Single'], [999.99, 'Single']]);
const seat = P.plan('sale', { cfsPct: 0, shopifyPct: 0 }, { products: [], variants: [
  { productId: '6', sku: 'UD-6-1', option: '2 Seater', price: '400.00', reqQty: 0 }, { productId: '6', sku: 'UD-6-2', option: '3 Seater', price: '600.00', reqQty: 0 }] },
  [1, 2].map(n => ({ variantId: 's' + n, productId: 'ps', sku: `UD-6-${n}`, title: 'Sofa', price: '1' }))).rows;
assert.deepStrictEqual(seat.map(r => r.role), ['Single', 'Single']);
// numbers in the option that do not scale with the price are not a set
const odd = P.plan('sale', { cfsPct: 0, shopifyPct: 0 }, { products: [], variants: [
  { productId: '7', sku: 'UD-7-1', option: '2 Chairs', price: '100.00', reqQty: 0 }, { productId: '7', sku: 'UD-7-2', option: '4 Chairs', price: '150.00', reqQty: 0 }] },
  [1, 2].map(n => ({ variantId: 'o' + n, productId: 'po', sku: `UD-7-${n}`, title: 'Odd', price: '1' }))).rows;
assert.deepStrictEqual(odd.map(r => r.role), ['Single', 'Single']);
// cost tab low-cost rule: cost under £40 → £30 added to the rounded price, every brand except Beehive
const lowCfs = { products: [{ id: '1', sku: 'UD-1', cost: '30' }, { id: '2', sku: 'UD-2', offer: '0', sup: '0', cost: '40' }, { id: '3', sku: 'UD-3', offer: '39.99', sup: '90', cost: '90' }], variants: [] };
const lowShop = [1, 2, 3].map(n => ({ variantId: 'l' + n, productId: 'pl' + n, sku: `UD-${n}`, title: 'P' + n, price: '1' }));
const low = P.plan('cost', { markup: 2 }, lowCfs, lowShop, { vendor: 'Giner Y Colomer' }).rows;
assert.deepStrictEqual(low.map(r => r.newPrice), [89.99, 79.99, 109.99]);   // 30×2=60→59.99+30 · 40×2=80→79.99 (not under 40) · 39.99×2=79.98→79.99+30
assert(/\+£30/.test(low[0].role) && !/\+£/.test(low[1].role));
const bee = P.plan('cost', { markup: 2 }, lowCfs, lowShop, { vendor: 'Beehive' }).rows;
assert.deepStrictEqual(bee.map(r => r.newPrice), [59.99, 79.99, 79.99]);     // Beehive: no extra
assert.deepStrictEqual(P.plan('sale', { cfsPct: 0, shopifyPct: 0 }, { products: [{ id: '1', sku: 'UD-1', price: '30' }], variants: [] }, [lowShop[0]], { vendor: 'X' }).rows.map(r => r.newPrice), [29.99]);   // sale tab untouched
// a set: the extra goes on the base price, the other sizes are multiples of it
const lowSet = { products: [], variants: [2, 4].map(n => ({ productId: '8', sku: `UD-8-${n}`, option: `${n} Chairs`, price: String(n * 10), reqQty: n, cost: String(n * 7.5) })) };
const lowSetShop = [2, 4].map(n => ({ variantId: 'q' + n, productId: 'pq', sku: `UD-8-${n}`, title: 'Set', price: '1' }));
assert.deepStrictEqual(P.plan('cost', { markup: 2 }, lowSet, lowSetShop, { vendor: 'X' }).rows.map(r => r.newPrice), [59.99, 119.98]);   // base: 15 × 2 = 30 → 29.99 + 30 = 59.99; 4 chairs = 2 × 59.99
// the reason column says when the £30 rule was used
assert(/under £40, so £30 was added/.test(low[0].reason), low[0].reason);
assert.strictEqual(low[1].reason, '');                                   // cost 40: no rule, no reason
assert(/Beehive gets no extra/.test(bee[0].reason), bee[0].reason);
const setRows = P.plan('cost', { markup: 2 }, lowSet, lowSetShop, { vendor: 'X' }).rows;
assert(/under £40, so £30 was added/.test(setRows[0].reason) && /multiple of/.test(setRows[1].reason), JSON.stringify(setRows.map(r => r.reason)));
console.log('stockPricing tests passed');
