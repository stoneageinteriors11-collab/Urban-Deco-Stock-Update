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

async function write(f) {
  const kind = (KINDS.find(([re]) => re.test(f.noun)) || [null, 'a smart addition to the home'])[1];
  // the material / colour segment goes into the heading, the other features stay after the dash
  const lead = f.lead && !f.noun.toLowerCase().includes(f.lead.toLowerCase()) ? `${f.lead} ` : '';
  const head = `${f.pack}${f.name} ${lead}${f.noun}`.replace(/\s+/g, ' ').trim();
  const title = clip([head, f.features.join(' | ')].filter(Boolean).join(' - '), 255);
  const seoTitle = clip(`${head} | ${SHOP}`.length <= 70 ? `${head} | ${SHOP}` : head, 70);

  const points = [...new Set([f.lead, ...f.features].filter(x => x && !/available/i.test(x)))];
  const intro = `The ${head} from ${SHOP} is ${kind}.${points.length ? ` It features ${list(points)}.` : ''}`;
  const facts = [
    ['Range', f.name], ['Product', f.noun], ['Material and finish', f.material || f.lead], ['Colours', f.colours.join(', ')], ['Sizes', f.sizes.join(', ')],
  ].filter(([, v]) => v);
  const descriptionHtml = `<p>${escHtml(intro)}</p>\n<ul>\n${facts.map(([k, v]) => `<li><strong>${k}:</strong> ${escHtml(v)}</li>`).join('\n')}\n</ul>`
    + (f.body ? `\n${f.body}` : '');   // the existing description (old name already swapped) is kept below

  const choice = [f.colours.length > 1 && 'colours', f.sizes.length > 1 && 'sizes'].filter(Boolean);
  const seoDescription = clip(`Shop the ${head} at ${SHOP}.${points.length ? ` ${list(points.slice(0, 3))}.` : ''}${choice.length ? ` Choose your ${list(choice)}.` : ''} Order online today.`, 160);

  return { title, descriptionHtml, seoTitle, seoDescription, imageAlt: clip(head, 125) };
}

module.exports = { id: 'templates', write, clip };
