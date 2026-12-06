import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readMobileSnapshot, residentHosts } from '../src/domain/mobileWorkspace.ts';

test('mobile restores status/navigation but never destructive actions', () => {
  const raw = { version: 1, hash: '#/s/same-id', surface: { type: 'status' }, scroll: { status: 432 }, sidebarTab: 'history', historyProvider: 'codex' };
  assert.deepEqual(readMobileSnapshot(JSON.stringify(raw)), raw);
  for (const type of ['delete-session', 'attach', 'new-session', 'rename-session']) assert.equal(readMobileSnapshot(JSON.stringify({ ...raw, surface: { type } })).surface, null);
  assert.equal(readMobileSnapshot('{bad').hash, '');
  assert.equal(readMobileSnapshot(JSON.stringify({ ...raw, hash: 'https://evil.test' })).hash, '');
  assert.equal(readMobileSnapshot(JSON.stringify({ ...raw, version: 2 })).surface, null);
});

test('switching reuses documents, bounds residency, and removes deleted hosts', () => {
  const known = new Set(['a', 'b', 'c', 'd']);
  let resident = [];
  for (let i = 0; i < 30; i++) for (const id of ['a', 'b', 'c']) resident = residentHosts(resident, id, known);
  assert.deepEqual(resident, ['a', 'b', 'c']);
  assert.deepEqual(residentHosts(resident, 'a', known), ['b', 'c', 'a']);
  assert.deepEqual(residentHosts(resident, 'd', known), ['b', 'c', 'd']);
  assert.deepEqual(residentHosts(resident, 'c', new Set(['a', 'c'])), ['a', 'c']);
});
