import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readKitchenPages } from '../../lib/kitchen-pages.ts';

const pages = [[{ id: 'a' }, { id: 'b' }], [{ id: 'b' }, { id: 'c' }], [{ id: 'd' }]];
const read = async (page: number) => ({ rows: pages[page - 1], totalPages: 3 });

test('reads every page, shows what is there after each, and keeps a kitchen once', async () => {
  const shown: string[] = [];
  await readKitchenPages(read, (rows) => shown.push(rows.map((r) => r.id).join('')));
  assert.deepEqual(shown, ['ab', 'abc', 'abcd']);
});

test('stops when the screen has moved on', async () => {
  let asked = 0;
  await readKitchenPages(async (p) => { asked += 1; return read(p); }, () => assert.fail('not shown'), () => true);
  assert.equal(asked, 1);
});

test('a later page that fails leaves the kitchens already shown', async () => {
  let last: unknown[] = [];
  await assert.rejects(readKitchenPages(async (p) => { if (p === 2) throw new Error('down'); return read(p); }, (rows) => { last = rows; }));
  assert.equal(last.length, 2);
});
