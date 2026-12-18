/**
 * Brand Import: give a NEW CFS product / collection its Urban Deco name before it is created.
 */
const N = require('./nameBook');
const { planProduct } = require('./plan');

/** productSet input → the same input with the new name (unchanged when no rule matches) */
async function renameInput(input, { vendor }, book, writer) {
  if (!book.rules.length && !Object.keys(book.products || {}).length) return input;
  const plan = await planProduct({
    title: input.title, handle: input.handle, vendor, productType: input.productType, tags: input.tags,
    descriptionHtml: input.descriptionHtml, seo: input.seo, metafields: input.metafields, sku: input.variants?.[0]?.sku,
    options: (input.productOptions || []).map(o => ({ name: o.name, values: o.values.map(v => v.name) })),
  }, book, writer);
  if (!plan) return input;
  if (plan.problems.length) throw new Error(`Renaming failed: ${plan.problems.join('; ')} — not created`);
  const rules = book.rules.filter(r => plan.rules.some(x => x.from === r.from));
  const changed = new Map(plan.metafields.map(m => [`${m.namespace}.${m.key}`, m.value]));
  const swapMf = list => list.map(m => (changed.has(`${m.namespace}.${m.key}`) ? { ...m, value: changed.get(`${m.namespace}.${m.key}`) } : m));
  return {
    ...input, title: plan.after.title, handle: plan.after.handle, descriptionHtml: plan.after.descriptionHtml, seo: plan.after.seo,
    metafields: swapMf(input.metafields || []),
    variants: (input.variants || []).map(v => ({ ...v, metafields: (v.metafields || []).map(m => ({ ...m, value: N.swapText(m.value, rules) })) })),
  };
}

/** Planned collections that are not in the store yet get the new range name */
function renameCollections(collections, vendor, book) {
  for (const c of collections) {
    if (c.status === 'exists') continue;
    const rules = book.rules.filter(r => r.type === 'range' && (!r.vendor || N.norm(N.storeVendor(r.vendor)) === N.norm(vendor)) && N.has(c.title, r.from));
    if (rules.length) c.title = N.swapText(c.title, rules);
  }
  return collections;
}

module.exports = { renameInput, renameCollections };
