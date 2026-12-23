/**
 * One product / collection → what would change. Pure logic (the writer is passed in).
 *   product: { title, handle, vendor, productType, tags, descriptionHtml, seo: { title, description },
 *              metafields: [{ namespace, key, type, value, ownerId }], media: [{ id, alt }], options: [{ name, values }] }
 */
const N = require('./nameBook');
const { colourWords } = require('../colourMatch');
const { clip } = require('./writers/templates');

const TEXT_TYPES = new Set(['single_line_text_field', 'multi_line_text_field', 'list.single_line_text_field', 'rich_text_field', 'string']);   // 'string' = Shopify's old text type
// the SEO title / description themselves: written through the product's SEO fields
const SEO_MF = new Set(['global.title_tag', 'global.description_tag']);
const MATERIALS = /\b(marble|oak|pine|wood|wooden|walnut|acacia|mango|glass|metal|steel|leather|fabric|velvet|linen|boucle|ceramic|stone|concrete|rattan)\b/i;

/** Title "4 x Diego Dining Chair - Swivel | Grey Leather | …" → pack, noun, lead (material/colour), other features */
function factsFrom(product, rules) {
  // the heading takes the name that comes first in the title (the range, not the chair inside a set)
  const at = r => { const i = String(product.title).toLowerCase().indexOf(r.from.toLowerCase()); return i < 0 ? Infinity : i; };
  const main = [...rules].sort((a, b) => at(a) - at(b))[0];
  const parts = String(product.title).split(/\s+[-–—]\s+|\s*\|\s*/).map(s => s.trim()).filter(Boolean);
  const pack = (parts[0].match(/^(\d+\s*x\s+|set of \d+\s+)/i) || [''])[0];
  const stripped = parts[0].slice(pack.length);
  let noun = stripped;
  noun = noun.replace(new RegExp(`(^|\\s)${main.from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s|$)`, 'i'), '$1');
  noun = N.swapText(noun, rules);
  noun = noun.replace(/^\s*urban deco\s+/i, '').replace(/\s+/g, ' ').trim() || product.productType || '';
  const rest = parts.slice(1).map(p => N.swapText(p, rules));
  const leadAt = rest.findIndex(p => !/available|legs?\b|sizes?\b/i.test(p) && (MATERIALS.test(p) || colourWords(p).size));
  const lead = leadAt >= 0 ? rest.splice(leadAt, 1)[0] : '';
  const option = re => (product.options || []).filter(o => re.test(o.name)).flatMap(o => o.values).filter(v => !/default/i.test(v));
  const mf = key => (product.metafields || []).find(m => m.namespace === 'custom' && m.key === key)?.value || '';
  return {
    name: main.to, pack: pack ? `${pack.trim()} ` : '', noun, lead, features: rest,
    material: mf('material'), colours: option(/colou?r|finish|shade/i), sizes: option(/size/i),
    body: N.swapHtml(product.descriptionHtml, rules),
  };
}

function metafieldChanges(metafields, rules) {
  const changes = [], manual = [];
  for (const m of metafields || []) {
    if (m.namespace === 'ud_brand_import' || SEO_MF.has(`${m.namespace}.${m.key}`) || !N.mentions(m.value, rules).length) continue;
    // rich text is JSON: swap only the "value" strings so links are not touched
    if (m.type === 'rich_text_field') {
      const value = JSON.stringify(JSON.parse(m.value), (k, v) => (k === 'value' && typeof v === 'string' ? N.swapText(v, rules) : v));
      if (value !== JSON.stringify(JSON.parse(m.value))) changes.push({ ...m, before: m.value, value });
    } else if (TEXT_TYPES.has(m.type)) changes.push({ ...m, before: m.value, value: N.swapText(m.value, rules) });
    else manual.push(`Not renamed automatically: metafield ${m.namespace}.${m.key} (type ${m.type}) contains "${m.value}". Edit it on the product in Shopify.`);
  }
  return { changes, manual };
}

/** CFS product id: custom.iproductid, else the first variant's UD-{id} SKU */
function cfsIdOf(product) {
  const mf = (product.metafields || []).find(m => m.namespace === 'custom' && m.key === 'iproductid')?.value;
  return /^\d+$/.test(String(mf || '')) ? String(mf) : (String(product.sku || '').match(/^UD-(\d+)/i) || [])[1] || null;
}

/** The team's own title and description from the sheet, in the shape a writer returns */
function fromSheet(row) {
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return {
    title: row.title, descriptionHtml: row.description ? `<p>${esc(row.description)}</p>` : null,
    seoTitle: clip(row.title, 70), seoDescription: clip(row.description || row.title, 160),
  };
}

/** Everything that would change on a product, or null when nothing applies. book: { rules, products, useSheetText } */
async function planProduct(product, book, writer) {
  const rules = N.rulesFor(product, book.rules);
  const row = book.products?.[cfsIdOf(product)];
  // Templates write the text, unless staff chose the sheet's, or the sheet's change can't be read as a name swap
  // (a product that already carries a new name was renamed before: leave it)
  const unread = row && !rules.length && !book.rules.some(r => N.has(product.title, r.to));
  const sheet = row && product.title !== row.title && (book.useSheetText || unread) ? fromSheet(row) : null;
  if (!rules.length && !sheet) return null;
  // Already renamed once (the title carries a new name), or only an edited name is left: swap words, never rewrite again
  const inTitle = rules.filter(r => N.has(product.title, r.from));
  const swapOnly = !sheet && (inTitle.length ? inTitle.every(r => r.renamed) : rules.some(r => N.has(product.title, r.to)));
  const written = sheet || (swapOnly ? {
    title: N.swapText(product.title, rules), descriptionHtml: null,
    seoTitle: N.swapText(product.seo?.title || '', rules), seoDescription: N.swapText(product.seo?.description || '', rules),
  } : await writer.write(factsFrom(product, rules)));
  if (written.descriptionHtml === null) written.descriptionHtml = N.swapHtml(product.descriptionHtml, rules);
  const mf = metafieldChanges(product.metafields, rules);
  const after = {
    title: written.title, handle: N.swapHandle(product.handle, rules), descriptionHtml: written.descriptionHtml,
    seo: { title: written.seoTitle, description: written.seoDescription },
  };
  const media = (product.media || []).filter(m => N.mentions(m.alt, rules).length).map(m => ({ id: m.id, before: m.alt, alt: N.swapText(m.alt, rules) }));
  const manual = [...mf.manual];
  for (const o of product.options || []) if (o.values.some(v => N.mentions(v, rules).length)) manual.push(`Not renamed automatically: option "${o.name}" has a value with the old name (${o.values.filter(v => N.mentions(v, rules).length).join(', ')}). Rename it in Shopify.`);
  if (swapOnly && !mf.changes.length && !media.length && after.title === product.title && after.handle === product.handle
    && after.descriptionHtml === String(product.descriptionHtml ?? '') && after.seo.title === (product.seo?.title || '') && after.seo.description === (product.seo?.description || '')) return null;
  return {
    rules: rules.map(r => ({ from: r.from, to: r.to })), writer: sheet ? 'sheet' : writer.id, after, sheetTitle: row?.title || null, metafields: mf.changes, media, manual,
    problems: problemsIn(after, rules, product.title),
  };
}

/** Old name left anywhere, or new name missing → not safe to apply */
function problemsIn(after, rules, oldTitle) {
  const text = [after.title, after.handle, after.descriptionHtml.replace(/<[^>]*>/g, ' '), after.seo?.title, after.seo?.description].join(' \n ');
  const out = N.mentions(text, rules).map(n => `"${n}" is still there`);
  if (rules.some(r => N.has(oldTitle, r.from)) && !rules.some(r => N.has(after.title, r.to))) out.push(`The title does not contain "${rules.map(r => r.to).join('" or "')}"`);
  return out;
}

/** Collections are renamed by range rules only. collection: { title, handle, descriptionHtml, seo, rules: [{column, condition}] } */
function planCollection(c, book, named = []) {
  const res = planCollectionByWord(c, book);
  const hit = N.collectionHit(c.title, named);
  if (!hit) return res;
  // the team's own range name, description and SEO text (a collection already carrying the new name is left)
  const after = {
    title: N.brandPrefix(c.title) + hit.to, handle: N.slug(hit.to), descriptionHtml: hit.descriptionHtml || c.descriptionHtml || '',
    seo: { title: hit.seoTitle || `${hit.to} Furniture Collection`, description: hit.seoDescription || `Shop the ${hit.to} furniture collection.` },
  };
  return { rules: res?.rules || [], manual: res?.manual || [], titleRules: res?.titleRules || [], after, writer: 'sheet' };
}

function planCollectionByWord(c, book) {
  const rules = book.filter(r => r.type === 'range' && N.has(c.title, r.from)).sort((a, b) => b.from.length - a.from.length);
  const titleRules = (c.rules || []).filter(r => r.column === 'TITLE' && N.mentions(r.condition, book).length);
  if (!rules.length && !titleRules.length) return null;
  // whether any product really leaves is checked against the store (see scan)
  const manual = [];
  if (!rules.length) return { after: null, manual, rules: [], titleRules };
  const title = N.swapText(c.title, rules);
  return {
    rules: rules.map(r => ({ from: r.from, to: r.to })), manual, titleRules,
    after: {
      title, handle: N.swapHandle(c.handle, rules), descriptionHtml: N.swapHtml(c.descriptionHtml, rules),
      seo: {
        title: c.seo?.title ? N.swapText(c.seo.title, rules) : `${title} Furniture Collection`,
        description: c.seo?.description ? N.swapText(c.seo.description, rules) : `Shop the ${title} furniture collection. Matching pieces, ordered online.`,
      },
    },
  };
}

module.exports = { factsFrom, cfsIdOf, planProduct, planCollection, metafieldChanges, problemsIn };
