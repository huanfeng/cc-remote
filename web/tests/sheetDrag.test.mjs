import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dragOffset, shouldDismiss } from '../src/components/mobile-ui/sheetDrag.ts';

test('只允许向下拖', () => {
  assert.equal(dragOffset(100, 60), 0);
  assert.equal(dragOffset(100, 160), 60);
});

test('拖动距离足够时关闭，不够则回弹', () => {
  assert.equal(shouldDismiss(80, 2000), true);
  assert.equal(shouldDismiss(79, 2000), false);
});

test('短距离但很快的下划也关闭', () => {
  assert.equal(shouldDismiss(40, 50), true);
  assert.equal(shouldDismiss(40, 400), false);
  assert.equal(shouldDismiss(10, 5), false);
});
