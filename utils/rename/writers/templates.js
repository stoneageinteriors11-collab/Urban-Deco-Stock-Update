/**
 * Template writer. Same contract as any other writer (see ./index.js):
 *   write(facts) → Promise<{ title, descriptionHtml, seoTitle, seoDescription, imageAlt }>
 * Uses only facts already on the product. Nothing is invented.
 */
const SHOP = 'Urban Deco';

const clip = (s, max) => {
  if (s.length <= max) return s;
  return s.slice(0, max + 1).replace(/\s+\S*$/, '').replace(/[\s\-|,&]+$/, '');
};
const escHtml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const list = a => (a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);

// What a buyer looks for, by kind of product (first match wins)
const KINDS = [
  [/table/i, 'a practical centrepiece for family meals and entertaining'],
  [/chair|stool|bench/i, 'comfortable seating for the dining room or kitchen'],
  [/sideboard|cabinet|unit|chest|wardrobe|bookcase/i, 'useful storage that keeps the room tidy'],
  [/bed|headboard/i, 'a restful centrepiece for the bedroom'],
  [/sofa|armchair|footstool/i, 'relaxed seating for the living room'],
  [/lamp|light/i, 'a warm source of light for any room'],
  [/mirror|vase|clock|rug/i, 'an easy way to finish a room'],
];

// Other words buyers search for the same thing (first match wins, so a set is not read as its chairs)
const SEARCHED_AS = [
  [/dining set|table (and|&) chairs/i, 'Kitchen Table and Chairs'],
  [/sideboard/i, 'Storage Cabinet'],
  [/console table/i, 'Hallway Table'],
  [/coffee table/i, 'Living Room Table'],
  [/(side|lamp) table/i, 'End Table'],
  [/dining table/i, 'Kitchen Table'],
  [/bar stool/i, 'Kitchen Breakfast Stool'],
  [/dining chair/i, 'Kitchen Chair'],
  [/tv (unit|stand|cabinet)/i, 'Media Unit'],
  [/bedside/i, 'Nightstand'],
  [/bookcase/i, 'Display Shelving'],
];
// Style and shape words, used only when the product's own text says them
const STYLES = ['Modern', 'Contemporary', 'Industrial', 'Rustic', 'Scandinavian', 'Extending', 'Swivel', 'Rectangular', 'Round', 'Oval', 'Square', 'Fluted'];

function keywords(f, head) {
  const text = `${f.features.join(' ')} ${String(f.body || '').replace(/<[^>]*>/g, ' ')}`;
  const says = w => new RegExp(`\\b${w}\\b`, 'i').test(text) && !new RegExp(`\\b(not|non|no)[ -]${w}\\b`, 'i').test(text);
  const styles = STYLES.filter(w => says(w) && !new RegExp(`\\b${w}\\b`, 'i').test(`${head} ${f.features.join(" ")}`)).slice(0, 2);
  const other = (SEARCHED_AS.find(([re]) => re.test(f.noun)) || [null, ''])[1];
  const cm = [...new Set(f.sizes.flatMap(s => String(s).match(/\b\d{2,3} ?cm\b/gi) || []).map(s => s.replace(' ', '')))];
  // a title that already states a size (a dining set is one size) is not given the whole size list
  const sizes = cm.length && !/\d ?cm\b/i.test(`${head} ${f.features.join(' ')}`) ? list(cm.slice(0, 4)).replace(' and ', ' & ') : '';
  return { styles, other, phrase: other ? [...styles, other].join(' ') : styles.length ? `${styles.join(' ')} Design` : '', sizes };
}

const TITLE_MAX = 80;

/** Short product title: what it is, then only the details that tell it apart. No style words or search phrases. */
function shortTitle(f, head, sizes) {
  let main = head, details = f.features.filter(x => !/^(sizes?|colou?rs?) available$/i.test(x));
  if (/dining set/i.test(f.noun)) {
    // "6 Seater" joins the name; the chairs and their finish become one phrase; the set's size and legs are left out
    const all = [head, ...details].join(' | ');
    const seats = (all.match(/\b\d+ Seater\b/i) || [''])[0];
    const chair = (all.match(/(?:with |\| )([^|]*?)\s*(?:Dining )?Chairs\b/i) || [])[1];
    if (chair) {
      main = head.replace(/\s+with .*$/i, '').replace(/\s*\b\d+ Seater\b|\s*\b\d+ ?cm\b/gi, '').replace(/Dining Set/i, `${seats} Dining Set`.trim());
      const at = details.findIndex(x => /chairs/i.test(x));
      const finish = at >= 0 ? details.slice(at + 1).find(x => !/legs?|pads?|back/i.test(x)) || '' : '';
      // "with Cadiz White Leather Dining Chairs" already names the finish
      details = [[chair, finish.replace(/ Fabric$/i, ''), 'Chairs'].filter(Boolean).join(' ')];   // "Blue Velvet" says it; "Fabric" only adds length
    }
  } else if (main.length > 60) {
    main = main.replace(/\s+with .*$/i, '').replace(/\b(Medium|Large|Small) (?=(\w+ )?(Sideboard|Cabinet|Unit))/i, '').replace(/ Top(?= \d)/i, '');
  }
  const out = [sizes, ...details].filter(Boolean);
  while (out.length && `${main} - ${out.join(' | ')}`.length > TITLE_MAX) out.pop();
  return out.length ? `${main} - ${out.join(' | ')}` : main;
}

async function write(f) {
  const kind = (KINDS.find(([re]) => re.test(f.noun)) || [null, 'a smart addition to the home'])[1];
  // the material / colour segment goes into the heading, the other features stay after the dash
  const lead = f.lead && !f.noun.toLowerCase().includes(f.lead.toLowerCase()) ? `${f.lead} ` : '';
  const head = `${f.pack}${f.name} ${lead}${f.noun}`.replace(/\s+/g, ' ').trim();
  const k = keywords(f, head);
  const title = clip(shortTitle(f, head, k.sizes), 255);
  // the fullest version that fits in Google's title width
  const seoTitle = [k.other && `${head} - ${k.other} | ${SHOP}`, `${head} | ${SHOP}`, head, `${head.split(" with ")[0]} | ${SHOP}`, head.split(" with ")[0]].find(t => t && t.length <= 70) || clip(head, 70);

  const points = [...new Set([f.lead, ...f.features].filter(x => x && !/available/i.test(x)))];
  const also = k.other ? ` A ${[...k.styles, k.other].join(' ').toLowerCase()} for UK homes.` : '';
  const intro = `The ${head} from ${SHOP} is ${kind}.${also}${points.length ? ` It features ${list(points)}.` : ''}`;
  const facts = [
    ['Range', f.name], ['Product', f.noun], ['Material and finish', f.material || f.lead], ['Colours', f.colours.join(', ')], ['Sizes', f.sizes.join(', ')],
  ].filter(([, v]) => v);
  const descriptionHtml = `<p>${escHtml(intro)}</p>\n<ul>\n${facts.map(([k, v]) => `<li><strong>${k}:</strong> ${escHtml(v)}</li>`).join('\n')}\n</ul>`
    + (f.body ? `\n${f.body}` : '');   // the existing description (old name already swapped) is kept below

  const choice = [f.colours.length > 1 && 'colours', f.sizes.length > 1 && 'sizes'].filter(Boolean);
  const seoDescription = clip(`Shop the ${head} at ${SHOP}.${k.phrase ? ` ${k.phrase}${k.sizes ? ` in ${k.sizes}` : ''}.` : ''}${points.length ? ` ${list(points.slice(0, 3))}.` : ''}${choice.length ? ` Choose your ${list(choice)}.` : ''} Order online today.`, 160);

  return { title, descriptionHtml, seoTitle, seoDescription, imageAlt: clip(head, 125) };
}

module.exports = { id: 'templates', write, clip };
