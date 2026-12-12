import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTouchOpenGate } from '../src/components/ui/touchOpenGate.ts';

test('鼠标按下不拦截，沿用 Radix 的按下即开', () => {
  const gate = createTouchOpenGate();
  assert.equal(gate.pointerDown('mouse', false), false);
  assert.equal(gate.click(), null);
});

test('触屏按下被拦截，抬手 click 才打开', () => {
  const gate = createTouchOpenGate();
  assert.equal(gate.pointerDown('touch', false), true);
  assert.equal(gate.click(), true);
});

test('触屏滑动（pointercancel）不会打开菜单', () => {
  const gate = createTouchOpenGate();
  gate.pointerDown('touch', false);
  gate.pointerCancel();
  assert.equal(gate.click(), null);
});

test('菜单已开时触屏点按触发器会关闭', () => {
  const gate = createTouchOpenGate();
  gate.pointerDown('pen', true);
  assert.equal(gate.click(), false);
});

test('一次按下只产生一次切换', () => {
  const gate = createTouchOpenGate();
  gate.pointerDown('touch', false);
  assert.equal(gate.click(), true);
  assert.equal(gate.click(), null);
});

test('键盘/程序化 click（无按下记录）不处理', () => {
  assert.equal(createTouchOpenGate().click(), null);
});
