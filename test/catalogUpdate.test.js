// node test/catalogUpdate.test.js
const assert = require('assert');
const { _pickRemovals } = require('../routes/catalog');

const v = (handle, sku, matchStatus) => ({ handle, title: handle.toUpperCase(), variantSku: sku, matchStatus });
const { draft, partial } = _pickRemovals([
  v('a', 'a1', 'orphaned'), v('a', 'a2', 'cfs-inactive'),          // every live variant bad → draft
  v('b', 'b1', 'orphaned'), v('b', 'b2', 'ok'),                    // some good → left for staff
  v('c', 'c1', 'ok'),                                              // fine
  v('d', 'd1', 'draft'), v('d', 'd2', 'orphaned'),                 // already-draft variant ignored → draft
  v('e', 'e1', 'draft'),                                           // nothing live
  v('f', 'f1', 'code-only'),                                       // not removable here
]);
assert.deepStrictEqual(draft.map(d => d.handle).sort(), ['a', 'd']);
assert.deepStrictEqual(partial.map(p => p.handle), ['b']);
assert.strictEqual(partial[0].badVariants, 1);
console.log('catalogUpdate tests passed');
