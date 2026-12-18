/**
 * Shopify side of renaming. Every function takes (gql, client) so tests can use a fake.
 * The name book lives in a shop metafield (ud_app.name_book): Render wipes its disk on restart.
 */
const { planProduct, planCollection } = require('./plan');
const N = require('./nameBook');

const NS = 'ud_app', KEY = 'name_book';
const Q_BOOK = `query { shop { id metafield(namespace: "${NS}", key: "${KEY}") { value } } }`;
const M_SET = `mutation s($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { userErrors { field message } } }`;

const PRODUCT_FIELDS = `id title handle vendor productType status tags descriptionHtml updatedAt seo { title description }
  options { name values }
  metafields(first: 60) { nodes { namespace key type value } }
  media(first: 30) { nodes { id alt } }`;
const Q_PRODUCTS = `query p($after: String) { products(first: 8, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${PRODUCT_FIELDS} } } }`;
const Q_PRODUCT = `query one($id: ID!) { product(id: $id) { ${PRODUCT_FIELDS} } }`;
const Q_COLLECTIONS = `query c($after: String) { collections(first: 50, after: $after) { pageInfo { hasNextPage endCursor }
  nodes { id title handle descriptionHtml seo { title description } ruleSet { rules { column relation condition } } } } }`;
const Q_COLLECTION = `query oc($id: ID!) { collection(id: $id) { id title handle descriptionHtml seo { title description } ruleSet { rules { column relation condition } } } }`;
const Q_MENUS = `query { menus(first: 50) { nodes { title items { title items { title items { title } } } } } }`;
const M_PRODUCT = `mutation u($product: ProductUpdateInput!) { productUpdate(product: $product) { product { id handle } userErrors { field message } } }`;
const M_COLLECTION = `mutation cu($input: CollectionInput!) { collectionUpdate(input: $input) { collection { id handle } userErrors { field message } } }`;
const M_FILES = `mutation f($files: [FileUpdateInput!]!) { fileUpdate(files: $files) { userErrors { field message } } }`;

const check = (r, what) => { if (r?.userErrors?.length) throw new Error(`${what}: ${r.userErrors.map(e => e.message).join('; ')}`); };
const shape = p => p && ({ ...p, metafields: p.metafields?.nodes || [], media: (p.media?.nodes || []).filter(m => m.id) });
const shapeCol = c => c && ({ ...c, rules: c.ruleSet?.rules || [] });

async function loadBook(gql, client) {
  const d = await gql(client, Q_BOOK);
  if (!d.shop.metafield?.value) return { shopId: d.shop.id, rules: [] };
  const rules = JSON.parse(d.shop.metafield.value);   // unreadable = stop, never import with old names
  return { shopId: d.shop.id, rules: rules.filter(r => r.from && r.to) };
}

async function saveBook(gql, client, rules) {
  const { shopId } = await loadBook(gql, client);
  const r = await gql(client, M_SET, { m: [{ ownerId: shopId, namespace: NS, key: KEY, type: 'json', value: JSON.stringify(rules) }] });
  check(r.metafieldsSet, 'Saving the name list');
}

async function all(gql, client, query, root, onPage) {
  let after = null;
  do {
    const d = await gql(client, query, { after });
    for (const n of d[root].nodes) await onPage(n);
    after = d[root].pageInfo.hasNextPage ? d[root].pageInfo.endCursor : null;
  } while (after);
}

/** Read-only: every product, collection and menu item that still uses an old name (audit, preview and "check names") */
async function scan(gql, client, book, writer, progress = () => {}) {
  const products = [], collections = [], menus = [];
  let seen = 0;
  await all(gql, client, Q_PRODUCTS, 'products', async node => {
    const p = shape(node);
    const plan = await planProduct(p, book, writer);
    if (plan) products.push({ id: p.id, status: p.status, updatedAt: p.updatedAt, before: { title: p.title, handle: p.handle, seo: p.seo }, ...plan });
    if (++seen % 100 === 0) progress(`Read ${seen} products…`);
  });
  await all(gql, client, Q_COLLECTIONS, 'collections', async node => {
    const c = shapeCol(node), plan = planCollection(c, book);
    if (plan) collections.push({ id: c.id, before: { title: c.title, handle: c.handle }, ...plan });
  });
  try {
    const d = await gql(client, Q_MENUS);
    const walk = (menu, items) => { for (const i of items || []) { if (N.mentions(i.title, book).length) menus.push({ menu: menu, item: i.title }); walk(menu, i.items); } };
    for (const m of d.menus.nodes) walk(m.title, m.items);
  } catch (e) { menus.push({ menu: '(could not read menus)', item: e.message }); }
  return { products, collections, menus, productsRead: seen };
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
  const problems = problemsIn(after, N.rulesFor(p, book));
  if (problems.length) return { status: 'error', message: `${problems.join('; ')} · ${p.title}` };
  if (after.handle !== p.handle && await handleTaken(gql, client, 'product', after.handle, p.id)) return { status: 'error', message: `The URL /${after.handle} is already used · ${p.title}` };
  const message = `${p.title} → ${after.title}`;
  if (dryRun) return { status: 'dry_run', message };
  onBefore({ kind: 'product', id: p.id,
    before: { title: p.title, handle: p.handle, descriptionHtml: p.descriptionHtml, seo: p.seo },
    metafields: plan.metafields.map(m => ({ namespace: m.namespace, key: m.key, type: m.type, value: m.before })),
    media: plan.media.map(m => ({ id: m.id, alt: m.before })) });
  await writeProduct(gql, client, p.id, after, p.handle, plan.metafields, plan.media);
  return { status: 'updated', message, manual: plan.manual };
}

async function writeProduct(gql, client, id, fields, oldHandle, metafields, media) {
  const product = { id, title: fields.title, descriptionHtml: fields.descriptionHtml, seo: { title: fields.seo?.title || '', description: fields.seo?.description || '' } };
  if (fields.handle !== oldHandle) Object.assign(product, { handle: fields.handle, redirectNewHandle: true });
  check((await gql(client, M_PRODUCT, { product })).productUpdate, 'Product');
  for (let i = 0; i < metafields.length; i += 25) {
    const m = metafields.slice(i, i + 25).map(({ namespace, key, type, value }) => ({ ownerId: id, namespace, key, type, value }));
    check((await gql(client, M_SET, { m })).metafieldsSet, 'Metafields');
  }
  if (media.length) check((await gql(client, M_FILES, { files: media.map(m => ({ id: m.id, alt: m.alt || '' })) })).fileUpdate, 'Photo alt text');
}

async function writeCollection(gql, client, id, fields, oldHandle) {
  const input = { id, title: fields.title, descriptionHtml: fields.descriptionHtml, seo: { title: fields.seo?.title || '', description: fields.seo?.description || '' } };
  if (fields.handle !== oldHandle) Object.assign(input, { handle: fields.handle, redirectNewHandle: true });
  check((await gql(client, M_COLLECTION, { input })).collectionUpdate, 'Collection');
}

async function applyCollection(gql, client, { id }, book, { dryRun = true, onBefore = () => {} } = {}) {
  const c = shapeCol((await gql(client, Q_COLLECTION, { id })).collection);
  if (!c) return { status: 'error', message: 'Collection no longer exists' };
  const plan = planCollection(c, book);
  if (!plan?.after) return { status: 'skipped', message: `No old name left · ${c.title}` };
  if (plan.after.handle !== c.handle && await handleTaken(gql, client, 'collection', plan.after.handle, c.id)) return { status: 'error', message: `The URL /${plan.after.handle} is already used · ${c.title}` };
  const message = `Collection ${c.title} → ${plan.after.title}`;
  if (dryRun) return { status: 'dry_run', message };
  onBefore({ kind: 'collection', id: c.id, before: { title: c.title, handle: c.handle, descriptionHtml: c.descriptionHtml, seo: c.seo } });
  await writeCollection(gql, client, c.id, plan.after, c.handle);
  return { status: 'updated', message, manual: plan.manual };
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
