import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EMPTY_ARCHIVE_FILTER, filterArchived } from '../src/features/archive/archiveFilter.ts';

const NOW = Date.UTC(2026, 11, 9);
const day = 86_400_000;
const s = (id, title, cwd, daysAgo, extra = {}) => ({ id, title, cwd, archived: true, lastConversationAt: new Date(NOW - daysAgo * day).toISOString(), ...extra });
const list = [
  s('a', 'Fix login', '/work/web', 1),
  s('b', 'Refactor store', '/work/api', 10, { provider: 'codex', mode: 'terminal' }),
  s('c', 'Plan release', '/work/web', 45, { provider: 'agy' }),
];
const ids = l => l.map(x => x.id);

test('archive filters combine search, engine, form and age', () => {
  assert.deepEqual(ids(filterArchived(list, EMPTY_ARCHIVE_FILTER, NOW)), ['a', 'b', 'c']);
  assert.deepEqual(ids(filterArchived(list, { ...EMPTY_ARCHIVE_FILTER, query: 'WEB' }, NOW)), ['a', 'c']);
  assert.deepEqual(ids(filterArchived(list, { ...EMPTY_ARCHIVE_FILTER, query: 'web plan' }, NOW)), ['c']);
  assert.deepEqual(ids(filterArchived(list, { ...EMPTY_ARCHIVE_FILTER, provider: 'codex' }, NOW)), ['b']);
  assert.deepEqual(ids(filterArchived(list, { ...EMPTY_ARCHIVE_FILTER, provider: 'claude' }, NOW)), ['a']);
  assert.deepEqual(ids(filterArchived(list, { ...EMPTY_ARCHIVE_FILTER, mode: 'terminal' }, NOW)), ['b']);
  assert.deepEqual(ids(filterArchived(list, { ...EMPTY_ARCHIVE_FILTER, mode: 'managed' }, NOW)), ['a', 'c']);
  assert.deepEqual(ids(filterArchived(list, { ...EMPTY_ARCHIVE_FILTER, days: 30 }, NOW)), ['c']);
  assert.deepEqual(ids(filterArchived(list, { ...EMPTY_ARCHIVE_FILTER, days: 7, mode: 'managed' }, NOW)), ['c']);
});
