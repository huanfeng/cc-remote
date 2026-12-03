import test from 'node:test';
import assert from 'node:assert/strict';
import { messageTime } from '../src/domain/messageTime.ts';

const now = new Date(2026, 11, 3, 14, 30, 15).getTime();
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

test('recent messages show relative time and expose their full local time', () => {
  assert.equal(messageTime(now - 30_000, now, 'zh').label, '刚刚');
  const recent = messageTime(now - 5 * minute, now, 'zh');
  assert.match(recent.label, /^5\s*分钟前$/);
  assert.match(recent.alternate, /2026.*14:25:15/);
  assert.equal(messageTime(now - 2 * hour, now, 'en').label, '2 hours ago');
  assert.equal(messageTime(now - 7 * day + 1, now, 'en').label, '6 days ago');
});

test('the display and tooltip swap at seven days', () => {
  const older = messageTime(now - 7 * day, now, 'en');
  assert.match(older.label, /2026.*14:30:15/);
  assert.equal(older.alternate, '7 days ago');
  assert.equal(messageTime(now + 5 * minute, now, 'en').label, 'in 5 minutes');
});
