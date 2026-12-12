import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasUnsentInput, whenNoUnsentInput } from '../src/lib/unsentInput.ts';

test('文本框里有字才算有未发送输入', () => {
  assert.equal(hasUnsentInput({ tagName: 'TEXTAREA', value: 'hello' }), true);
  assert.equal(hasUnsentInput({ tagName: 'TEXTAREA', value: '  \n' }), false);
  assert.equal(hasUnsentInput({ tagName: 'INPUT', type: 'text', value: 'x' }), true);
  assert.equal(hasUnsentInput({ tagName: 'INPUT', type: 'checkbox', value: 'on' }), false);
});

test('可编辑区、按钮和空焦点', () => {
  assert.equal(hasUnsentInput({ tagName: 'DIV', isContentEditable: true, textContent: 'draft' }), true);
  assert.equal(hasUnsentInput({ tagName: 'BUTTON', value: 'x' }), false);
  assert.equal(hasUnsentInput(null), false);
});

test('没有未发送输入时立刻执行', () => {
  let ran = 0;
  whenNoUnsentInput(() => { ran++; }, { check: () => false, intervalMs: 5 });
  assert.equal(ran, 1);
});

test('有未发送输入时推迟，清空后只执行一次', async () => {
  let typing = true, ran = 0;
  whenNoUnsentInput(() => { ran++; }, { check: () => typing, intervalMs: 5 });
  whenNoUnsentInput(() => { ran++; }, { check: () => typing, intervalMs: 5 }); // 重复调用不再排队
  await new Promise(r => setTimeout(r, 30));
  assert.equal(ran, 0);
  typing = false;
  await new Promise(r => setTimeout(r, 30));
  assert.equal(ran, 1);
});

test('等待开始时提示一次，执行前收起提示', async () => {
  const log = [];
  let typing = true;
  whenNoUnsentInput(() => log.push('run'), { check: () => typing, intervalMs: 5, onBlocked: () => { log.push('notice'); return () => log.push('dismiss'); } });
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(log, ['notice']);
  typing = false;
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(log, ['notice', 'dismiss', 'run']);
});
