import { test } from 'node:test';
import assert from 'node:assert/strict';
import { leftOffset, lockDirection } from '../src/components/mobile-ui/sheetDrag.ts';

test('只统计向左的位移', () => {
  assert.equal(leftOffset(200, 120), 80);
  assert.equal(leftOffset(200, 260), 0);
});

test('方向锁定：微小移动不判定', () => {
  assert.equal(lockDirection(-5, 4), null);
});

test('方向锁定：横向向左接管', () => {
  assert.equal(lockDirection(-20, 5), true);
});

test('方向锁定：竖向滚动与向右都放弃', () => {
  assert.equal(lockDirection(-5, 30), false);
  assert.equal(lockDirection(25, 3), false);
});
