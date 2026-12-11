/**
 * Brand import — pure logic (no network). Tested in test/brandImport.test.js.
 *
 * CFS builds a Shopify-format product CSV per brand:
 *   shopifyPrdCsvExportByBrand.php?brand=<id>  → a page with a link /exports/shopify_export-<brand>-<id>-<ts>.csv
 * Rows are grouped by Handle: the first row has the product fields, later rows add variants / images.
 *
 * Owner decisions (Step 1, 30 Nov – 1 Dec 2026):
 *   - products are always DRAFT (CSV Status / Published ignored)
 *   - price exactly as CFS gives it; compare-at NOT in Shopify's compare-at box (no "on sale"),
 *     kept in the variant metafield custom.cfs_compare_at_price
 *   - barcodes imported when they are valid GTINs (EAN-13 etc.); bad ones skipped and listed
 *   - Type → Shopify category from utils/categoryMap.js (same as existing products)
 *   - "Default" colours fixed with utils/defaultColour.js (same-sku, cfs-name, title)
 *   - products with repeated option combinations are skipped (manual set-up)
 *   - duplicate = handle exists OR one of the product's OWN SKUs exists (sibling SKUs repeat on purpose)
 *   - tags = file tags + main CFS category names (departments and seasonal names left out)
 *   - seasonal / sale category names are never used
 */
const { findDefaults, isDefault } = require('./defaultColour');
const { categoryFor } = require('./categoryMap');
const { colourWords } = require('./colourMatch');

// ── Export page ──────────────────────────────────────────────────────────────
const EXPORT_PAGE = id => `https://www.choicefurnituresuperstore.co.uk/shopifyPrdCsvExportByBrand.php?brand=${encodeURIComponent(id)}`;
const CFS_BASE = 'https://www.choicefurnituresuperstore.co.uk';

/** The CSV link on the export page (absolute) or null */
function exportLinkFrom(html) {
  const m = String(html || '').match(/(?:https?:\/\/[^"'<>\s]*)?\/exports\/shopify_export-[^"'<>\s]+?\.csv/i);
  if (!m) return null;
  return /^https?:/i.test(m[0]) ? m[0] : CFS_BASE + m[0];
}
/** "Shopify Export — Kelston House (ID: 249)" → { name, id } */
function brandFromPage(html) {
  const t = String(html || '').match(/Shopify Export\s*[—–-]\s*([^<(]+?)\s*\(ID:\s*(\d+)\)/i);
  return t ? { name: decodeEntities(t[1].trim()), id: Number(t[2]) } : null;
}
/** shopify_export-kelston-house-249-1796043045.csv → { brandSlug, id, date } */
function fileInfo(name) {
  const m = String(name || '').match(/shopify_export-(.+)-(\d+)-(\d{9,})\.csv/i);
  if (!m) return null;
  return { brandSlug: m[1], id: Number(m[2]), date: new Date(Number(m[3]) * 1000).toISOString().slice(0, 10) };
}

// ── Brand name matching ──────────────────────────────────────────────────────
const normBrand = s => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
/** brands: [{id, vendor}] → { exact: brand|null, close: [brand] } */
function matchBrand(input, brands) {
  const q = normBrand(input);
  if (!q) return { exact: null, close: [] };
  const exact = brands.find(b => normBrand(b.vendor) === q) || null;
  const close = exact ? [] : brands.filter(b => { const n = normBrand(b.vendor); return n.includes(q) || q.includes(n); });
  return { exact, close };
}
/** Vendors in the store that look like this one but aren't spelt the same */
function similarVendors(vendor, storeVendors) {
  const v = normBrand(vendor).replace(/\s/g, '');
  return storeVendors.filter(s => {
    const w = normBrand(s).replace(/\s/g, '');
    // same name spelt differently, or one contains the other ("Kelston" / "Kelston House")
    return s !== vendor && (w === v || (Math.min(v.length, w.length) > 4 && (w.includes(v) || v.includes(w))));
  });
}
/** Two-letter code for the "Urban Deco XX {Category}" collections */
const KNOWN_CODES = { 'modum': 'MO', 'alf italia': 'AI', 'giner y colomer': 'GC', 'eleonora': 'EL', 'kelston house': 'KH',
  'nordal': 'NO', 'willis and gambier': 'WG', 'mindy brownes': 'MB', 'house nordic': 'HN', 'actona': 'AC', 'j line': 'JL',
  'richmond interiors': 'RI', 'livingfurn': 'LF', 'humz': 'UD', 'urban deco': 'UD' };
function brandCode(vendor) {
  const n = normBrand(vendor);
  if (KNOWN_CODES[n]) return KNOWN_CODES[n];
  const w = n.split(' ').filter(x => x && x !== 'and' && x !== 'y');
  return (w.length > 1 ? w[0][0] + w[1][0] : (w[0] || 'XX').slice(0, 2)).toUpperCase();
}

// ── CSV → products ───────────────────────────────────────────────────────────
const REQUIRED_COLUMNS = ['Handle', 'Title', 'Vendor', 'Option1 Name', 'Option1 Value', 'Variant SKU', 'Variant Price', 'Image Src'];

function decodeEntities(s) {
  return String(s ?? '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(Number(n)));
}
const t = v => String(v ?? '').trim();

/** Check columns / brand / products of a parsed file. Returns problems[] (empty = OK). */
function checkFile(rows, { vendor } = {}) {
  const problems = [];
  const cols = rows.length ? Object.keys(rows[0]) : [];
  const missing = REQUIRED_COLUMNS.filter(c => !cols.includes(c));
  if (missing.length) problems.push(`The file is missing these columns: ${missing.join(', ')}. Is it the CFS Shopify export?`);
  const products = new Set(rows.map(r => t(r.Handle)).filter(Boolean));
  if (!products.size) problems.push('The file has no products.');
  if (vendor && !missing.includes('Vendor')) {
    const vendors = [...new Set(rows.map(r => t(r.Vendor)).filter(Boolean))];
    const other = vendors.filter(v => normBrand(v) !== normBrand(vendor));
    if (vendors.length && other.length === vendors.length) problems.push(`This file is for ${other.join(', ')}, not ${vendor}. Please use the file for the brand you are importing.`);
  }
  return problems;
}

const MF_COL_RE = /\(product\.metafields\.([^.]+)\.([^)]+)\)\s*$/;
const GOOGLE_COLS = {
  'Google Shopping / Google Product Category': ['mm-google-shopping', 'google_product_category'],
  'Google Shopping / Gender': ['mm-google-shopping', 'gender'],
  'Google Shopping / Age Group': ['mm-google-shopping', 'age_group'],
  'Google Shopping / MPN': ['global', 'MPN'],
  'Google Shopping / Condition': ['mm-google-shopping', 'condition'],
  'Google Shopping / Custom Product': ['mm-google-shopping', 'custom_product'],
  'Google Shopping / Custom Label 0': ['mm-google-shopping', 'custom_label_0'],
  'Google Shopping / Custom Label 1': ['mm-google-shopping', 'custom_label_1'],
  'Google Shopping / Custom Label 2': ['mm-google-shopping', 'custom_label_2'],
  'Google Shopping / Custom Label 3': ['mm-google-shopping', 'custom_label_3'],
  'Google Shopping / Custom Label 4': ['mm-google-shopping', 'custom_label_4'],
};
const splitList = (s, sep) => t(s).split(sep).map(x => t(x)).filter(Boolean);

/** Rows (objects keyed by column) → products in file order */
function groupProducts(rows) {
  const byHandle = new Map();
  for (const r of rows) {
    const handle = t(r.Handle);
    if (!handle) continue;
    let p = byHandle.get(handle);
    if (!p) {
      p = {
        handle, title: decodeEntities(t(r.Title)), body: r['Body (HTML)'] ?? '', vendor: t(r.Vendor), type: t(r.Type),
        fileCategory: t(r['Product Category']), tags: splitList(r.Tags, ','),
        seoTitle: decodeEntities(t(r['SEO Title'])), seoDescription: decodeEntities(t(r['SEO Description'])),
        optionNames: [t(r['Option1 Name']), t(r['Option2 Name']), t(r['Option3 Name'])].filter(Boolean),
        range: t(r['Mapped Range Name']), categories: splitList(r['Mapped Categories'], '|'),
        metafields: {}, variants: [], images: [],
      };
      for (const [col, val] of Object.entries(r)) {
        const v = t(val);
        if (!v) continue;
        const m = col.match(MF_COL_RE);
        if (m) p.metafields[`${m[1]}.${m[2]}`] = String(val).replace(/\r\n/g, '\n').trim();
        else if (GOOGLE_COLS[col]) p.metafields[GOOGLE_COLS[col].join('.')] = v;
      }
      byHandle.set(handle, p);
    }
    const sku = t(r['Variant SKU']);
    const values = [t(r['Option1 Value']), t(r['Option2 Value']), t(r['Option3 Value'])].slice(0, Math.max(1, p.optionNames.length));
    if (sku || t(r['Variant Price'])) {
      p.variants.push({
        sku, values, price: t(r['Variant Price']), compareAt: t(r['Variant Compare At Price']),
        barcode: t(r['Variant Barcode']), policy: t(r['Variant Inventory Policy']).toLowerCase() === 'continue' ? 'CONTINUE' : 'DENY',
        taxable: t(r['Variant Taxable']).toLowerCase() !== 'false', requiresShipping: t(r['Variant Requires Shipping']).toLowerCase() !== 'false',
        tracked: t(r['Variant Inventory Tracker']) !== '' || true, variantImage: t(r['Variant Image']),
      });
    }
    const src = t(r['Image Src']);
    if (src) p.images.push({ src, position: Number(r['Image Position']) || p.images.length + 1, alt: t(r['Image Alt Text']) });
  }
  const out = [...byHandle.values()];
  for (const p of out) p.images.sort((a, b) => a.position - b.position);
  return out;
}

// ── Categories, tags, collections ────────────────────────────────────────────
const SEASONAL_RE = /\b(sale|sales|black friday|cyber monday|christmas|xmas|clearance|boxing day|easter|half price|deal|deals|offer|offers)\b/i;
const DEPARTMENT_RE = /^(living room|dining room|bedroom|home office|hallway|kitchen|bathroom) furniture$/i;
const isSeasonal = n => SEASONAL_RE.test(n);
const isDepartment = n => DEPARTMENT_RE.test(String(n).trim());

/** main = first two names (seasonal removed); real = main minus departments; other = the rest */
function categoryGroups(p) {
  const clean = p.categories.filter(n => !isSeasonal(n));
  const main = clean.slice(0, 2);
  return { main, real: main.filter(n => !isDepartment(n)), other: clean.slice(2) };
}
/** All usable category names in order (for the blank-Type fallback) */
const categoryOrder = p => p.categories.filter(n => !isSeasonal(n) && !isDepartment(n));

// ── Existing collection rules (the store's smart collections, read with the app's API version) ──
// store collection: { title, smart, disjunctive, rules: [{ column, relation, condition }] }
const RULE_COLUMNS = new Set(['TAG', 'TITLE', 'TYPE', 'VENDOR']);
const NEGATIVE = new Set(['NOT_EQUALS', 'NOT_CONTAINS']);
const PROMO_TAGS = new Set(['best sellers', 'clearance', 'no_coupon']);
// room / style collections ("All Bedroom", "Oak Furniture") — a product only in these still needs a category collection
const ROOM_RE = /^((all )?(dining|dining room|bedroom|living|living room|garden)|home office|.+ furniture)$/i;
const lc = s => String(s || '').toLowerCase();
/** Store collections from older callers only have tags / vendors lists → turn them into rules */
const withRules = c => (c.rules ? c : { ...c, disjunctive: !!c.disjunctive,
  rules: [...(c.tags || []).map(t => ({ column: 'TAG', relation: 'EQUALS', condition: t })), ...(c.vendors || []).map(v => ({ column: 'VENDOR', relation: 'EQUALS', condition: v }))] });
/** Collections that would take any product (promotions, "everything but X", empty or unreadable rules) aren't real homes */
const isHomeCollection = c => c.smart && (c.rules || []).length > 0 && c.rules.every(r => RULE_COLUMNS.has(r.column))
  && c.rules.some(r => !NEGATIVE.has(r.relation)) && !c.rules.some(r => r.column === 'TAG' && PROMO_TAGS.has(lc(r.condition)));
function ruleMatches(r, p) {
  const field = r.column === 'TITLE' ? p.title : r.column === 'TYPE' ? p.type : r.column === 'VENDOR' ? p.vendor : null;
  const cond = lc(r.condition);
  if (r.column === 'TAG') return r.relation === 'EQUALS' ? (p.tags || []).some(t => lc(t) === cond) : null;
  switch (r.relation) {
    case 'EQUALS': return lc(field) === cond;
    case 'NOT_EQUALS': return lc(field) !== cond;
    case 'CONTAINS': return lc(field).includes(cond);
    case 'NOT_CONTAINS': return !lc(field).includes(cond);
    case 'STARTS_WITH': return lc(field).startsWith(cond);
    case 'ENDS_WITH': return lc(field).endsWith(cond);
    default: return null;
  }
}
/** Would Shopify put this product ({ title, tags, vendor, type }) in this smart collection? */
function collectionMatches(c, p) {
  c = withRules(c);
  if (!isHomeCollection(c)) return false;
  const res = c.rules.map(r => ruleMatches(r, p));
  if (res.includes(null)) return false;
  return c.disjunctive ? res.some(Boolean) : res.every(Boolean);
}
/** Existing smart collections the product joins: { category: [titles], room: [titles] } */
function homesFor(p, store) {
  const hit = store.filter(c => collectionMatches(c, p)).map(c => c.title);
  return { category: hit.filter(t => !ROOM_RE.test(t.trim())), room: hit.filter(t => ROOM_RE.test(t.trim())) };
}
/** Tags that existing (not brand-only) smart collections pick products up by: lower case → the store's spelling */
function storeTagSet(store) {
  const out = new Map();
  for (const c of store.map(withRules)) {
    if (!isHomeCollection(c) || c.rules.some(r => r.column === 'VENDOR')) continue;
    for (const r of c.rules) if (r.column === 'TAG' && r.relation === 'EQUALS' && !isSeasonal(r.condition)) out.set(lc(r.condition), r.condition);
  }
  return out;
}
// Title words → the tag existing products of that kind carry (only used when a store collection uses that tag)
const TITLE_TAGS = [
  [t => /\bvases?\b/i.test(t), 'Vases'], [t => /\bclocks?\b/i.test(t), 'Clocks'], [t => /\btable lamps?\b/i.test(t), 'Table Lamps'],
  [t => /\bfloor lamps?\b/i.test(t), 'Floor Lamps'], [t => /\bwall (lamps?|lights?)\b/i.test(t), 'Wall Lamps'], [t => /\bpendant\b/i.test(t), 'Pendant Lights'],
  [t => /\brugs?\b/i.test(t), 'Rugs'], [t => /\bthrows?\b/i.test(t), 'Throws'], [t => /\bwall shel(f|ves)\b/i.test(t), 'Wall Shelves'],
  [t => /\bmirrors?\b/i.test(t) && !/mirrored|table/i.test(t), 'Mirrors'],   // same exclusions as the store's "Mirror" collection
];
const DECOR_CATEGORY = /^(decorative items|home accessories|serving trays|candle holders( and lanterns)?|sculptures|wall art|ornaments)$/i;
const DECOR_TITLE = /\b(trays?|sculptures?|candle|candles|lanterns?|wall art|jars?|bottles?|ornaments?|figurines?|bowls?|accessory box|storage box|decor)\b/i;

/**
 * Tags for the product: the file's tags + the 2 main CFS category names + the range,
 * and — only when an existing collection uses that exact tag (storeTags) —
 *   other CFS category names ("Hall Cabinets" listed 3rd), the title-word tag ("Vase" → Vases)
 *   and "Decorative Items" for decor pieces (trays, sculptures, candle holders…).
 */
const FURNITURE_TITLE = /\b(tables?(?! runners?)|chairs?|footstools?|pouff?es?|poufs?|sofas?|racks?|trunks?|cabinets?|stools?|benches|bench|beds?|desks?|bookcases?|sideboards?|wardrobes?|trolley|headboards?|shelving)\b/i;
const isFurniture = p => /^furniture\b/i.test(p.type || '') || FURNITURE_TITLE.test(p.title || '');

function tagsFor(p, { storeTags } = {}) {
  const out = [], seen = new Set();
  const furniture = isFurniture(p);
  const add = x => {
    const k = lc(x);
    if (!x || seen.has(k) || isSeasonal(x)) return;
    if (furniture && k === 'decorative items') return;   // CFS lists pouffes / trunks / coat racks there; it would put them in Home Decor
    seen.add(k); out.push(x);
  };
  for (const x of [...p.tags, ...categoryGroups(p).real]) add(x);
  if (p.range) add(p.range);   // range collections are smart: tag = "{Brand} {Range}"
  if (storeTags && storeTags.size) {
    const known = n => storeTags.get(lc(n));
    for (const n of categoryGroups(p).other) if (known(n) && !isDepartment(n)) add(known(n));
    for (const [test, tag] of TITLE_TAGS) if (known(tag) && test(p.title)) add(known(tag));
    const decor = !furniture && (p.categories.some(n => DECOR_CATEGORY.test(n.trim())) || DECOR_TITLE.test(p.title));
    if (decor && known('Decorative Items')) add(known('Decorative Items'));
  }
  return out;
}

const normTitle = s => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
const singular = s => s.replace(/\b(\w+?)(ies)\b/g, '$1y').replace(/\b(\w+?)(es|s)\b/g, (m, a, b) => (b === 'es' && /(ch|sh|x|ss)$/.test(a) ? a : a + (b === 'es' ? 'e' : '')));

/** Ranges: "Nordal Side Table" is really a brand + category group, "Modum Krystal" is a real range */
const CATEGORY_WORDS = /\b(beds|chests?|tables?|chairs?|units?|cabinets?|sideboards?|stools?|benches|lamps?|mirrors?|rugs|lightings?|lighting|desks?|wardrobes|bookcases?|headboards|trunks|armchairs?|sofas?|accessories|assorted|seating|clocks|mugs|photo frames?|consoles?|furniture|hooks|shelves|racks|vases|candles?|cushions|throws|baskets|planters|ornaments|sets|covers)\b/i;
function rangeShortName(range, vendor) {
  const r = t(range), prefixes = [vendor, vendor.replace(/\s+y\s+/i, ' Y '), vendor.replace(/\s/g, '')];
  for (const pf of prefixes) if (pf && r.toLowerCase().startsWith(pf.toLowerCase() + ' ')) return r.slice(pf.length + 1).trim();
  return r;
}
const isBrandCategoryRange = short => CATEGORY_WORDS.test(short) && !/\b(bedroom|dining|living)$/i.test(short);

/**
 * Collections this batch needs.
 *   store: [{ id, title, handle, smart, tags: [tag rules], vendors: [vendor rules] }]
 *   rangeOwners: Map normTitle(store collection title) → Set of vendors of its products (for clashes)
 * Returns [{ key, kind: 'category'|'range'|'brand-category', group: 'main'|'other'|'range',
 *            title, status: 'exists'|'near'|'new', existing?, near?, smart, rule?, ticked, products: [handles] }]
 */
function planCollections(products, { vendor, code, store = [], rangeOwners = new Map(), names = {} }) {
  store = store.map(withRules);
  // code UD = Urban Deco's own brand (Humz): its collections are "Urban Deco {Range}", never with a code, and an existing one is used as it is
  const own = normBrand(code) === 'ud';
  const byTitle = new Map(store.map(c => [normTitle(c.title), c]));
  // existing smart collections that take a product by this tag alone ("Bar Table and Stools" takes tag Barstools OR …)
  const byTag = new Map();
  for (const c of store) {
    if (!isHomeCollection(c) || c.rules.some(r => r.column === 'VENDOR') || !(c.disjunctive || c.rules.length === 1)) continue;
    for (const r of c.rules) if (r.column === 'TAG' && r.relation === 'EQUALS' && !byTag.has(normTitle(r.condition))) byTag.set(normTitle(r.condition), c);
  }
  const near = title => {
    const s = singular(normTitle(title));
    return store.find(c => singular(normTitle(c.title)) === s && normTitle(c.title) !== normTitle(title)) || null;
  };
  const out = new Map();
  const add = (key, make, handle) => {
    if (!out.has(key)) out.set(key, { ...make(), products: [] });
    if (!out.get(key).products.includes(handle)) out.get(key).products.push(handle);
  };
  const lookup = title => {
    const ex = byTitle.get(normTitle(title)) || byTag.get(normTitle(title));
    if (ex) return { status: 'exists', existing: { id: ex.id, title: ex.title, handle: ex.handle, smart: !!ex.smart } };
    const n = near(title);
    if (n) return { status: 'near', near: { id: n.id, title: n.title, handle: n.handle, smart: !!n.smart } };
    return { status: 'new' };
  };

  for (const p of products) {
    const g = categoryGroups(p);
    for (const name of g.real) {
      add(`cat:${normTitle(name)}`, () => {
        const l = lookup(name);
        // existing manual collection → add the product (ticked); existing smart → joins by tag; new → offered unticked
        return { key: `cat:${normTitle(name)}`, kind: 'category', group: 'main', title: name, ...l, smart: l.status === 'new' ? true : !!(l.existing || l.near).smart,
          rule: { tags: [name] }, ticked: l.status === 'exists' && !l.existing.smart };
      }, p.handle);
    }
    for (const name of g.other) {
      add(`cat:${normTitle(name)}`, () => {
        const l = lookup(name);
        return { key: `cat:${normTitle(name)}`, kind: 'category', group: 'other', title: name, ...l, smart: l.status === 'new' ? true : !!(l.existing || l.near).smart,
          rule: { tags: [name] }, ticked: false };
      }, p.handle);
    }
    if (p.range) {
      const short = own ? rangeShortName(rangeShortName(p.range, vendor), COLLECTION_BRAND) : rangeShortName(p.range, vendor);
      if (isBrandCategoryRange(short)) {
        // brand + category: "Urban Deco NO Side Tables" = tag (the product's main category) + vendor
        // one CFS range = one collection, named like CFS with the brand code: "Urban Deco EL Assorted" (tag = the CFS range)
        const title = own ? `Urban Deco ${short}` : `Urban Deco ${code} ${short}`;
        add(`bc:${normTitle(title)}`, () => {
          // else one that already takes exactly this CFS range ("Urban Deco Lounge Sets", made before "sets" counted as a category word)
          const ex = byTitle.get(normTitle(title)) || store.find(c => c.smart && c.rules.length === 1 && c.rules[0].column === 'TAG' && lc(c.rules[0].condition) === lc(p.range));
          return { key: `bc:${normTitle(title)}`, kind: 'brand-category', group: 'range', title: ex ? ex.title : title, cfsRange: p.range,
            status: ex ? 'exists' : 'new', existing: ex ? { id: ex.id, title: ex.title, handle: ex.handle, smart: !!ex.smart } : undefined,
            smart: true, rule: { tags: [p.range] }, ticked: !ex };
        }, p.handle);
      } else {
        // smart, like the other brands' ranges: tag = "{Brand} {Range}" (the export's range, which every product carries as a tag)
        const ours = c => !!c && c.smart && c.rules.some(r => r.column === 'TAG' && lc(r.condition) === lc(p.range));
        const owned = c => {   // an existing collection with this title is ours if it uses our range tag, or (manual) only holds our products
          if (c.smart) return ours(c);
          const owners = rangeOwners.get(normTitle(c.title));
          if (!owners) return true;   // products not looked up yet
          return [...owners].some(v => normBrand(v) === normBrand(vendor));   // an EMPTY manual collection is not ours either
        };
        let title = `Urban Deco ${short}`;
        const ex = byTitle.get(normTitle(title));
        const clash = !own && !!ex && !owned(ex);   // name taken by another brand's range → add the brand code, like the store's own ("Urban Deco LT Roma")
        if (clash) title = `Urban Deco ${code} ${short}`;
        const ex2 = byTitle.get(normTitle(title)) || store.find(ours) || null;
        add(`rg:${normTitle(title)}`, () => ({ key: `rg:${normTitle(title)}`, kind: 'range', group: 'range', title: ex2 ? ex2.title : title, cfsRange: p.range,
          clashWith: clash ? ex.title : null,
          status: ex2 ? 'exists' : 'new', existing: ex2 ? { id: ex2.id, title: ex2.title, handle: ex2.handle, smart: !!ex2.smart } : undefined,
          smart: ex2 ? !!ex2.smart : true, rule: { tags: [p.range] }, ticked: !ex2 || !ex2.smart }), p.handle);
      }
    }
  }
  for (const c of out.values()) {
    // a collection this import made earlier is recognised by its marker, even after it was renamed
    const made = store.find(x => x.record && x.record.key === c.key && normBrand(x.record.vendor) === normBrand(vendor));
    if (made) {
      Object.assign(c, { title: made.title, status: 'exists', existing: { id: made.id, title: made.title, handle: made.handle, smart: !!made.smart }, near: undefined, clashWith: null, smart: !!made.smart, ticked: false, appMade: true });
      continue;
    }
    // a name staff typed for a collection that is not made yet
    const name = names[c.key];
    if (!name) continue;
    const ex = byTitle.get(normTitle(name));
    Object.assign(c, { defaultTitle: c.title, renamed: true, title: ex ? ex.title : name, clashWith: null, near: undefined,
      status: ex ? 'exists' : 'new', existing: ex ? { id: ex.id, title: ex.title, handle: ex.handle, smart: !!ex.smart } : undefined,
      smart: ex ? !!ex.smart : true, ticked: !ex || !ex.smart });
  }
  return [...out.values()];
}

/** Urban Deco's own brand (UD, i.e. Humz): CFS range names and tags "Humz X" become "Urban Deco X" in the store. Other brands: unchanged. */
function ownTags(p, brand) {
  if (normBrand(brand?.code) !== 'ud' || !t(brand.vendor)) return p;
  const re = new RegExp(`^${t(brand.vendor).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+`, 'i');
  const swap = x => String(x).replace(re, `${COLLECTION_BRAND} `);
  return { ...p, range: p.range ? swap(p.range) : p.range, tags: p.tags.map(swap) };
}

/** Compare the collections the import made for a brand with the CFS ranges in the plan: what to keep, fix, create and remove */
function matchRanges(planned, store, vendor) {
  const mine = store.filter(c => c.record && normBrand(c.record.vendor) === normBrand(vendor) && ['range', 'brand-category'].includes(c.record.kind));
  const used = new Set(), keep = [], rerule = [], create = [], other = [];
  const tagOnly = (c, tag) => !!c.smart && c.rules.length === 1 && c.rules[0].column === 'TAG' && lc(c.rules[0].condition) === lc(tag);
  const ranges = planned.filter(c => c.group === 'range' && c.cfsRange);
  const rest = [];
  for (const e of ranges) {
    const m = mine.find(c => !used.has(c.id) && tagOnly(c, e.cfsRange));
    if (m) { used.add(m.id); keep.push({ e, c: m }); } else rest.push(e);
  }
  for (const e of rest) {
    const m = mine.find(c => !used.has(c.id) && normTitle(c.title) === normTitle(e.title));
    if (m) { used.add(m.id); if (m.smart && m.record.kind === 'brand-category') rerule.push({ e, c: m }); else keep.push({ e, c: m }); continue; }
    const theirs = store.find(c => !mine.includes(c) && (normTitle(c.title) === normTitle(e.title) || tagOnly(c, e.cfsRange)));
    if (theirs) other.push({ e, c: theirs }); else create.push({ e });
  }
  const unused = mine.filter(c => !used.has(c.id));
  // only the category splits are ever removed; a named range that matches nothing is left for staff to look at
  return { ranges, keep, rerule, create, other, remove: unused.filter(c => c.record.kind === 'brand-category'), check: unused.filter(c => c.record.kind !== 'brand-category') };
}

/** "Clearance - Moda Smoke Mirrored Dressing Table": clearance listings are never imported */
const isClearance = title => /^\s*clearance\b/i.test(String(title || ''));

/**
 * Where Urban Deco's own collections end, read from the products in them.
 * items = the numbered collections in order: [{ n: sort number, vendors: [vendor of a few of their products] }].
 * A collection whose products include one of `allowed` (Urban Deco, Humz) is Urban Deco's own; the first one whose products
 * all belong to another brand ends the block. Empty collections say nothing. Returns { end, stopped }.
 */
function ownBlockEnd(items, allowed) {
  const ok = new Set(allowed.map(normBrand));
  let end = null;
  for (const it of items) {
    const vs = (it.vendors || []).map(normBrand).filter(Boolean);
    if (!vs.length) continue;
    if (vs.some(v => ok.has(v))) end = it.n; else return { end, stopped: true };
  }
  return { end, stopped: false };
}

/** The vendor the products get in Shopify. Urban Deco's own brand (code UD, i.e. Humz) is always "Urban Deco". */
const productVendor = brand => (normBrand(brand?.code) === 'ud' ? COLLECTION_BRAND : brand.vendor);

/** Handle for a new collection, e.g. "Urban Deco NO Side Tables" → "urban-deco-no-side-tables" */
const handleize = s => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// ── Metafields ───────────────────────────────────────────────────────────────
/** Value from the CSV → the definition's type. Returns { value } or { skip: reason } */
function convertMetafield(raw, type) {
  const v = String(raw ?? '').trim();
  if (!v) return { skip: 'empty' };
  switch (type) {
    case 'single_line_text_field': return { value: v.replace(/\s*\n\s*/g, ' ') };
    case 'multi_line_text_field': return { value: v };
    case 'number_integer': { const n = Number(v); return Number.isInteger(n) ? { value: String(n) } : { skip: `"${v}" is not a whole number` }; }
    case 'number_decimal': { const n = Number(v); return Number.isFinite(n) ? { value: String(n) } : { skip: `"${v}" is not a number` }; }
    case 'boolean': { const l = v.toLowerCase(); if (['true', 'yes', '1'].includes(l)) return { value: 'true' }; if (['false', 'no', '0'].includes(l)) return { value: 'false' }; return { skip: `"${v}" is not yes/no` }; }
    case 'url': return /^https?:\/\/\S+$/i.test(v) ? { value: v } : { skip: `"${v}" is not a web address` };
    case 'date': return /^\d{4}-\d{2}-\d{2}$/.test(v) ? { value: v } : { skip: `"${v}" is not a date` };
    case 'json': try { JSON.parse(v); return { value: v }; } catch (_) { return { skip: 'not valid JSON' }; }
    case 'list.single_line_text_field': return { value: JSON.stringify(v.split(',').map(x => x.trim()).filter(Boolean)) };
    default: return { skip: `type ${type} can't be imported from the file` };
  }
}
/**
 * Product metafields to write.
 *   defs: Map "ns.key" → type  (the store's product metafield definitions)
 * Keys without a definition are written only when they are ones existing products use without one
 * (global.MPN, mm-google-shopping.*) — as single-line text, the same as those products.
 */
const NO_DEF_OK = /^(global\.MPN|mm-google-shopping\.[a-z_0-9]+)$/;
function productMetafields(p, defs) {
  const out = [], skipped = [];
  for (const [nk, raw] of Object.entries(p.metafields)) {
    const [namespace, ...rest] = nk.split('.');
    const key = rest.join('.');
    let type = defs.get(nk);
    if (!type) {
      if (NO_DEF_OK.test(nk)) type = 'single_line_text_field';
      else { skipped.push({ key: nk, reason: 'no definition in the store' }); continue; }
    }
    let val = raw;
    if (nk === 'mm-google-shopping.condition') val = raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();   // "new" → "New"
    if (nk === 'mm-google-shopping.custom_product') val = String(raw).toLowerCase();
    const c = convertMetafield(val, type);
    if (c.skip) { if (c.skip !== 'empty') skipped.push({ key: nk, reason: c.skip }); continue; }
    out.push({ namespace, key, type, value: c.value });
  }
  return { metafields: out, skipped };
}

// ── Barcodes ─────────────────────────────────────────────────────────────────
/** GTIN-8/12/13/14 with a correct check digit → 'EAN' (13) / 'UPC' (12) / 'GTIN'; else null + reason */
function checkBarcode(raw) {
  const s = String(raw || '').trim();
  if (!s) return { ok: false, empty: true };
  if (/e\+/i.test(s)) return { ok: false, reason: `"${s}" was turned into a number by Excel (E+)` };
  if (!/^\d{8}$|^\d{12,14}$/.test(s)) return { ok: false, reason: `"${s}" is not 8, 12, 13 or 14 digits` };
  if (/^(\d)\1+$/.test(s) || /0{6}$/.test(s)) return { ok: false, reason: `"${s}" looks like a placeholder` };
  const d = s.split('').map(Number), check = d.pop();
  let sum = 0;
  d.reverse().forEach((x, i) => { sum += x * (i % 2 === 0 ? 3 : 1); });
  if ((10 - (sum % 10)) % 10 !== check) return { ok: false, reason: `"${s}" has a wrong check digit` };
  return { ok: true, value: s, type: s.length === 13 ? 'EAN' : s.length === 12 ? 'UPC' : 'GTIN' };
}

// ── SKUs / own colour / duplicates ───────────────────────────────────────────
const parseSku = sku => { const m = /^UD-(\d+)(?:-(\d+))?$/i.exec(String(sku || '').trim()); return m ? { cfsId: m[1], varId: m[2] || null } : null; };
/** The product's own CFS product id: custom.iproductid, else the first variant's */
function ownCfsId(p) {
  const iid = t(p.metafields['custom.iproductid']);
  if (/^\d+$/.test(iid)) return iid;
  return parseSku(p.variants[0]?.sku)?.cfsId || null;
}
/** SKUs that make this product (its own colour) — used for the duplicate check */
function ownSkus(p) {
  const own = ownCfsId(p);
  const skus = p.variants.filter(v => parseSku(v.sku)?.cfsId === own).map(v => v.sku);
  return skus.length ? skus : p.variants.slice(0, 1).map(v => v.sku).filter(Boolean);
}
/** Own colour's variants first, then the rest in file order */
function orderVariants(p) {
  const own = ownCfsId(p);
  const mine = p.variants.filter(v => parseSku(v.sku)?.cfsId === own);
  return [...mine, ...p.variants.filter(v => !mine.includes(v))];
}

// ── "Default" colours ────────────────────────────────────────────────────────
const COLOUR_OPT_RE = /colou?r|finish|shade/i;
const titleCaseWords = s => String(s).toLowerCase().replace(/\b([a-z])/g, (m, c) => c.toUpperCase())
  .replace(/(?!^)\b(And|Of|With|Y)\b/g, w => w.toLowerCase());
/** The first run of colour/finish words in a CFS title ("Lune Natural Mango Wood…" → "Natural Mango") */
function titleColourWords(title) {
  const words = String(title || '').split(/\s+/);
  let run = [];
  for (const w of words) {
    const clean = w.replace(/[^A-Za-z-]/g, '');
    if (clean && colourWords(clean).size) run.push(clean);
    else if (run.length) break;
  }
  return run.length && run.length <= 3 ? titleCaseWords(run.join(' ')) : '';
}
/**
 * Fix "Default" option values before creating.
 *   products: all products of the file (sibling pages are a source: same SKU with a real colour)
 *   cfsName(sku): CFS product / variant name for a SKU (from the brand's stock feed), or null
 * Returns Map handle → { renames: { [optionIndex]: { from, to } }, needs: [{ option, reason }], notes }
 */
function fixDefaults(products, { cfsName = () => null, edits = {} } = {}) {
  const skuHomes = new Map();
  for (const p of products) {
    for (const v of p.variants) {
      if (!v.sku) continue;
      const opts = p.optionNames.map((n, i) => ({ name: n, value: v.values[i] }));
      if (!skuHomes.has(v.sku)) skuHomes.set(v.sku, []);
      skuHomes.get(v.sku).push({ handle: p.handle, title: p.title, status: 'FILE', options: opts });
    }
  }
  const out = new Map();
  for (const p of products) {
    const shaped = {
      id: p.handle, title: p.title, handle: p.handle, vendor: p.vendor, iid: ownCfsId(p),
      options: p.optionNames.map((name, i) => ({ id: String(i), name, optionValues: [...new Set(p.variants.map(v => v.values[i]).filter(x => x !== undefined && x !== ''))].map(n => ({ id: n, name: n })) })),
      variants: p.variants.map(v => ({ id: v.sku, sku: v.sku, selectedOptions: p.optionNames.map((n, i) => ({ name: n, value: v.values[i] })) })),
    };
    const rows = findDefaults(shaped, { skuHomes, cfsName });
    const res = { renames: {}, needs: [], notes: [] };
    for (const r of rows) {
      const idx = Number(r.optionId);
      const isColour = COLOUR_OPT_RE.test(r.optionName);
      const taken = new Set((r.otherValues || []).map(x => x.toLowerCase()));
      const free = v => v && !isDefault(v) && !taken.has(v.toLowerCase());
      const edited = edits[p.handle]?.[r.optionName];
      if (edited) { res.renames[idx] = { from: r.current, to: edited, source: 'typed by staff', confidence: 'staff' }; continue; }
      // 1. the product's own colour metafield (plan source 1)
      const mfColour = isColour ? t(p.metafields['custom.color']) || t(p.metafields['custom.filt_color']) : '';
      if (free(mfColour)) { res.renames[idx] = { from: r.current, to: mfColour, source: 'custom.color', confidence: 'high' }; continue; }
      // 2. defaultColour.js: same SKU on a sibling page / CFS name / title "… - Colour"
      const val = r.action === 'merge' ? r.mergeInto : r.suggestion;
      if (val && r.confidence !== 'clash' && r.confidence !== 'none') {
        res.renames[idx] = { from: r.current, to: val, source: (r.sources || []).join(' + '), confidence: r.confidence };
        res.notes.push(...(r.notes || []));
        continue;
      }
      // 3. CFS finish name (e.g. "Silver Birch", "Olmo Tabacco") — only for the colour option
      const finish = isColour ? t(p.metafields['custom.finish']) : '';
      if (free(finish) && finish.length <= 40) { res.renames[idx] = { from: r.current, to: titleCaseWords(finish), source: 'custom.finish', confidence: 'medium' }; continue; }
      // 4. colour words in the title ("Lune Natural Mango Wood Dining Table" → "Natural Mango")
      const tc = isColour ? titleColourWords(p.title) : '';
      if (free(tc)) { res.renames[idx] = { from: r.current, to: tc, source: 'title colour words', confidence: 'low' }; continue; }
      res.needs.push({ option: r.optionName, reason: (r.notes || []).join('; ') || 'no colour found' });
    }
    out.set(p.handle, res);
  }
  return out;
}
/** Option values after the Default fix */
function fixedValues(p, fix) {
  return p.variants.map(v => v.values.map((val, i) => (fix?.renames[i] && val === fix.renames[i].from ? fix.renames[i].to : val)));
}

// ── Finish + Style ───────────────────────────────────────────────────────────
// CFS sells one colour in several styles (Volare: Walnut → "Buffet Sideboard Only" / "Mirror Only" / …),
// but the file squashes them into one colour option, so several variants end up with the same colour.
// Only for products with ONE option whose repeated variants are really different CFS styles.
const STYLE_OPTIONS = ['Finish', 'Style'];
/** → null (not this pattern) or { optionNames, values: [[finish, style]…], rows: [{ sku, fileValue, fixedColour, finish, style, source }] } */
function styleLayout(p, fix, { styleOf = () => null, styleEdits = {}, finishEdits = {} } = {}) {
  if (p.optionNames.length !== 1 || p.variants.length < 2) return null;
  const colours = fixedValues(p, fix).map(v => v[0] || '');
  const count = new Map();
  colours.forEach(c => count.set(lc(c), (count.get(lc(c)) || 0) + 1));
  const groups = new Map();   // colour → indexes of the variants sharing it
  colours.forEach((c, i) => { if (count.get(lc(c)) > 1) { if (!groups.has(lc(c))) groups.set(lc(c), []); groups.get(lc(c)).push(i); } });
  if (!groups.size) return null;
  const style = [], source = [];
  for (const idx of groups.values()) {
    const fromFeed = idx.map(i => t(styleOf(p.variants[i].sku)));
    const named = fromFeed.filter(Boolean);
    if (new Set(named.map(lc)).size !== named.length) return null;   // same style twice → real duplicates, not styles
    if (!named.length && new Set(idx.map(i => Number(p.variants[i].price))).size < idx.length) return null;   // no names and same prices
    idx.forEach((i, k) => { style[i] = fromFeed[k] || `Style ${k + 1}`; source[i] = fromFeed[k] ? 'CFS' : 'placeholder'; });
  }
  // variants with their own colour (Venetian Grey): their CFS style, else the style with the same price, else the first style
  const grouped = [...groups.values()].flat();
  p.variants.forEach((v, i) => {
    if (style[i]) return;
    const own = t(styleOf(v.sku));
    const same = grouped.find(j => Number(p.variants[j].price) === Number(v.price));
    style[i] = own || style[same !== undefined ? same : grouped[0]];
    source[i] = own ? 'CFS' : same !== undefined ? 'same price' : 'first style';
  });
  p.variants.forEach((v, i) => { const e = t(styleEdits[v.sku]); if (e) { style[i] = e; source[i] = 'typed by staff'; } });
  // "Walnut Buffet" (from the CFS product name) → "Walnut": drop words that are part of that colour's style names
  const finishFrom = [];
  const own = ownCfsId(p), cfsFinish = t(p.metafields?.['custom.finish']);
  const finish = colours.map((c, i) => {
    const e = t(finishEdits[p.variants[i].sku]);
    if (e) { finishFrom[i] = 'typed by staff'; return e; }
    const r = fix?.renames?.[0];
    if (!groups.has(lc(c))) {
      // the product's own colour: "Grey" in the file, "Venetian Grey" as the CFS finish name → use the finish name
      if (parseSku(p.variants[i].sku)?.cfsId === own && cfsFinish && lc(cfsFinish) !== lc(c)
        && new RegExp(`\\b${lc(c).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(lc(cfsFinish))) { finishFrom[i] = 'CFS finish name'; return cfsFinish; }
      return c;
    }
    if (!r || p.variants[i].values[0] !== r.from || r.source === 'typed by staff') return c;
    const words = new Set(groups.get(lc(c)).flatMap(j => lc(style[j]).split(/\s+/)));
    return c.split(/\s+/).filter(w => !words.has(lc(w))).join(' ') || c;
  });
  return {
    optionNames: STYLE_OPTIONS,
    values: finish.map((f, i) => [f, style[i]]),
    rows: p.variants.map((v, i) => ({ sku: v.sku, fileValue: v.values[0], fixedColour: colours[i], finish: finish[i], finishFrom: finishFrom[i] || '',
      style: style[i], source: source[i] })),
  };
}
/** The product as it will be created: two options, values already final (use with fix = null) */
function applyLayout(p, layout) {
  return { ...p, optionNames: layout.optionNames,
    variants: p.variants.map((v, i) => ({ ...v, values: layout.values[i], fileColour: layout.rows[i].fileValue, fixedColour: layout.rows[i].fixedColour })) };
}

/**
 * Colour still "Default" on every variant and nothing found (no CFS finish / colour, staff left it empty):
 * create the product without a colour option — Shopify's "Title: Default Title" when no option is left.
 * null when a variant has a real colour, or the variants would only differ by colour.
 */
function dropUnknownColour(p, fix) {
  const ci = p.optionNames.findIndex(n => COLOUR_OPT_RE.test(n));
  if (ci < 0) return null;
  const vals = fixedValues(p, fix);
  if (!vals.every(v => isDefault(v[ci]))) return null;
  const keep = p.optionNames.map((_, i) => i).filter(i => i !== ci);
  const rest = vals.map(v => keep.map(i => v[i]));
  if (keep.length && new Set(rest.map(v => v.join(' / '))).size !== rest.length) return null;
  if (!keep.length && p.variants.length > 1) return null;
  return { ...p, optionNames: keep.length ? keep.map(i => p.optionNames[i]) : ['Title'],
    variants: p.variants.map((v, k) => ({ ...v, values: keep.length ? rest[k] : ['Default Title'], fileColour: v.values[ci] })) };
}

// ── Range images (the CFS ranges export: vTitle, vImage, eStatus) ────────────
// Same picture and size (600×600, "3-" prefix) as the existing Urban Deco range collections
const RANGE_IMAGE_BASE = 'https://images.choicefurnituresuperstore.co.uk/images';
const rangeImageUrl = (brandId, file) => `${RANGE_IMAGE_BASE}/${brandId}/3-${file}`;
/** normTitle(range title) → { title, image, status } — Active ranges win over Display / Trade / Inactive ones with the same name */
function rangeImageIndex(rows) {
  const rank = s => ({ active: 0, display: 1, trade: 2 }[lc(s)] ?? 3);
  const out = new Map();
  for (const r of rows) {
    const title = decodeEntities(t(r.vTitle)), image = t(r.vImage);
    if (!title || !image) continue;
    const k = normTitle(title), prev = out.get(k);
    if (!prev || rank(r.eStatus) < rank(prev.status)) out.set(k, { title, image, status: t(r.eStatus) });
  }
  return out;
}

// ── Checks ───────────────────────────────────────────────────────────────────
const isUrl = s => /^https?:\/\/[^\s]+$/i.test(String(s || ''));
/** Problems that stop a product (errors) and things to look at (warnings) */
function checkProduct(p, { fix, existsHandles = new Set(), existsSkus = new Set(), category } = {}) {
  const errors = [], warnings = [];
  if (!p.title) errors.push('No title');
  if (!p.variants.length) errors.push('No variants');
  const vals = fixedValues(p, fix);
  p.variants.forEach((v, i) => {
    if (!v.sku) errors.push(`Variant ${i + 1} has no SKU`);
    else if (!parseSku(v.sku)) errors.push(`SKU "${v.sku}" is not in the UD-{product}[-{variant}] format`);
    if (!v.price || !Number.isFinite(Number(v.price))) errors.push(`${v.sku || `Variant ${i + 1}`} has no price`);
    else if (v.compareAt && Number(v.compareAt) <= Number(v.price)) warnings.push(`${v.sku}: compare-at £${v.compareAt} is not above the price £${v.price}`);
  });
  const combos = new Map();
  vals.forEach((vs, i) => { const k = vs.join(' / '); combos.set(k, (combos.get(k) || 0) + 1); });
  const dup = [...combos].filter(([, n]) => n > 1).map(([k]) => k);
  if (dup.length) {
    const groups = dup.map(k => ({ value: k, n: vals.filter(vs => vs.join(' / ') === k).length }));
    errors.push(`Repeated option values: ${groups.slice(0, 3).map(g => `${g.n} variants would all be "${g.value}"`).join('; ')}${groups.length > 3 ? '…' : ''}`
      + ' — Shopify needs every variant to have a different value (see "Why" and the variant list below)');
  }
  // Shopify's own "Title: Default Title" (product without options) is not a missing colour
  if (vals.some(vs => vs.some((x, i) => isDefault(x) && !/^title$/i.test(p.optionNames[i] || '')))) errors.push('Needs a colour: the own colour is still "Default"');
  if (p.images.some(im => !isUrl(im.src))) warnings.push('Some photo links in the file are not web addresses');
  if (!t(p.body)) warnings.push('No description');
  if (!category) warnings.push(`No Shopify category found for Type "${p.type || '(blank)'}" — left empty`);
  if (existsHandles.has(p.handle)) errors.push('Already in the store (same handle)');
  const ownHit = ownSkus(p).filter(s => existsSkus.has(s));
  if (ownHit.length) errors.push(`Already in the store (SKU ${ownHit.join(', ')})`);
  return { errors, warnings };
}

// ── Stock ────────────────────────────────────────────────────────────────────
/** stock: Map sku → brand stock record (utils/brands.buildBrandStock). Variant and product metafields + quantity. */
function stockFor(p, stock) {
  const variants = p.variants.map(v => stock.get(v.sku) || null);
  const matched = variants.filter(Boolean);
  const prodStatus = matched.some(s => s.stockStatus === 'IN STOCK') ? 'IN STOCK' : (matched.find(s => s.stockStatus)?.stockStatus || '');
  return { variants, product: { inoutstock: prodStatus, duedate: matched.find(s => s.dueDate)?.dueDate || '' } };
}

// ── productSet input ─────────────────────────────────────────────────────────
const COMPARE_AT_KEY = { namespace: 'custom', key: 'cfs_compare_at_price', type: 'money' };
const IMPORT_MF = { namespace: 'ud_brand_import', key: 'record' };
const money = s => { const n = Number(s); return Number.isFinite(n) ? n.toFixed(2) : null; };

/**
 * Everything for productSet (no photos — Image Sync adds them after).
 * opts: { fix, category, metafields, stock (stockFor result), locationId, currency, collections: [ids],
 *         title (edited), barcodesField: 'barcode'|'barcodes', record }
 */
function productSetInput(p, opts) {
  const vals = fixedValues(p, opts.fix);
  const order = orderVariants(p);
  const idx = order.map(v => p.variants.indexOf(v));
  const optionValues = p.optionNames.map((_, i) => [...new Set(idx.map(k => vals[k][i]).filter(x => x !== undefined && x !== ''))]);
  const variants = idx.map((k, pos) => {
    const v = p.variants[k];
    const s = opts.stock?.variants[k];
    const mf = [];
    const cmp = money(v.compareAt);
    if (cmp) mf.push({ ...COMPARE_AT_KEY, value: JSON.stringify({ amount: cmp, currency_code: opts.currency || 'GBP' }) });
    if (s?.stockStatus) mf.push({ namespace: 'custom', key: 'inoutstock', type: 'single_line_text_field', value: s.stockStatus });
    if (s?.deliveryTime) mf.push({ namespace: 'custom', key: 'vnotificationtitle', type: 'single_line_text_field', value: s.deliveryTime });
    if (s?.dueDate) mf.push({ namespace: 'custom', key: 'duedate', type: 'single_line_text_field', value: s.dueDate });
    const bc = checkBarcode(v.barcode);
    const out = {
      position: pos + 1,
      optionValues: p.optionNames.map((name, i) => ({ optionName: name, name: vals[k][i] })),
      sku: v.sku, price: money(v.price), inventoryPolicy: v.policy, taxable: v.taxable,
      inventoryItem: { tracked: true, requiresShipping: v.requiresShipping },
      metafields: mf,
    };
    if (bc.ok) { if (opts.barcodesField === 'barcodes') out.barcodes = [{ value: bc.value, type: bc.type }]; else out.barcode = bc.value; }
    if (opts.locationId && s) out.inventoryQuantities = [{ locationId: opts.locationId, name: 'available', quantity: s.qty || 0 }];
    return out;
  });
  const metafields = [...(opts.metafields || [])].filter(m => !(m.namespace === 'custom' && ['inoutstock', 'duedate'].includes(m.key)));
  if (opts.stock?.product.inoutstock) metafields.push({ namespace: 'custom', key: 'inoutstock', type: 'single_line_text_field', value: opts.stock.product.inoutstock });
  if (opts.stock?.product.duedate) metafields.push({ namespace: 'custom', key: 'duedate', type: 'single_line_text_field', value: opts.stock.product.duedate });
  if (opts.record) metafields.push({ ...IMPORT_MF, type: 'json', value: JSON.stringify(opts.record) });
  const input = {
    handle: p.handle, title: opts.title || p.title, descriptionHtml: p.body || '', vendor: opts.vendor || p.vendor,
    status: 'DRAFT', tags: tagsFor(p, { storeTags: opts.storeTags }),
    productOptions: p.optionNames.map((name, i) => ({ name, position: i + 1, values: optionValues[i].map(n => ({ name: n })) })),
    variants, metafields,
  };
  if (opts.category) { input.category = opts.category.id; input.productType = opts.category.name; }
  else if (p.type) input.productType = p.type;
  if (p.seoTitle || p.seoDescription) input.seo = { title: p.seoTitle || undefined, description: p.seoDescription || undefined };
  if (opts.collections?.length) input.collections = opts.collections;
  return input;
}

// ── Photos fallback (export file) ────────────────────────────────────────────
/**
 * Image Sync matches by SKU → CFS product id → gallery feed. For CFS products that are in neither
 * the feed nor the backup gallery file, build a feed-style record from the export's own photos:
 *   own colour  → photos whose alt is "Default" (or the own colour), in Image Position order
 *   sibling     → photos whose alt is that colour; else just its Variant Image
 * Returns Map cfsId → { iProductId, vSKU, mainImage, galleryCount, galleryImages, fromExport: true }
 */
function exportPhotoRecords(p, fix, missingIds) {
  const out = new Map();
  const vals = fixedValues(p, fix);
  const colourIdx = Math.max(0, p.optionNames.findIndex(n => /colou?r|finish|shade/i.test(n)));
  const own = ownCfsId(p);
  for (const id of missingIds) {
    const vIdx = p.variants.findIndex(v => parseSku(v.sku)?.cfsId === id);
    if (vIdx < 0) continue;
    const rawColour = p.variants[vIdx].values[colourIdx] || '';
    const colour = vals[vIdx][colourIdx] || '';
    const v0 = p.variants[vIdx];   // Finish + Style products keep the file's colour so the export photos still match
    const want = new Set([rawColour, colour, v0.fileColour, v0.fixedColour].filter(Boolean).map(x => x.toLowerCase()));
    if (id === own) want.add('default');
    let photos = p.images.filter(im => want.has(String(im.alt || '').toLowerCase())).map(im => im.src);
    if (!photos.length && p.variants[vIdx].variantImage) photos = [p.variants[vIdx].variantImage];
    if (!photos.length && id === own && p.images.length) photos = [p.images[0].src];
    photos = [...new Set(photos.filter(isUrl))];
    if (!photos.length) continue;
    out.set(id, { iProductId: id, vSKU: p.variants[vIdx].sku, mainImage: photos[0], galleryCount: photos.length - 1, galleryImages: photos.slice(1), fromExport: true });
  }
  return out;
}

// ── CSV log ──────────────────────────────────────────────────────────────────
function toCsv(rows, cols) {
  const q = v => { const s = v === undefined || v === null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [cols.join(','), ...rows.map(r => cols.map(c => q(r[c])).join(','))].join('\n');
}

// ── Collection sort order + brand label (the website's /collections page uses custom.sort_order + custom.brand) ──
const COLLECTION_BRAND = 'Urban Deco';
const SORT_MF = { namespace: 'custom', key: 'sort_order', type: 'single_line_text_field' };
const BRAND_MF = { namespace: 'custom', key: 'brand', type: 'single_line_text_field' };
/** The store keeps the sort order as TEXT ("109"): always compare as a number. null = no usable number. */
const sortNum = c => { const t = String(c?.sortOrder ?? '').trim(); return /^\d+$/.test(t) && Number(t) > 0 ? Number(t) : null; };
/** Which supplier brand (vendor) a store collection belongs to — from the import marker, a vendor rule, or a "{Brand} …" tag rule */
function collectionVendor(c, vendors) {
  if (c.record?.vendor) return c.record.vendor;
  const low = x => String(x || '').toLowerCase();
  for (const v of c.vendors || []) { const hit = vendors.find(x => low(x) === low(v)); if (hit) return hit; }
  for (const t of c.tags || []) { const hit = vendors.find(x => low(t).startsWith(low(x) + ' ')); if (hit) return hit; }
  return null;
}
const collectionKind = c => c.record?.kind || ((c.vendors || []).length ? 'brand-category' : 'range');
/**
 * Urban Deco's OWN brand (code UD, e.g. Humz): its collections belong with the store's own "Urban Deco …" collections
 * (numbered from 1), not at the end of the store. They go straight after the last of those, and every collection that
 * comes after moves along in the SAME order (the numbers already in use are handed out again in the new order, so
 * running it twice changes nothing the second time).
 * The own block = the numbers from the lowest up to ownEnd; without ownEnd, up to the first collection that belongs to a supplier brand.
 * Returns null when no own block is found (the normal plan is used then).
 */
function sortPlanOwn(cols, vendor, vendors, { extraIds = [], skipIds = [], newOnly = false, ownEnd = null } = {}) {
  const extra = new Set(extraIds), skip = new Set(skipIds);
  const title = c => String(c.title || '');
  const byOrder = (a, b) => sortNum(a) - sortNum(b) || title(a).localeCompare(title(b));
  const byPlace = (a, b) => (collectionKind(a) === 'range' ? 0 : 1) - (collectionKind(b) === 'range' ? 0 : 1) || title(a).localeCompare(title(b));
  // this brand's collections: the ones the app made, and numbered ones whose rules point at the brand (e.g. tag "Humz …")
  const isMine = c => c.record?.vendor === vendor || (sortNum(c) != null && collectionVendor(c, vendors) === vendor);
  // those are (re)placed; while creating collections only the ones not made yet
  const moving = cols.filter(c => !(c.id && skip.has(c.id)) && ((c.id && extra.has(c.id)) || (isMine(c) && (!newOnly || !c.id)))).sort(byPlace);
  const movingSet = new Set(moving);
  const numbered = cols.filter(c => sortNum(c) != null).sort(byOrder);
  const rest = numbered.filter(c => !movingSet.has(c));
  let end = Number(ownEnd) > 0 ? Number(ownEnd) : null;
  if (end == null) {
    let i = 0;
    while (i < rest.length && !rest[i].record && !collectionVendor(rest[i], vendors)) i++;
    end = i ? sortNum(rest[i - 1]) : null;
  }
  if (end == null) return null;
  const cut = rest.filter(c => sortNum(c) <= end).length;
  if (!cut) return null;
  const seq = [...rest.slice(0, cut), ...moving, ...rest.slice(cut)];
  const pool = numbered.map(sortNum);
  const top = pool.length ? pool[pool.length - 1] : 0;
  for (let k = 1; k <= moving.filter(c => sortNum(c) == null).length; k++) pool.push(top + k);
  const changes = []; let others = 0;
  seq.forEach((c, i) => {
    const n = pool[i], from = sortNum(c), placed = from == null;
    const brandTo = movingSet.has(c) && (placed || !String(c.brand || '').trim()) ? COLLECTION_BRAND : (c.brand ?? null);
    const brandChanged = brandTo !== (c.brand ?? null);
    if (!placed && n === from && !brandChanged) return;
    if (!movingSet.has(c)) others++;
    changes.push({ id: c.id, key: c.key || null, title: title(c), from: c.sortOrder ?? null, to: n, brandFrom: c.brand ?? null, brandTo, placed });
  });
  changes.sort((a, b) => (b.placed - a.placed) || a.to - b.to);
  const lastOwn = pool[cut - 1];
  const notices = [`Urban Deco's own collections are numbered ${sortNum(rest[0])}–${lastOwn} (${cut} collections). The ${moving.length} ${vendor} collection(s) go straight after #${lastOwn}`
    + (others ? `; ${others} collection(s) that come after them move along in the same order.` : '.')];
  return { vendor, changes, notices, own: true, block: { count: cut, start: sortNum(rest[0]), end: lastOwn, newEnd: pool[cut + moving.length - 1] ?? lastOwn } };
}

/**
 * Work out the sort numbers so a brand's collections stay together:
 *  - the brand's existing collections keep their numbers (or are made gap-free with closeGaps);
 *  - collections the app made for the brand (or ones staff tick in extraIds) that have no number go at the END of the
 *    brand's block (ranges first, then brand + category ones, each A–Z); everything numbered after the block moves along;
 *  - brand with no block yet: the numbers continue after the store's highest;
 *  - ticked collections that belong to no known brand go after everything, with no shifting.
 * Returns { changes:[{id,key,title,from,to,brandFrom,brandTo,placed}], notices, block }.
 */
function sortPlan(cols, vendor, vendors, { closeGaps = false, extraIds = [], skipIds = [], newOnly = false, own = false, ownEnd = null } = {}) {
  if (own) { const r = sortPlanOwn(cols, vendor, vendors, { extraIds, skipIds, newOnly, ownEnd }); if (r) return r; }
  const extra = new Set(extraIds), skip = new Set(skipIds);
  const title = c => String(c.title || '');
  const byOrder = (a, b) => sortNum(a) - sortNum(b) || title(a).localeCompare(title(b));
  const kindRank = c => (collectionKind(c) === 'range' ? 0 : 1);
  const byPlace = (a, b) => kindRank(a) - kindRank(b) || title(a).localeCompare(title(b));
  const numbered = cols.filter(c => sortNum(c) != null);
  const mine = new Set(cols.filter(c => collectionVendor(c, vendors) === vendor));
  const block = [...mine].filter(c => sortNum(c) != null).sort(byOrder);
  // app-made collections of this brand are placed unless skipped; newOnly = only ones not made yet (while creating collections)
  const unnumbered = cols.filter(c => sortNum(c) == null && !(c.id && skip.has(c.id))
    && ((c.id && extra.has(c.id)) || (c.record?.vendor === vendor && (!newOnly || !c.id))));
  const inBlock = unnumbered.filter(c => mine.has(c)).sort(byPlace);
  const atEnd = unnumbered.filter(c => !mine.has(c)).sort((a, b) => title(a).localeCompare(title(b)));
  const notices = [];
  const storeMax = Math.max(0, ...numbered.map(sortNum));
  const start = block.length ? sortNum(block[0]) : storeMax + 1;
  const end = block.length ? sortNum(block[block.length - 1]) : storeMax;
  const to = new Map();
  if (block.length && closeGaps) {
    const between = numbered.filter(c => !mine.has(c) && sortNum(c) > start && sortNum(c) < end);
    if (between.length) notices.push(`Gaps left as they are: ${between.length} other collection(s) sit inside this brand's range (e.g. "${title(between[0])}").`);
    else block.forEach((c, i) => to.set(c, start + i));
  }
  for (const c of block) if (!to.has(c)) to.set(c, sortNum(c));
  const last = block.length ? Math.max(...block.map(c => to.get(c))) : storeMax;
  inBlock.forEach((c, i) => to.set(c, last + 1 + i));
  const newEnd = last + inBlock.length;
  const delta = block.length ? newEnd - end : 0;
  if (delta) for (const c of numbered) if (!mine.has(c) && sortNum(c) > end) to.set(c, sortNum(c) + delta);
  const maxFinal = Math.max(0, newEnd, ...numbered.map(c => to.has(c) ? to.get(c) : sortNum(c)));
  atEnd.forEach((c, i) => to.set(c, maxFinal + 1 + i));
  if (!block.length && inBlock.length) notices.push('No existing collections of this brand were found, so its collections are numbered after the store\'s highest sort order.');
  const changes = [];
  for (const [c, n] of to) {
    const from = sortNum(c), placed = from == null;
    const brandTo = placed || !String(c.brand || '').trim() ? COLLECTION_BRAND : c.brand;
    const brandChanged = brandTo !== (c.brand ?? null);
    if (!placed && n === from && !brandChanged) continue;
    changes.push({ id: c.id, key: c.key || null, title: title(c), from: c.sortOrder ?? null, to: n, brandFrom: c.brand ?? null, brandTo, placed });
  }
  changes.sort((a, b) => (b.placed - a.placed) || a.to - b.to);
  return { vendor, changes, notices, block: { count: block.length, start: block.length ? start : null, end: block.length ? end : null, newEnd: inBlock.length || block.length ? newEnd : null } };
}

module.exports = {
  COLLECTION_BRAND, SORT_MF, BRAND_MF, sortNum, collectionVendor, collectionKind, sortPlan,
  EXPORT_PAGE, exportLinkFrom, brandFromPage, fileInfo, normBrand, matchBrand, similarVendors, brandCode, KNOWN_CODES,
  REQUIRED_COLUMNS, checkFile, groupProducts, decodeEntities,
  isSeasonal, isDepartment, categoryGroups, categoryOrder, tagsFor, homesFor, storeTagSet, collectionMatches, isHomeCollection, planCollections, matchRanges, ownTags, isClearance, productVendor, ownBlockEnd, rangeShortName, isBrandCategoryRange, handleize, normTitle,
  convertMetafield, productMetafields, checkBarcode, styleLayout, applyLayout, STYLE_OPTIONS, dropUnknownColour,
  RANGE_IMAGE_BASE, rangeImageUrl, rangeImageIndex,
  parseSku, ownCfsId, ownSkus, orderVariants, fixDefaults, fixedValues, titleColourWords, checkProduct, stockFor,
  COMPARE_AT_KEY, IMPORT_MF, productSetInput, exportPhotoRecords, toCsv, categoryFor,
};
