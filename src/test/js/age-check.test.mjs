import assert from 'node:assert/strict';
import test from 'node:test';
import { BLOCK_MS, clearAgeBlock, isAgeBlocked, passesAgeCheck } from '../../main/resources/static/js/base/age-check.js';

function memoryStorage() {
  const values = new Map();
  return { values, getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key) };
}

const DATE = '2010-05-17';
const yes = async () => true;
const no = async () => false;

test('a date the server accepts passes and leaves nothing behind', async () => {
  const storage = memoryStorage();
  const asked = [];
  assert.equal(await passesAgeCheck('signup', DATE, async (date) => { asked.push(date); return true; }, 1000, storage), true);
  assert.deepEqual(asked, [DATE]);
  assert.equal(storage.values.size, 0);
});

test('after a refused date, another one stays refused for a day without being sent', async () => {
  const storage = memoryStorage();
  assert.equal(await passesAgeCheck('signup', DATE, no, 1000, storage), false);
  assert.equal(await passesAgeCheck('signup', DATE, () => assert.fail('asked again'), 2000, storage), false);
  assert.equal(await passesAgeCheck('signup', DATE, yes, 1000 + BLOCK_MS, storage), true);
});

test('the date is never stored, and other accounts on the device are not blocked', async () => {
  const storage = memoryStorage();
  await passesAgeCheck('user-a', DATE, no, 1000, storage);
  assert.deepEqual([...storage.values.values()], [String(1000 + BLOCK_MS)]);
  assert.equal(isAgeBlocked('user-a', 2000, storage), true);
  assert.equal(isAgeBlocked('user-b', 2000, storage), false);
});

test('a check that could not be made does not block, and a changed clock cannot block for longer than a day', async () => {
  const storage = memoryStorage();
  await assert.rejects(passesAgeCheck('signup', DATE, async () => { throw new Error('offline'); }, 1000, storage), /offline/);
  assert.equal(storage.values.size, 0);
  await passesAgeCheck('signup', DATE, no, 10 * BLOCK_MS, storage);
  assert.equal(isAgeBlocked('signup', 1000, storage), false);
});

test('a reactivation code lifts the block for that scope only', async () => {
  const storage = memoryStorage();
  await passesAgeCheck('signup', DATE, no, 1000, storage);
  await passesAgeCheck('user-a', DATE, no, 1000, storage);
  clearAgeBlock('signup', storage);
  assert.equal(await passesAgeCheck('signup', DATE, yes, 2000, storage), true);
  assert.equal(isAgeBlocked('user-a', 2000, storage), true);
});
