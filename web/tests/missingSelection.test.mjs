import { test } from 'node:test';
import assert from 'node:assert/strict';
import { missingSelection } from '../src/domain/missingSelection.ts';

const sel = id => ({ kind: 'session', id });
const list = (...ids) => ids.map(id => ({ id }));

test('a session restored from last time and gone from the first list is stale', () => {
  assert.equal(missingSelection(sel('a'), undefined, list('b', 'c')), 'stale');
});

test('a session that leaves the list while open is deleted', () => {
  assert.equal(missingSelection(sel('a'), list('a', 'b'), list('b')), 'deleted');
});

test('a session just created and not yet in the list is left alone', () => {
  assert.equal(missingSelection(sel('new'), list('a'), list('a')), null);
});

test('a session still in the list, no selection, or a history conversation is not missing', () => {
  assert.equal(missingSelection(sel('a'), undefined, list('a')), null);
  assert.equal(missingSelection(null, list('a'), list()), null);
  assert.equal(missingSelection({ kind: 'native', id: 'x', provider: 'claude' }, undefined, list()), null);
});
