/**
 * Product Type / CFS category → Shopify product category (approved 1 Dec 2026).
 *
 * Built from Step 1's type-category-FINAL.csv and blank-type-rule-FINAL.csv:
 * the same categories existing Urban Deco UK products use (e.g. console tables → End Tables,
 * bedside → Cabinets & Storage). Values are [taxonomy id, full name].
 *
 *   byType      the export's Type column (Shopify path or CFS path)
 *   byCategory  products with a blank or unknown Type: their first real CFS category name
 */
const byType = {
  "Furniture > Cabinets & Storage > Buffets & Sideboards": ["fr-4-11", "Furniture > Cabinets & Storage > Sideboards"],
  "Home & Garden > Decor": ["hg-3", "Home & Garden > Decor"],
  "Furniture > Tables > Kitchen & Dining Room Tables": ["fr-24-4", "Furniture > Tables > Kitchen & Dining Room Tables"],
  "Furniture > Cabinets & Storage > Dressers": ["fr-4-5", "Furniture > Cabinets & Storage > Dressers"],
  "Furniture > Entertainment Centers & TV Stands": ["fr-9", "Furniture > Entertainment Centers & TV Stands"],
  "Furniture > Tables > Accent Tables > Coffee Tables": ["fr-24-1-1", "Furniture > Tables > Accent Tables > Coffee Tables"],
  "Furniture > Cabinets & Storage > China Cabinets & Hutches": ["fr-4-3", "Furniture > Cabinets & Storage > China Cabinets & Hutches"],
  "Furniture > Chairs > Kitchen & Dining Room Chairs": ["fr-7-9", "Furniture > Chairs > Kitchen & Dining Room Chairs"],
  "Home & Garden > Decor > Mirrors": ["hg-3-47", "Home & Garden > Decor > Mirrors"],
  "Furniture > Cabinets & Storage > Cupboards & Wardrobes": ["fr-4-1", "Furniture > Cabinets & Storage > Armoires & Wardrobes"],
  "Furniture > Tables > Accent Tables > End Tables": ["fr-24-1-2", "Furniture > Tables > Accent Tables > End Tables"],
  "Furniture > Beds & Accessories > Beds & Bed Frames": ["fr-2-2", "Furniture > Beds & Accessories > Beds & Bed Frames"],
  "Furniture > Tables > Bedside Tables": ["fr-4", "Furniture > Cabinets & Storage"],
  "Furniture > Cabinets & Storage > Storage Cabinets & Lockers": ["fr-4-12", "Furniture > Cabinets & Storage > Storage Cabinets & Lockers"],
  "Furniture > Cabinets & Storage": ["fr-4", "Furniture > Cabinets & Storage"],
  "Furniture > Tables > Accent Tables": ["fr-24-1", "Furniture > Tables > Accent Tables"],
  "Home & Garden > Lighting > Lamps": ["hg-13-5", "Home & Garden > Lighting > Lamps"],
  "Furniture > Furniture Sets > Kitchen & Dining Furniture Sets": ["fr-10-3", "Furniture > Furniture Sets > Kitchen & Dining Furniture Sets"],
  "Furniture > Furniture Sets > Bedroom Furniture Sets": ["fr-10-2", "Furniture > Furniture Sets > Bedroom Furniture Sets"],
  "Home & Garden > Decor > Coat & Hat Racks": ["hg-3-18", "Home & Garden > Decor > Coat & Hat Racks"],
  "Furniture > Chairs > Table & Bar Stools": ["fr-7-12", "Furniture > Chairs > Table & Bar Stools"],
  "Furniture > Office Furniture > Desks": ["fr-12-1", "Furniture > Office Furniture > Desks"],
  "Furniture > Shelving > Bookcases & Standing Shelves": ["fr-19-1", "Furniture > Shelving > Bookcases & Standing Shelves"],
  "Furniture > Sofas": ["fr-22", "Furniture > Sofas"],
  "Furniture > Beds & Accessories > Headboards & Footboards": ["fr-2-4", "Furniture > Beds & Accessories > Headboards"],
  "Furniture > Dining > Dining Set": ["fr-10-3", "Furniture > Furniture Sets > Kitchen & Dining Furniture Sets"],
  "Furniture": ["fr", "Furniture"],
  "Furniture > Bedroom > Wardrobe": ["fr-4-1", "Furniture > Cabinets & Storage > Armoires & Wardrobes"],
  "Furniture > Bedroom > Chest of Drawer": ["fr-4-5", "Furniture > Cabinets & Storage > Dressers"],
  "Furniture > Cabinets & Storage > Vanity Units > Bedroom Dressing Tables": ["fr-24", "Furniture > Tables"],
  "Home & Garden > Lighting": ["hg-13", "Home & Garden > Lighting"],
  "Furniture > Cabinets & Storage > Wine Racks": ["fr-4-16", "Furniture > Cabinets & Storage > Wine Racks"],
  "Furniture > Kitchen > Kitchen Dresser": ["fr-4-3", "Furniture > Cabinets & Storage > China Cabinets & Hutches"],
  "Furniture > Chairs > Arm Chairs, Recliners & Sleeper Chairs": ["fr-22", "Furniture > Sofas"],
  "Furniture > Bedroom > Bedside Cabinet": ["fr-4", "Furniture > Cabinets & Storage"],
  "Furniture > Dining > Dining Chairs": ["fr-7-9", "Furniture > Chairs > Kitchen & Dining Room Chairs"],
  "Furniture > Bedroom > Pouffe": ["fr-14", "Furniture > Ottomans"],
  "Furniture > Chairs": ["fr-7", "Furniture > Chairs"],
  "Home Decor > Living > Living Room Mirror": ["hg-3-47", "Home & Garden > Decor > Mirrors"],
  "Home & Garden > Lighting Accessories > Lamp Shades": ["hg-14-3", "Home & Garden > Lighting Accessories > Lamp Shades"],
  "Furniture > Benches > Storage & Entryway Benches": ["fr-3-2", "Furniture > Benches > Storage & Entryway Benches"],
  "Home & Garden > Decor > Vases": ["hg-3-67", "Home & Garden > Decor > Vases"],
  "Furniture > Benches > Kitchen & Dining Benches": ["fr-3-1", "Furniture > Benches > Kitchen & Dining Benches"],
  "Furniture > Tables > Accent Tables > Sofa Tables": ["fr-24-1-2", "Furniture > Tables > Accent Tables > End Tables"],
  "Home & Garden > Decor > Home Fragrance Accessories > Candle Holders": ["hg-3-39-2", "Home & Garden > Decor > Home Fragrance Accessories > Candle Holders"],
  "Furniture > Living > Hall Cabinet": ["fr-4-12", "Furniture > Cabinets & Storage > Storage Cabinets & Lockers"],
  "Furniture > Dining > Display Cabinet": ["fr-4-3", "Furniture > Cabinets & Storage > China Cabinets & Hutches"],
  "Furniture > Trolleys > Kitchen & Dining Trolleys": ["fr-5-1", "Furniture > Carts & Islands > Carts"],
  "Home & Garden > Lighting > Lighting Fixtures > Chandeliers": ["hg-13-9-3", "Home & Garden > Lighting > Lighting Fixtures > Chandeliers"],
  "Furniture > Bedroom > Dressing Table": ["fr-24", "Furniture > Tables"],
  "Furniture > Living > Coat Rack & Wall Shelves": ["fr-19-2", "Furniture > Shelving > Wall Shelves & Ledges"],
  "Furniture > Outdoor Furniture": ["fr-15", "Furniture > Outdoor Furniture"],
  "Furniture > Beds & Accessories": ["fr-2", "Furniture > Beds & Accessories"],
  "Furniture > Cabinets & Storage > Filing Cabinets": ["fr-4-6", "Furniture > Cabinets & Storage > File Cabinets"],
  "Home & Garden > Decor > Clocks": ["hg-3-17", "Home & Garden > Decor > Clocks"],
  "Home & Garden > Decor > Artwork > Figurines,Sculptures & Statues": ["hg-3-4-3", "Home & Garden > Decor > Artwork > Sculptures & Statues"],
  "Furniture > Dining > Dining Bench": ["fr-3-1", "Furniture > Benches > Kitchen & Dining Benches"],
  "Furniture > Sofa Accessories": ["fr-21", "Furniture > Sofa Accessories"],
  "Furniture > Shelving > Wall Shelves & Ledges": ["fr-19-2", "Furniture > Shelving > Wall Shelves & Ledges"],
  "Furniture > Outdoor Furniture > Outdoor Seating > Outdoor Benches": ["fr-15-4-1", "Furniture > Outdoor Furniture > Outdoor Seating > Outdoor Benches"],
  "Furniture > Office Furniture > Office & Desk Chairs": ["fr-12-2", "Furniture > Office Furniture > Office Chairs"],
  "Furniture > Bedroom > Headboard": ["fr-2-4", "Furniture > Beds & Accessories > Headboards"],
  "Furniture > Benches > Dressing Table Stools": ["fr-7-12", "Furniture > Chairs > Table & Bar Stools"],
  "Arts & Entertainment > Hobbies & Creative Arts > Arts & Crafts": ["ae-2-1", "Arts & Entertainment > Hobbies & Creative Arts > Arts & Crafts"],
  "Home & Garden > Household Supplies > Storage & Organisation > Photo Storage": ["hg-10-16-8", "Home & Garden > Household Supplies > Storage & Organization > Photo Storage"],
  "Furniture > Cabinets & Storage > Kitchen Cabinets": ["fr-4-8", "Furniture > Cabinets & Storage > Kitchen Cabinets"],
  "Furniture > Living > Coffee Table": ["fr-24-1-1", "Furniture > Tables > Accent Tables > Coffee Tables"],
};

const byCategory = {
  "Coffee Tables": ["fr-24-1-1", "Furniture > Tables > Accent Tables > Coffee Tables"],
  "Dining Tables": ["fr-24-4", "Furniture > Tables > Kitchen & Dining Room Tables"],
  "Dining Chairs": ["fr-7-9", "Furniture > Chairs > Kitchen & Dining Room Chairs"],
  "Sideboards": ["fr-4-11", "Furniture > Cabinets & Storage > Sideboards"],
  "Side Tables": ["fr-24-1-2", "Furniture > Tables > Accent Tables > End Tables"],
  "TV Units": ["fr-9", "Furniture > Entertainment Centers & TV Stands"],
  "Living Room Chairs": ["fr-22", "Furniture > Sofas"],
  "Armchairs": ["fr-22", "Furniture > Sofas"],
  "Display Cabinets": ["fr-4-3", "Furniture > Cabinets & Storage > China Cabinets & Hutches"],
  "Chest of Drawers": ["fr-4-5", "Furniture > Cabinets & Storage > Dressers"],
  "Bedside Cabinets": ["fr-4", "Furniture > Cabinets & Storage"],
  "Hall Cabinets": ["fr-4-12", "Furniture > Cabinets & Storage > Storage Cabinets & Lockers"],
  "Wardrobes": ["fr-4-1", "Furniture > Cabinets & Storage > Armoires & Wardrobes"],
  "Console Tables": ["fr-24-1-2", "Furniture > Tables > Accent Tables > End Tables"],
  "Decorative Items": ["hg-3", "Home & Garden > Decor"],
  "Home Accessories": ["hg-3", "Home & Garden > Decor"],
  "Barstools": ["fr-7-12", "Furniture > Chairs > Table & Bar Stools"],
  "Sofas": ["fr-22", "Furniture > Sofas"],
  "Bedroom Mirrors": ["hg-3-47", "Home & Garden > Decor > Mirrors"],
  "Living Room Mirrors": ["hg-3-47", "Home & Garden > Decor > Mirrors"],
  "Bedroom Storage": ["fr-4", "Furniture > Cabinets & Storage"],
  "Headboards": ["fr-2-4", "Furniture > Beds & Accessories > Headboards"],
  "Beds": ["fr-2-2", "Furniture > Beds & Accessories > Beds & Bed Frames"],
  "Dressing Tables": ["fr-24", "Furniture > Tables"],
  "Bookcase": ["fr-19-1", "Furniture > Shelving > Bookcases & Standing Shelves"],
  "Desks": ["fr-12-1", "Furniture > Office Furniture > Desks"],
  "Bar Cabinets": ["fr-4-15", "Furniture > Cabinets & Storage > Wine & Liquor Cabinets"],
  "Filing Cabinets": ["fr-4-6", "Furniture > Cabinets & Storage > File Cabinets"],
  "Hall Benches": ["fr-3-2", "Furniture > Benches > Storage & Entryway Benches"],
  "Bedroom Benches": ["fr-3-4", "Furniture > Benches > Bedroom Benches"],
  "Bedroom Stools": ["fr-7-12", "Furniture > Chairs > Table & Bar Stools"],
  "Sculptures": ["hg-3-4-3", "Home & Garden > Decor > Artwork > Sculptures & Statues"],
  "Wall Shelves": ["fr-19-2", "Furniture > Shelving > Wall Shelves & Ledges"],
  "Kitchen Furniture": ["fr-4-8", "Furniture > Cabinets & Storage > Kitchen Cabinets"],
  "Photo Frames": ["hg-3-52", "Home & Garden > Decor > Picture Frames"],
};

const gid = id => 'gid://shopify/TaxonomyCategory/' + id;

/** Type first, then each CFS category name in order → { id, name, from } or null */
function categoryFor(type, categoryNames = []) {
  const t = String(type || '').trim();
  if (t && byType[t]) return { id: gid(byType[t][0]), name: byType[t][1], from: 'Type' };
  for (const c of categoryNames) {
    if (byCategory[c]) return { id: gid(byCategory[c][0]), name: byCategory[c][1], from: 'CFS category "' + c + '"' };
  }
  return null;
}

module.exports = { byType, byCategory, categoryFor };
