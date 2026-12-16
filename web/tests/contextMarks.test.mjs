import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contextMark, secondsBetween, settingChange } from '../src/domain/contextMarks.ts';

test('contextMark reads /clear and compaction metadata', () => {
  assert.deepEqual(contextMark({ clear: true }), { kind: 'clear' });
  assert.deepEqual(contextMark({ compact_metadata: { trigger: 'manual', pre_tokens: 120000, post_tokens: 22000 } }),
    { kind: 'compact', trigger: 'manual', pre: 120000, post: 22000, saved: 82 });
  assert.deepEqual(contextMark({ compact_metadata: { trigger: 'auto', pre_tokens: 50000 } }),
    { kind: 'compact', trigger: 'auto', pre: 50000, post: undefined, saved: undefined });
  assert.deepEqual(contextMark(undefined), { kind: 'compact', trigger: undefined, pre: undefined, post: undefined, saved: undefined });
  assert.equal(contextMark({ compact_metadata: { pre_tokens: 100, post_tokens: 300 } }).saved, undefined, 'a growth is not a saving');
});

test('settingChange reads the host setting event', () => {
  assert.deepEqual(settingChange({ setting: { name: 'model', from: '', to: 'opus' } }), { name: 'model', from: '', to: 'opus' });
  assert.deepEqual(settingChange({ setting: { name: 'effort', from: 'high' } }), { name: 'effort', from: 'high', to: '' });
  assert.equal(settingChange({ setting: { name: 'title', from: 'a', to: 'b' } }), undefined);
  assert.equal(settingChange(null), undefined);
});

test('secondsBetween rounds and rejects bad input', () => {
  assert.equal(secondsBetween('2026-01-01T00:00:00Z', '2026-01-01T00:00:18.4Z'), 18);
  assert.equal(secondsBetween('2026-01-01T00:00:18Z', '2026-01-01T00:00:00Z'), undefined);
  assert.equal(secondsBetween(undefined, '2026-01-01T00:00:00Z'), undefined);
});
