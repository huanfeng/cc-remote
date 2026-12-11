import { test } from 'node:test';
import assert from 'node:assert/strict';
import { moveItem } from '../src/domain/hostOrder.ts';

const ids = items => items.map(item => item.id).join('');
const list = ['a', 'b', 'c'].map(id => ({ id }));

test('a host moves one place up or down', () => {
  assert.equal(ids(moveItem(list, 'b', -1)), 'bac');
  assert.equal(ids(moveItem(list, 'b', 1)), 'acb');
});

test('moving past either end, or an unknown host, changes nothing', () => {
  assert.equal(moveItem(list, 'a', -1), list);
  assert.equal(moveItem(list, 'c', 1), list);
  assert.equal(moveItem(list, 'x', 1), list);
});

test('moving does not change the original list', () => {
  moveItem(list, 'a', 1);
  assert.equal(ids(list), 'abc');
});
