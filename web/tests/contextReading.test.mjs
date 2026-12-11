import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contextReading, formatTokens } from '../src/domain/contextReading.ts';

const result = (seq, usage, modelUsage) => ({ seq, kind: 'result', payload: { usage, modelUsage } });
const call = (input, create, read) => ({ input_tokens: input, cache_creation_input_tokens: create, cache_read_input_tokens: read });

test('a managed Claude session reads its context from the last API call of the latest result', () => {
  const events = [
    result(1, { ...call(99, 99, 99), iterations: [call(1, 1, 1)] }, { m: { contextWindow: 200000 } }),
    result(2, { ...call(5, 600000, 900000), iterations: [call(2, 614, 179370), call(2, 700, 179984)] }, { 'claude-sonnet-5-5': { contextWindow: 1000000, costUSD: 3 }, 'claude-haiku': { contextWindow: 200000, costUSD: 0.1 } }),
  ];
  const r = contextReading('claude', undefined, events);
  assert.equal(r.tokens, 2 + 700 + 179984);
  assert.equal(r.capacity, 1000000);
  assert.ok(Math.abs(r.percent - 18.0686) < 0.001);
});

test('failed turns and results without per-call usage are skipped', () => {
  const ok = result(1, { iterations: [call(10, 0, 90)] }, { m: { contextWindow: 1000 } });
  const failed = result(2, { iterations: [] }, {});
  const old = result(3, call(5, 5, 5), { m: { contextWindow: 1000 } }); // totals only: cannot tell the context
  assert.deepEqual(contextReading('claude', undefined, [ok, failed, old]), { tokens: 100, capacity: 1000, percent: 10 });
  assert.deepEqual(contextReading('claude', undefined, [failed, old]), {});
});

test('the host-reported reading wins, and other engines are unaffected', () => {
  const events = [result(1, { iterations: [call(1, 1, 1)] }, { m: { contextWindow: 10 } })];
  assert.equal(contextReading('claude', { contextTokens: 50, contextSize: 100 }, events).percent, 50);
  assert.deepEqual(contextReading('agy', undefined, events), {});
});

test('after a compaction the context is the boundary size, not the compacting turn\'s result', () => {
  const big = result(1, { ...call(0, 0, 0), iterations: [call(1, 0, 180000)] }, { m: { contextWindow: 200000 } });
  const compact = { seq: 2, kind: 'compact', payload: { compact_metadata: { trigger: 'manual', pre_tokens: 180001, post_tokens: 9000 } } };
  const closing = result(3, { ...call(0, 0, 0), iterations: [call(1, 0, 180001)] }, { m: { contextWindow: 200000 } });
  assert.deepEqual(contextReading('claude', undefined, [big, compact, closing]), { tokens: 9000, capacity: 200000, percent: 4.5 });
  // A later answer replaces the boundary size.
  const next = result(5, { ...call(0, 0, 0), iterations: [call(1, 0, 20000)] }, { m: { contextWindow: 200000 } });
  assert.equal(contextReading('claude', undefined, [big, compact, closing, { seq: 4, kind: 'assistant' }, next]).tokens, 20001);
});

test('/clear drops the earlier Codex usage reading', () => {
  const usage = { seq: 1, kind: 'status', payload: { tokenUsage: { last: { totalTokens: 90000 }, modelContextWindow: 200000 } } };
  const clear = { seq: 2, kind: 'compact', payload: { clear: true } };
  assert.equal(contextReading('codex', undefined, [usage]).tokens, 90000);
  assert.equal(contextReading('codex', undefined, [usage, clear]).tokens, undefined);
  const fresh = { ...usage, seq: 3, payload: { tokenUsage: { last: { totalTokens: 5000 }, modelContextWindow: 200000 } } };
  assert.equal(contextReading('codex', undefined, [usage, clear, fresh]).tokens, 5000);
});

test('/clear resets the Claude reading until the next answer', () => {
  const big = result(1, { ...call(0, 0, 0), iterations: [call(1, 0, 180000)] }, { m: { contextWindow: 200000 } });
  assert.deepEqual(contextReading('claude', undefined, [big, { seq: 2, kind: 'compact', payload: { clear: true } }]), {});
});

test('a percentage measured against a smaller compact window is explained', () => {
  const r = contextReading('claude', { contextTokens: 363312, contextSize: 1000000, contextPercent: 91 });
  assert.equal(r.percent, 91);
  assert.equal(r.compactWindow, 400000);
  // A percentage that agrees with tokens / capacity needs no explanation.
  assert.equal(contextReading('claude', { contextTokens: 363312, contextSize: 1000000, contextPercent: 36 }).compactWindow, undefined);
});

test('token counts are shortened', () => {
  assert.deepEqual([363312, 1000000, 1250000, 12345, 999, 100000].map(formatTokens), ['363K', '1M', '1.25M', '12.3K', '999', '100K']);
});
