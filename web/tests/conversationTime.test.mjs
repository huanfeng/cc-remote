import test from 'node:test';
import assert from 'node:assert/strict';
import { conversationTime, conversationOrder } from '../src/domain/conversationTime.ts';

const now = new Date(2026, 9, 24, 14, 30).getTime();
const iso = (offset) => new Date(now + offset).toISOString();

test('conversation time distinguishes recent, calendar dates, missing and estimated values', () => {
  assert.equal(conversationTime({ id: 'a', lastConversationAt: iso(-30_000) }, now, 'zh').label, '刚刚');
  assert.equal(conversationTime({ id: 'a', lastConversationAt: iso(-12 * 60_000) }, now, 'zh').label, '12 分钟前');
  assert.equal(conversationTime({ id: 'a', lastConversationAt: iso(-2 * 3600_000) }, now, 'zh').label, '12:30');
  const yesterday = new Date(now); yesterday.setDate(yesterday.getDate() - 1);
  assert.equal(conversationTime({ id: 'a', lastConversationAt: yesterday.toISOString() }, now).label, 'Yesterday 14:30');
  assert.equal(conversationTime({ id: 'a', lastConversationAt: new Date(2026, 9, 21, 9, 15).toISOString() }, now).label, '10-21 09:15');
  assert.equal(conversationTime({ id: 'a', lastConversationAt: new Date(2025, 11, 31).toISOString() }, now).label, '2025-12-31');
  assert.equal(conversationTime({ id: 'a', createdAt: iso(0) }, now).label, 'Time unknown');
  assert.equal(conversationTime({ id: 'a', updatedAt: iso(0), lastConversationAt: 'invalid' }, now).label, 'Time unknown');
  const estimated = conversationTime({ id: 'a', lastConversationAt: iso(60_000), conversationTimeEstimated: true }, now);
  assert.equal(estimated.label, '≈ 14:31');
  assert.match(estimated.title, /estimated/);
  assert.equal(estimated.iso, iso(60_000));
});

test('sidebar relative time shows minutes, hours and days with the full local timestamp available', () => {
  const relative = (offset, language) => conversationTime({ id: 'a', lastConversationAt: iso(offset) }, now, language, 'relative');
  assert.equal(relative(-5 * 60_000, 'zh').label, '5 分钟前');
  assert.equal(relative(-2 * 3600_000, 'zh').label, '2小时前');
  assert.equal(relative(-2 * 86_400_000, 'en').label, '2 days ago');
  assert.equal(relative(-8 * 86_400_000, 'en').label, conversationTime({ id: 'a', lastConversationAt: iso(-8 * 86_400_000) }, now).label);
  assert.match(relative(-5 * 60_000, 'zh').title, /最后对话.*14:25:00/);
});

test('sorting ignores administrative updatedAt and keeps active turns stable', () => {
  const active = new Map();
  const old = { id: 'old', status: 'running', lastConversationAt: iso(-120_000), updatedAt: iso(0) };
  const recent = { id: 'recent', lastConversationAt: iso(-60_000) };
  assert.deepEqual(conversationOrder([old, recent], active).map(x => x.id), ['recent', 'old']);
  const streaming = { ...old, lastConversationAt: iso(0) };
  assert.deepEqual(conversationOrder([streaming, recent], active).map(x => x.id), ['recent', 'old']);
  assert.deepEqual(conversationOrder([{ ...streaming, status: 'completed' }, recent], active).map(x => x.id), ['old', 'recent']);
  assert.equal(active.size, 0);
  assert.deepEqual(conversationOrder([{ id: 'b' }, { id: 'a' }]).map(x => x.id), ['a', 'b']);
});
