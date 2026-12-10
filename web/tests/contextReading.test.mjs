import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contextReading } from '../src/domain/contextReading.ts';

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
