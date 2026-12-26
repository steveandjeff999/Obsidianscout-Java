import assert from 'node:assert/strict';
import test from 'node:test';
import { BLOCK_MS, clearAgeBlock, isAgeBlocked, passesAgeCheck } from '../../main/resources/static/js/base/age-check.js';

function memoryStorage() {
  const values = new Map();
  return { values, getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key) };
}

test('13 and over passes and leaves nothing behind', () => {
  const storage = memoryStorage();
  assert.equal(passesAgeCheck('signup', 13, 1000, storage), true);
  assert.equal(storage.values.size, 0);
});

test('picking an older age after a refused one stays refused for a day', () => {
  const storage = memoryStorage();
  assert.equal(passesAgeCheck('signup', 12, 1000, storage), false);
  assert.equal(passesAgeCheck('signup', 18, 2000, storage), false);
  assert.equal(passesAgeCheck('signup', 18, 1000 + BLOCK_MS, storage), true);
});

test('the age is never stored, and other accounts on the device are not blocked', () => {
  const storage = memoryStorage();
  passesAgeCheck('user-a', 12, 1000, storage);
  assert.deepEqual([...storage.values.values()], [String(1000 + BLOCK_MS)]);
  assert.equal(isAgeBlocked('user-a', 2000, storage), true);
  assert.equal(isAgeBlocked('user-b', 2000, storage), false);
});

test('no answer is refused without a block, and a changed clock cannot block for longer than a day', () => {
  const storage = memoryStorage();
  assert.equal(passesAgeCheck('signup', NaN, 1000, storage), false);
  assert.equal(storage.values.size, 0);
  passesAgeCheck('signup', 12, 10 * BLOCK_MS, storage);
  assert.equal(isAgeBlocked('signup', 1000, storage), false);
});

test('a reactivation code lifts the block for that scope only', () => {
  const storage = memoryStorage();
  passesAgeCheck('signup', 12, 1000, storage);
  passesAgeCheck('user-a', 12, 1000, storage);
  clearAgeBlock('signup', storage);
  assert.equal(passesAgeCheck('signup', 15, 2000, storage), true);
  assert.equal(isAgeBlocked('user-a', 2000, storage), true);
});
