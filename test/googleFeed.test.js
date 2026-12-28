// node test/googleFeed.test.js
const assert = require('assert');
const G = require('../utils/googleFeed');

/** Fails if the file has a blank cell, a missing or extra column, or stray blank lines */
function assertNoBlankCells(text) {
  assert(typeof text === 'string' && text.endsWith('\n') && !text.includes('\r'), 'one line per row, ending with a newline');
  const rows = text.slice(0, -1).split('\n');
  assert(rows.length >= 2, 'a header and at least one row');
  rows.forEach((row, n) => {
    const cells = row.split('\t');
    assert.strictEqual(cells.length, 3, `line ${n + 1} must have exactly 3 columns, has ${cells.length}: ${JSON.stringify(row)}`);
    cells.forEach((c, k) => assert(c.trim() !== '', `line ${n + 1}, column ${k + 1} is blank: ${JSON.stringify(row)}`));
  });
}
// the checker itself must catch a blank cell, a missing column, an extra column and a blank line
const H = 'id\tsale_price\tsale_price_effective_date';
assert.throws(() => assertNoBlankCells(H + '\na\t1.00 GBP\t\n'), /blank/);
assert.throws(() => assertNoBlankCells(H + '\na\t\td\n'), /blank/);
assert.throws(() => assertNoBlankCells(H + '\na\t1.00 GBP\n'), /3 columns/);
assert.throws(() => assertNoBlankCells(H + '\tprice\na\t1.00 GBP\td\t\n'), /3 columns/);
assert.throws(() => assertNoBlankCells(H + '\n\na\t1.00 GBP\td\n'), /3 columns/);
assertNoBlankCells(H + '\na\t1.00 GBP\td\n');

// ── prices, worked out in whole pence ───────────────────────────────────────────────────────
const sale = (price, pct) => G.salePence(Math.round(price * 100), pct * 100) / 100;
assert.strictEqual(sale(999.99, 15), 850.00);
assert.strictEqual(sale(1069.99, 15), 909.50);
assert.strictEqual(sale(1139.99, 15), 969.00);
assert.strictEqual(sale(485.09, 15), 412.33);
assert.strictEqual(G.money(85000), '850.00 GBP');

// ── offer picking (shapes as Shopify returns them) ──────────────────────────────────────────
const NOW = Date.parse('2026-12-28T12:00:00Z');
const node = (title, over = {}) => ({ id: 'gid://shopify/DiscountAutomaticNode/' + title, discount: Object.assign({
  __typename: 'DiscountAutomaticBasic', title, status: 'ACTIVE', startsAt: '2026-05-01T08:42:43Z', endsAt: null,
  customerGets: { value: { __typename: 'DiscountPercentage', percentage: 0.15 }, items: { __typename: 'DiscountCollections', collections: { nodes: [{ id: 'gid://shopify/Collection/496159457521', title: 'Black Friday Discounted Products' }] } } },
  minimumRequirement: null, context: { __typename: 'DiscountBuyerSelectionAll' } }, over) });
const trade1 = node('Trade Price - CFS', { context: { __typename: 'DiscountCustomers' }, customerGets: { value: { __typename: 'DiscountPercentage', percentage: 0.2 }, items: { __typename: 'AllDiscountItems', allItems: true } } });
const trade2 = node('Trade Price - Urban Deco', { context: { __typename: 'DiscountCustomers' }, customerGets: { value: { __typename: 'DiscountPercentage', percentage: 0.04 }, items: { __typename: 'AllDiscountItems', allItems: true } } });
const box = node('BOX15');

let p = G.pickOffer([trade1, trade2, box], NOW);
assert.strictEqual(p.state, 'one');
assert.strictEqual(p.offer.title, 'BOX15');
assert.strictEqual(p.offer.percent100, 1500);
assert.deepStrictEqual(p.offer.items, { kind: 'collections', collectionIds: ['gid://shopify/Collection/496159457521'] });
assert.strictEqual(G.pickOffer([trade1, trade2], NOW).state, 'none');                       // customer-only discounts are ignored
assert.strictEqual(G.pickOffer([], NOW).state, 'none');
p = G.pickOffer([box, node('BLACK15')], NOW);
assert.deepStrictEqual([p.state, p.offer, p.titles], ['many', null, ['BOX15', 'BLACK15']]);   // two at once: change nothing
assert.strictEqual(G.pickOffer([node('OLD', { endsAt: '2026-12-01T00:00:00Z' })], NOW).state, 'none');      // ended
assert.strictEqual(G.pickOffer([node('SOON', { startsAt: '2027-01-05T00:00:00Z' })], NOW).state, 'none');   // scheduled
assert.strictEqual(G.pickOffer([node('X', { status: 'EXPIRED' })], NOW).state, 'none');
assert.strictEqual(G.pickOffer([node('MIN', { minimumRequirement: { __typename: 'DiscountMinimumSubtotal' } })], NOW).state, 'none');   // minimum spend
assert.strictEqual(G.pickOffer([node('FIXED', { customerGets: { value: { __typename: 'DiscountAmount' }, items: { __typename: 'AllDiscountItems' } } })], NOW).state, 'none');   // not a percentage
assert.strictEqual(G.pickOffer([{ id: 'x', discount: { __typename: 'DiscountAutomaticBxgy', status: 'ACTIVE' } }], NOW).state, 'none');

// ── items: active + online store + in the collection ────────────────────────────────────────
const prod = (id, over = {}) => Object.assign({ id: 'gid://shopify/Product/' + id, status: 'ACTIVE', published: true,
  variants: [{ id: 'gid://shopify/ProductVariant/' + id + '1', price: '999.99'}] }, over);
const products = [
  prod(9509293195505, { variants: [{ id: 'gid://shopify/ProductVariant/47894113583345', price: '999.99' }] }),
  prod(2, { variants: [{ id: 'gid://shopify/ProductVariant/21', price: '485.09' }, { id: 'gid://shopify/ProductVariant/22', price: '100.00' }] }),
  prod(3),                                    // not in the collection (e.g. Richmond Interiors)
  prod(4, { status: 'DRAFT' }),
  prod(5, { published: false }),              // not on the online store (e.g. the Toulon Cream bed)
];
const inCol = new Set(products.slice(0, 2).concat(products.slice(3)).map(x => x.id));
const items = G.buildItems(box.discount && G.pickOffer([box], NOW).offer, products, inCol, NOW);
assert.deepStrictEqual(items.map(i => i.id), ['shopify_GB_9509293195505_47894113583345', 'shopify_GB_2_21', 'shopify_GB_2_22']);
assert.deepStrictEqual(items.map(i => i.sale), [85000, 41233, 8500]);

// dates: start = the discount's start; end = 96 hours after the build (no end date on the discount)
assert.strictEqual(items[0].start, Date.parse('2026-05-01T08:42:43Z'));
assert.strictEqual(items[0].end, NOW + 96 * 3600000);
assert.strictEqual(G.when(NOW + 96 * 3600000), '2027-01-01T12:00+0000');
// with an end date that is sooner, that one wins; later than 96h, the 96h wins
const early = Object.assign({}, G.pickOffer([box], NOW).offer, { endsAt: NOW + 10 * 3600000 });
assert.strictEqual(G.buildItems(early, products, inCol, NOW)[0].end, NOW + 10 * 3600000);
const late = Object.assign({}, G.pickOffer([box], NOW).offer, { endsAt: NOW + 500 * 3600000 });
assert.strictEqual(G.buildItems(late, products, inCol, NOW)[0].end, NOW + 96 * 3600000);
// a sitewide discount: every active published product, whatever collection
const all = Object.assign({}, G.pickOffer([box], NOW).offer, { items: { kind: 'all' } });
assert.strictEqual(G.buildItems(all, products, new Set(), NOW).length, 4);     // product 3 is in too; draft and unpublished are not
const byProduct = Object.assign({}, G.pickOffer([box], NOW).offer, { items: { kind: 'products', productIds: ['gid://shopify/Product/3'] } });
assert.deepStrictEqual(G.buildItems(byProduct, products, new Set(), NOW).map(i => i.id), ['shopify_GB_3_31']);

// a £0.00 variant is left out (and counted) instead of blocking the whole build
const zero = { id: 'gid://shopify/Product/7', status: 'ACTIVE', published: true, variants: [{ id: 'gid://shopify/ProductVariant/70', price: '0.00' }, { id: 'gid://shopify/ProductVariant/71', price: '100.00' }] };
const stats = {};
const withZero = G.buildItems(Object.assign({}, G.pickOffer([box], NOW).offer, { items: { kind: 'all' } }), [zero], new Set(), NOW, stats);
assert.deepStrictEqual(withZero.map(i => i.id), ['shopify_GB_7_71']);
assert.strictEqual(stats.zeroPrice.length, 1);

// ── the file ────────────────────────────────────────────────────────────────────────────────
const text = G.fileText(items);
const lines = text.trim().split('\n');
assert.strictEqual(lines[0], 'id\tsale_price\tsale_price_effective_date');                       // exactly these three columns, no price column
assert.strictEqual(lines[1], 'shopify_GB_9509293195505_47894113583345\t850.00 GBP\t2026-05-01T08:42+0000/2027-01-01T12:00+0000');
assert.strictEqual(lines[2].split('\t')[1], '412.33 GBP');                                      // the item that used to carry a compare-at price
// the file must not contain a single blank cell: every line has exactly 3 filled-in cells
assertNoBlankCells(text);
assert.deepStrictEqual(G.FILE_COLUMNS, ['id', 'sale_price', 'sale_price_effective_date']);
assert.strictEqual(G.countRows(text), 3);

// offer off: the same items with end dates in the past
const off = G.offerOffText(text, NOW);
const offLines = off.trim().split('\n');
assert.strictEqual(offLines.length, 4);
assert.strictEqual(offLines[1].split('\t')[2], '2026-12-26T12:00+0000/2026-12-27T12:00+0000');
assert.strictEqual(offLines[1].split('\t')[1], '850.00 GBP');
assertNoBlankCells(off);
// an older saved file that still has a (blank) price column comes out with three columns and no blank cell
const oldFile = 'id\tsale_price\tsale_price_effective_date\tprice\nshopify_GB_1_2\t850.00 GBP\t2026-05-01T08:42+0000/2027-01-01T12:00+0000\t\nshopify_GB_3_4\t85.00 GBP\t2026-05-01T08:42+0000/2027-01-01T12:00+0000\t100.00 GBP\n';
assertNoBlankCells(G.offerOffText(oldFile, NOW));
assert.strictEqual(G.offerOffText(oldFile, NOW).split('\n')[0], 'id\tsale_price\tsale_price_effective_date');
assert.strictEqual(G.offerOffText('', NOW), '');
assert.strictEqual(G.offerOffText('id\tsale_price\n', NOW), '');

// ── safety checks (the last good file is kept) ──────────────────────────────────────────────
const offer = G.pickOffer([box], NOW).offer;
const codes = o => G.safetyChecks(Object.assign({ items, offer, lastCount: 3 }, o)).map(c => c.code);
assert.deepStrictEqual(codes({}), []);
assert.deepStrictEqual(codes({ readComplete: false }), ['incomplete']);
assert.deepStrictEqual(codes({ items: [] }), ['zero']);
assert.deepStrictEqual(G.safetyChecks({ items: [], offer: null, lastCount: 3 }).map(c => c.code), []);            // no offer, nothing to check
assert.deepStrictEqual(codes({ offer: Object.assign({}, offer, { percent100: 6000 }) }), ['percent']);
assert.deepStrictEqual(codes({ items: [Object.assign({}, items[0], { sale: 0 })] , lastCount: 1 }), ['price']);
assert.deepStrictEqual(codes({ items: [Object.assign({}, items[0], { sale: items[0].price })], lastCount: 1 }), ['price']);   // not lower
assert.deepStrictEqual(codes({ lastCount: 10 }), ['count']);                                                         // 3 vs 10
assert.deepStrictEqual(codes({ lastCount: 10, force: true }), []);                                                   // "Rebuild now" approves it
assert.deepStrictEqual(codes({ lastCount: 3 }), []);
assert.strictEqual(G.safetyChecks({ items, offer, lastCount: 10 })[0].forceable, true);
assert.deepStrictEqual(codes({ lastCount: 0 }), []);                                                                 // the first build

console.log('googleFeed tests passed');
