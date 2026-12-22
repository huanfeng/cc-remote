import assert from 'node:assert/strict';
import { test } from 'node:test';
import { usageHostOptions, usagePaceFast } from '../src/features/settings/usageQueryState.ts';

test('a host count outside the usual choices stays selectable', () => {
  assert.ok(usageHostOptions(7).includes(7));
  assert.equal(new Set(usageHostOptions(3)).size, usageHostOptions(3).length);
});

test('only a pace faster than recommended warns', () => {
  const v = (intervalMinutes, minGapMinutes) => ({ accounts: [], intervalMinutes, minGapMinutes, recommended: { intervalMinutes: 30, minGapMinutes: 3 } });
  assert.equal(usagePaceFast(v(30, 3)), false);
  assert.equal(usagePaceFast(v(60, 10)), false);
  assert.equal(usagePaceFast(v(10, 3)), true);
  assert.equal(usagePaceFast(v(30, 1)), true);
  assert.equal(usagePaceFast({ accounts: [], intervalMinutes: 10 }), false);
});
