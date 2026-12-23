/**
 * Shopify side of renaming. Every function takes (gql, client) so tests can use a fake.
 * The name book lives in a shop metafield (ud_app.name_book): Render wipes its disk on restart.
 */
const { planProduct, planCollection, cfsIdOf } = require('./plan');
const N = require('./nameBook');

const NS = 'ud_app', KEY = 'name_book';
const Q_BOOK = `query { shop { id metafield(namespace: "${NS}", key: "${KEY}") { value } } }`;
const M_SET = `mutation s($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { userErrors { field message } } }`;

const PRODUCT_FIELDS = `id title handle vendor productType status tags descriptionHtml updatedAt seo { title description }
  options { name values }
  variants(first: 1) { nodes { sku } }
  metafields(first: 60) { nodes { namespace key type value } }
  media(first: 30) { nodes { id alt } }`;
const Q_PRODUCTS = `query p($after: String) { products(first: 8, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${PRODUCT_FIELDS} } } }`;
const Q_PRODUCT = `query one($id: ID!) { product(id: $id) { ${PRODUCT_FIELDS} } }`;
const Q_COLLECTIONS = `query c($after: String) { collections(first: 50, after: $after) { pageInfo { hasNextPage endCursor }
  nodes { id title handle descriptionHtml seo { title description } ruleSet { appliedDisjunctively rules { column relation condition } } } } }`;
const Q_COLLECTION = `query oc($id: ID!) { collection(id: $id) { id title handle descriptionHtml seo { title description } ruleSet { appliedDisjunctively rules { column relation condition } } } }`;
const Q_MENUS = `query { menus(first: 50) { nodes { title items { title items { title items { title } } } } } }`;
const M_PRODUCT = `mutation u($product: ProductUpdateInput!) { productUpdate(product: $product) { product { id handle } userErrors { field message } } }`;
const M_COLLECTION = `mutation cu($input: CollectionInput!) { collectionUpdate(input: $input) { collection { id handle } userErrors { field message } } }`;
const M_FILES = `mutation f($files: [FileUpdateInput!]!) { fileUpdate(files: $files) { userErrors { field message } } }`;

const check = (r, what) => { if (r?.userErrors?.length) throw new Error(`${what}: ${r.userErrors.map(e => e.message).join('; ')}`); };
const shape = p => p && ({ ...p, sku: p.variants?.nodes?.[0]?.sku || '', metafields: p.metafields?.nodes || [], media: (p.media?.nodes || []).filter(m => m.id) });
const shapeCol = c => c && ({ ...c, rules: c.ruleSet?.rules || [], disjunctive: !!c.ruleSet?.appliedDisjunctively });

// JSON metafields have a size limit, so the per-product rows are split over several
const CHUNK = 60000;
const productKey = i => `name_book_products_${i}`;
const collectionKey = i => `name_book_collections_${i}`;

async function loadBook(gql, client) {
  const d = await gql(client, Q_BOOK);
  const book = { shopId: d.shop.id, names: [], rules: [], products: {}, collections: [], useSheetText: false, parts: 0 };
  if (!d.shop.metafield?.value) return book;
  const saved = JSON.parse(d.shop.metafield.value);   // unreadable = stop, never import with old names
  const names = (Array.isArray(saved) ? saved : saved.rules || []).filter(r => r.from && r.to);
  Object.assign(book, { names, rules: N.expand(names) });   // names = what is saved; rules = also the edited-away names
  if (Array.isArray(saved)) return book;
  Object.assign(book, { useSheetText: !!saved.useSheetText, parts: saved.parts || 0 });
  for (let i = 0; i < book.parts; i++) {
    const p = await gql(client, `query { shop { part: metafield(namespace: "${NS}", key: "${productKey(i)}") { value } } }`);
    Object.assign(book.products, JSON.parse(p.shop.part.value));
  }
  for (let i = 0; i < (saved.colParts || 0); i++) {
    const p = await gql(client, `query { shop { part: metafield(namespace: "${NS}", key: "${collectionKey(i)}") { value } } }`);
    book.collections.push(...JSON.parse(p.shop.part.value));
  }
  return book;
}

async function saveBook(gql, client, { rules, products = {}, collections = [], useSheetText = false }) {
  const { shopId } = await loadBook(gql, client);
  // a metafield is limited in size: the rows are split over several
  const split = (entries, add) => {
    const parts = [];
    let cur = null, size = 0;
    for (const e of entries) {
      const len = JSON.stringify(e).length + 4;
      if (cur && size + len > CHUNK) { parts.push(cur); cur = null; }
      if (!cur) { cur = add.make(); size = 0; }
      add.put(cur, e); size += len;
    }
    if (cur) parts.push(cur);
    return parts;
  };
  const parts = split(Object.entries(products), { make: () => ({}), put: (o, [id, row]) => { o[id] = row; } });
  const colParts = split(collections, { make: () => [], put: (a, c) => a.push(c) });
  const mf = (key, value) => ({ ownerId: shopId, namespace: NS, key, type: 'json', value: JSON.stringify(value) });
  // the parts first, the index last: a failed save leaves the old index in place
  for (const [i, part] of parts.entries()) check((await gql(client, M_SET, { m: [mf(productKey(i), part)] })).metafieldsSet, 'Saving the name list');
  for (const [i, part] of colParts.entries()) check((await gql(client, M_SET, { m: [mf(collectionKey(i), part)] })).metafieldsSet, 'Saving the name list');
  check((await gql(client, M_SET, { m: [mf(KEY, { rules, useSheetText, parts: parts.length, colParts: colParts.length })] })).metafieldsSet, 'Saving the name list');
}

async function all(gql, client, query, root, onPage) {
  let after = null;
  do {
    const d = await gql(client, query, { after });
    for (const n of d[root].nodes) await onPage(n);
    after = d[root].pageInfo.hasNextPage ? d[root].pageInfo.endCursor : null;
  } while (after);
}

const Q_BY_SKU = `query bySku($q: String!, $after: String) { productVariants(first: 100, query: $q, after: $after) {
  pageInfo { hasNextPage endCursor } nodes { product { id } } } }`;
const Q_BY_IDS = `query byIds($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { ${PRODUCT_FIELDS} } } }`;

/** Only the products of the team's file, found by their SKU (UD-{CFS id} or UD-{CFS id}-{variant}) */
async function listed(gql, client, cfsIds, onProduct) {
  const ids = new Set();
  for (let i = 0; i < cfsIds.length; i += 20) {
    const q = cfsIds.slice(i, i + 20).map(n => `sku:UD-${n} OR sku:UD-${n}-*`).join(' OR ');
    let after = null;
    do {
      const d = (await gql(client, Q_BY_SKU, { q, after })).productVariants;
      for (const v of d.nodes) ids.add(v.product.id);
      after = d.pageInfo.hasNextPage ? d.pageInfo.endCursor : null;
    } while (after);
  }
  const list = [...ids];
  for (let i = 0; i < list.length; i += 8) {
    for (const node of (await gql(client, Q_BY_IDS, { ids: list.slice(i, i + 8) })).nodes) if (node) await onProduct(node);
  }
}

const Q_MEMBERS = `query members($id: ID!, $after: String) { collection(id: $id) { products(first: 250, after: $after) {
  pageInfo { hasNextPage endCursor } nodes { id title vendor } } } }`;

/** A collection of another brand (Royalcraft, Richmond, Giner y Colomer…) is never renamed by this brand's names, even if its title has the same word */
async function belongsToBrand(gql, client, c, plan, book) {
  const own = (plan.rules || []).map(m => book.rules.find(r => r.type === 'range' && r.from === m.from && r.to === m.to)).filter(Boolean);
  const pool = own.length ? own : book.rules;
  const vendors = new Set(pool.map(r => r.vendor && N.norm(N.storeVendor(r.vendor))).filter(Boolean));
  if (!vendors.size) return { ok: true };
  const d = (await gql(client, Q_MEMBERS, { id: c.id, after: null })).collection.products;   // first 250 is plenty to tell the brand
  if (!d.nodes.length) return { ok: true };           // empty: nothing to tell it apart by
  if (d.nodes.some(m => vendors.has(N.norm(m.vendor)))) return { ok: true };
  return { ok: false, vendor: d.nodes[0].vendor };
}

const passes = (rule, title, condition = rule.condition) => {
  const t = String(title).toLowerCase(), c = String(condition).toLowerCase();
  return { EQUALS: t === c, CONTAINS: t.includes(c), STARTS_WITH: t.startsWith(c), ENDS_WITH: t.endsWith(c) }[rule.relation] ?? false;
};
const words = rule => `title ${String(rule.relation).toLowerCase().replace(/_/g, ' ')} "${rule.condition}"`;

/**
 * Automated collections that pick products by a title word which is being renamed.
 *   replace — every product in it that used the old word is being renamed
 *   add     — some keep the old name and the collection takes "any condition": keep the old one, add the new one
 *   by hand — some keep the old name and the collection needs "all conditions"
 */
async function ruleChanges(gql, client, c, titleRules, products, book) {
  const changes = [], manual = [];
  const members = [];
  let after = null;
  do {
    const d = (await gql(client, Q_MEMBERS, { id: c.id, after })).collection.products;
    members.push(...d.nodes);
    after = d.pageInfo.hasNextPage ? d.pageInfo.endCursor : null;
  } while (after);
  const renamed = new Map(products.map(p => [p.id, p.after.title]));
  for (const rule of titleRules) {
    const to = N.swapText(rule.condition, book.rules);
    const leaving = members.filter(m => renamed.has(m.id) && passes(rule, m.title) && !passes(rule, renamed.get(m.id)));
    const staying = members.filter(m => !renamed.has(m.id) && passes(rule, m.title));
    const isRange = book.rules.some(r => r.type === 'range' && N.has(rule.condition, r.from));
    // a single chair's name only matters here when a product of this collection is being renamed
    if (!leaving.length && !isRange) continue;
    if (c.rules.some(r => /METAFIELD/.test(r.column)) || !['EQUALS', 'CONTAINS', 'STARTS_WITH', 'ENDS_WITH'].includes(rule.relation)) {
      manual.push(`Condition ${words(rule)} uses the old name and can't be changed automatically: change it to "${to}" in Shopify.`);
      continue;
    }
    const change = { relation: rule.relation, from: rule.condition, to };
    if (!staying.length) changes.push({ ...change, mode: 'replace' });
    else if (c.disjunctive) changes.push({ ...change, mode: 'add' });
    else manual.push(`Condition ${words(rule)} was left as it is: ${staying.length} product(s) here keep the old name (${staying.slice(0, 5).map(m => m.title).join('; ')}). Tick "search the whole store" to rename them too, or change the condition in Shopify.`);
  }
  return { changes, manual };
}

/** The collection's conditions with the changes made (only ones that are a swap of a listed name) */
function newRules(current, changes, book) {
  const out = current.map(({ column, relation, condition }) => ({ column, relation, condition }));
  let done = 0;
  for (const ch of changes) {
    const i = out.findIndex(r => r.column === 'TITLE' && r.relation === ch.relation && r.condition === ch.from);
    if (i < 0 || ch.to !== N.swapText(ch.from, book.rules)) continue;
    if (ch.mode === 'add') out.push({ ...out[i], condition: ch.to }); else out[i] = { ...out[i], condition: ch.to };
    done++;
  }
  return done ? out : null;
}

/**
 * Read-only preview. With a product file, only those products are read, unless wholeStore is asked for
 * (that also finds the same names on products that are not in the file). Collections and menus are always checked.
 */
async function scan(gql, client, book, writer, progress = () => {}, { wholeStore = false } = {}) {
  const products = [], collections = [], menus = [], skipped = [];
  let seen = 0;
  const wanted = Object.keys(book.products || {});
  const fileOnly = !wholeStore && wanted.length > 0;
  const found = new Set();
  const look = async node => {
    const p = shape(node);
    const cfsId = cfsIdOf(p);
    // another colour's product can carry a listed SKU too: only the product's own id counts
    if (fileOnly && !book.products[cfsId]) return;
    if (book.products?.[cfsId]) found.add(cfsId);
    const plan = await planProduct(p, book, writer);
    if (plan) products.push({ id: p.id, cfsId, sku: p.sku, status: p.status, updatedAt: p.updatedAt, before: { title: p.title, handle: p.handle, seo: p.seo, descriptionHtml: p.descriptionHtml }, ...plan });
    if (++seen % (fileOnly ? 8 : 100) === 0) progress(`Read ${seen} products…`);
  };
  if (fileOnly) await listed(gql, client, wanted, look);
  else await all(gql, client, Q_PRODUCTS, 'products', look);
  // a "Humz X" collection next to an "Urban Deco X" one is a leftover copy: the Urban Deco one takes the new name
  const colNodes = [];
  await all(gql, client, Q_COLLECTIONS, 'collections', async node => { colNodes.push(node); });
  const titles = new Set(colNodes.map(n => N.norm(n.title)));
  const leftover = c => /^humz\s+/i.test(c.title) && titles.has(N.norm(c.title.replace(/^humz\s+/i, 'Urban Deco ')));
  for (const node of colNodes) {
    const c = shapeCol(node);
    if (leftover(c)) continue;
    const plan = planCollection(c, book.rules, book.collections);
    if (!plan) continue;
    const brand = await belongsToBrand(gql, client, c, plan, book);
    if (!brand.ok) { skipped.push({ id: c.id, title: c.title, vendor: brand.vendor }); continue; }
    const rc = plan.titleRules.length ? await ruleChanges(gql, client, c, plan.titleRules, products, book) : { changes: [], manual: [] };
    const manual = [...plan.manual, ...rc.manual];
    if (plan.after || rc.changes.length || manual.length) {
      collections.push({ id: c.id, before: { title: c.title, handle: c.handle, seo: c.seo, descriptionHtml: c.descriptionHtml }, ...plan, ruleChanges: rc.changes, manual });
    }
  }
  try {
    const d = await gql(client, Q_MENUS);
    const walk = (menu, items) => { for (const i of items || []) { if (N.mentions(i.title, book.rules).length) menus.push({ menu: menu, item: i.title }); walk(menu, i.items); } };
    for (const m of d.menus.nodes) walk(m.title, m.items);
  } catch (e) { menus.push({ menu: '(could not read menus)', item: e.message }); }
  let shop = '';
  try { shop = (await gql(client, 'query shopUrl { shop { primaryDomain { url } } }')).shop?.primaryDomain?.url || ''; } catch (_) { /* the log then has paths only */ }
  const missing = wanted.filter(id => !found.has(id)).map(id => ({ id, title: book.products[id].title }));
  return { shop, products, collections, menus, productsRead: seen, fileOnly, inFile: wanted.length, found: found.size, missing, otherBrand: skipped };
}

/** New handle must be free; otherwise Shopify would refuse or add a number */
async function handleTaken(gql, client, kind, handle, id) {
  const q = kind === 'product'
    ? `query h($q: String!) { products(first: 5, query: $q) { nodes { id handle } } }`
    : `query h($q: String!) { collections(first: 5, query: $q) { nodes { id handle } } }`;
  const d = await gql(client, q, { q: `handle:${handle}` });
  return d[`${kind}s`].nodes.some(n => n.handle === handle && n.id !== id);
}

/** The saved "before" is written through onBefore BEFORE anything changes, so a half-done product can still be undone */
async function applyProduct(gql, client, { id, edits = {}, updatedAt }, book, writer, { dryRun = true, onBefore = () => {} } = {}) {
  const p = shape((await gql(client, Q_PRODUCT, { id })).product);
  if (!p) return { status: 'error', message: 'Product no longer exists' };
  if (updatedAt && p.updatedAt !== updatedAt) return { status: 'skipped', message: `Changed since the preview, run the preview again · ${p.title}` };
  const plan = await planProduct(p, book, writer);
  if (!plan) return { status: 'skipped', message: `No old name left · ${p.title}` };
  const after = { ...plan.after, title: edits.title?.trim() || plan.after.title,
    seo: { title: edits.seoTitle?.trim() || plan.after.seo.title, description: edits.seoDescription?.trim() || plan.after.seo.description } };
  const { problemsIn } = require('./plan');
  const problems = problemsIn(after, N.rulesFor(p, book.rules), p.title);
  if (problems.length) return { status: 'error', message: `${problems.join('; ')} · ${p.title}` };
  if (after.handle !== p.handle && await handleTaken(gql, client, 'product', after.handle, p.id)) return { status: 'error', message: `The URL /${after.handle} is already used · ${p.title}` };
  const message = `${p.title} → ${after.title}`;
  if (dryRun) return { status: 'dry_run', message };
  onBefore({ kind: 'product', id: p.id,
    before: { title: p.title, handle: p.handle, descriptionHtml: p.descriptionHtml, seo: p.seo },
    metafields: plan.metafields.map(m => ({ namespace: m.namespace, key: m.key, type: m.type, value: m.before })),
    media: plan.media.map(m => ({ id: m.id, alt: m.before })) });
  const warnings = await writeProduct(gql, client, p.id, after, p.handle, plan.metafields, plan.media);
  return { status: warnings.length ? 'updated with warnings' : 'updated', message: [message, ...warnings].join(' · '), manual: plan.manual };
}

async function writeProduct(gql, client, id, fields, oldHandle, metafields, media) {   // → warnings
  const product = { id, title: fields.title, descriptionHtml: fields.descriptionHtml, seo: { title: fields.seo?.title || '', description: fields.seo?.description || '' } };
  if (fields.handle !== oldHandle) Object.assign(product, { handle: fields.handle, redirectNewHandle: true });
  check((await gql(client, M_PRODUCT, { product })).productUpdate, 'Product');
  const warnings = [];
  for (const mf of metafields) {
    const { namespace, key, value } = mf;
    const type = mf.type === 'string' ? (String(value).includes('\n') ? 'multi_line_text_field' : 'single_line_text_field') : mf.type;
    try { check((await gql(client, M_SET, { m: [{ ownerId: id, namespace, key, type, value }] })).metafieldsSet, 'Metafield'); }
    catch (e) { warnings.push(`metafield ${namespace}.${key} not updated (${e.message})`); }
  }
  if (media.length) check((await gql(client, M_FILES, { files: media.map(m => ({ id: m.id, alt: m.alt || '' })) })).fileUpdate, 'Photo alt text');
  return warnings;
}

async function writeCollection(gql, client, id, fields, oldHandle) {
  const input = { id, title: fields.title, descriptionHtml: fields.descriptionHtml, seo: { title: fields.seo?.title || '', description: fields.seo?.description || '' } };
  if (fields.handle !== oldHandle) Object.assign(input, { handle: fields.handle, redirectNewHandle: true });
  if (fields.ruleSet) input.ruleSet = fields.ruleSet;
  check((await gql(client, M_COLLECTION, { input })).collectionUpdate, 'Collection');
}

async function applyCollection(gql, client, { id, ruleChanges: wanted = [] }, book, { dryRun = true, onBefore = () => {} } = {}) {
  const c = shapeCol((await gql(client, Q_COLLECTION, { id })).collection);
  if (!c) return { status: 'error', message: 'Collection no longer exists' };
  const plan = planCollection(c, book.rules, book.collections);
  if (plan && !(await belongsToBrand(gql, client, c, plan, book)).ok) return { status: 'skipped', message: `Another brand's collection, left alone · ${c.title}` };
  // the conditions were worked out in the preview, before the products were renamed
  const rules = newRules(c.rules, wanted, book);
  if (!plan?.after && !rules) return { status: 'skipped', message: `Nothing left to change · ${c.title}` };
  const after = { ...(plan?.after || c) };
  if (after.handle !== c.handle && await handleTaken(gql, client, 'collection', after.handle, c.id)) return { status: 'error', message: `The URL /${after.handle} is already used · ${c.title}` };
  const ruleSet = list => ({ appliedDisjunctively: c.disjunctive, rules: list.map(({ column, relation, condition }) => ({ column, relation, condition })) });
  if (rules) after.ruleSet = ruleSet(rules); else delete after.ruleSet;
  const message = [plan?.after ? `Collection ${c.title} → ${after.title}` : `Collection ${c.title}`, ...(rules ? wanted.map(w => `condition "${w.from}" ${w.mode === 'add' ? 'also' : 'now'} "${w.to}"`) : [])].join(' · ');
  if (dryRun) return { status: 'dry_run', message };
  onBefore({ kind: 'collection', id: c.id, before: { title: c.title, handle: c.handle, descriptionHtml: c.descriptionHtml, seo: c.seo, ...(rules && { ruleSet: ruleSet(c.rules) }) } });
  await writeCollection(gql, client, c.id, after, c.handle);
  return { status: 'updated', message, manual: plan?.manual || [] };
}

/** Put one saved entry back (title, URL, description, SEO, metafields, alt text) */
async function undoEntry(gql, client, e) {
  if (e.kind === 'collection') {
    const c = (await gql(client, Q_COLLECTION, { id: e.id })).collection;
    if (!c) throw new Error('Collection no longer exists');
    await writeCollection(gql, client, e.id, e.before, c.handle);
  } else {
    const p = (await gql(client, Q_PRODUCT, { id: e.id })).product;
    if (!p) throw new Error('Product no longer exists');
    await writeProduct(gql, client, e.id, e.before, p.handle, e.metafields || [], e.media || []);
  }
  return `Put back: ${e.before.title}`;
}

module.exports = { loadBook, saveBook, scan, applyProduct, applyCollection, undoEntry };
