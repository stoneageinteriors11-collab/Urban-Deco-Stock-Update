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

/** Planned collections that are not in the store yet get the new range name; one already renamed is used, not made again */
function renameCollections(collections, vendor, book, store = []) {
  for (const c of collections) {
    if (c.status === 'exists') continue;
    // the team's own range name first
    const hit = N.collectionHit(c.title, book.collections);
    if (hit) {
      c.handleTitle = hit.to;                       // the URL is made from the name without "Urban Deco"
      c.title = N.brandPrefix(c.title) + hit.to;
      c.descriptionHtml = hit.descriptionHtml || '';
      c.seo = { title: hit.seoTitle || `${hit.to} Furniture | Urban Deco UK`, description: hit.seoDescription || `Explore ${hit.to}. Compare the available designs.` };
      // an existing collection counts with or without the "Urban Deco" start of its admin title
      const bare = t => N.norm(String(t).replace(/^urban deco\s+/i, ''));
      const exists = store.find(x => bare(x.title) === bare(c.title));
      if (exists) Object.assign(c, { status: 'exists', existing: { id: exists.id, title: exists.title, handle: exists.handle, smart: !!exists.smart }, smart: !!exists.smart, near: undefined, ticked: !exists.smart });
      continue;
    }
    const rules = book.rules.filter(r => r.type === 'range' && (!r.vendor || N.norm(N.storeVendor(r.vendor)) === N.norm(vendor)) && N.has(c.title, r.from));
    if (!rules.length) continue;
    const pre = N.brandPrefix(c.title);
    c.title = N.swapText(c.title, rules);
    if (c.kind === 'range') {   // no line in the sheet: URL and SEO use the name without "Urban Deco"
      const bare = pre ? c.title.replace(/^(urban deco|humz)\s+/i, '') : c.title;
      c.handleTitle = bare;
      c.seo = { title: `${bare} Furniture | Urban Deco UK`, description: `Explore ${bare}. Compare the available designs.` };
    }
    const ex = store.find(x => N.norm(x.title) === N.norm(c.title));
    // as planCollections does for any existing collection: products are added by hand only to a manual one
    if (ex) Object.assign(c, { status: 'exists', existing: { id: ex.id, title: ex.title, handle: ex.handle, smart: !!ex.smart }, smart: !!ex.smart, near: undefined, ticked: !ex.smart });
  }
  return collections;
}

module.exports = { renameInput, renameCollections };
