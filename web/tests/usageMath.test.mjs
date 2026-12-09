import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  barLayout, compactNumber, costText, fullest, hasRecordedCost, ringLevel, countdown, durationText, fetchedText, historyTicks, lineRuns, meterVisible, niceMax, quotaResetSegments, quotaWindows, usageLevel, validWindow,
} from '../src/features/status/usageMath.ts';

const NOW = Date.parse('2026-11-07T12:00:00Z');
const at = ms => new Date(NOW + ms).toISOString();

test('cost display distinguishes missing data from a reported zero', () => {
  for (const reading of [{ costUSD: 0, costReported: false }, { costUSD: 0, costKnown: true }, { costUSD: 0 }, { costUSD: NaN, costReported: true }]) {
    assert.equal(hasRecordedCost(reading), false);
    assert.equal(costText(reading), 'No cost data');
  }
  assert.equal(hasRecordedCost({ costUSD: 0, costReported: true }), true);
  assert.equal(costText({ costUSD: 0, costReported: true }), '$0.00');
  assert.equal(costText({ costUSD: 1.25 }), '$1.25');
});

test('fetch age stays relative and missing or invalid timestamps never appear fresh', () => {
  assert.equal(fetchedText(at(-30_000), NOW), 'Fetched just now');
  assert.equal(fetchedText(at(-120_000), NOW), 'Fetched 2 min ago');
  assert.equal(fetchedText(at(-7_200_000), NOW), 'Fetched 2 h ago');
  assert.equal(fetchedText(at(-172_800_000), NOW), 'Fetched 2 d ago');
  assert.equal(fetchedText(undefined, NOW), 'Fetch time unknown');
  assert.equal(fetchedText('invalid', NOW), 'Fetch time unknown');
});

test('countdown: days, hours and minutes, rounded up; empty when unknown', () => {
  assert.equal(countdown(at(3 * 86_400_000 + 4 * 3600_000), NOW), '3d 4h');
  assert.equal(countdown(at(2 * 3600_000 + 15 * 60_000), NOW), '2h 15m');
  assert.equal(countdown(at(8 * 60_000 + 1), NOW), '9m');
  assert.equal(countdown(at(-60_000), NOW), '0m');
  assert.equal(countdown(undefined, NOW), '');
  assert.equal(countdown('not a date', NOW), '');
});

test('quota reset cells fill by hour or day from the right, including partial cells', () => {
  const hour = 3_600_000;
  assert.deepEqual(quotaResetSegments('5h', at(2.5 * hour), NOW), [0, 0, 50, 100, 100]);
  assert.deepEqual(quotaResetSegments('5h', at(hour / 4), NOW), [0, 0, 0, 0, 25]);
  assert.deepEqual(quotaResetSegments('7d', at(4.5 * 24 * hour), NOW), [0, 0, 50, 100, 100, 100, 100]);
  assert.deepEqual(quotaResetSegments('7d', at(12 * hour), NOW), [0, 0, 0, 0, 0, 0, 50]);
  assert.deepEqual(quotaResetSegments('5h', at(8 * hour), NOW), [100, 100, 100, 100, 100]);
  assert.deepEqual(quotaResetSegments('5h', at(0), NOW), [0, 0, 0, 0, 0]);
  assert.deepEqual(quotaResetSegments('5h', at(-hour), NOW), [0, 0, 0, 0, 0]);
  assert.deepEqual(quotaResetSegments('5h', undefined, NOW), []);
  assert.deepEqual(quotaResetSegments('7d', 'invalid', NOW), []);
  assert.deepEqual(quotaResetSegments('2d', at(hour), NOW), []);
  assert.deepEqual(quotaResetSegments(300, at(2.5 * hour), NOW), [0, 0, 50, 100, 100]);
  assert.deepEqual(quotaResetSegments(10080, at(12 * hour), NOW), [0, 0, 0, 0, 0, 0, 50]);
  assert.deepEqual(quotaResetSegments(1440, at(hour), NOW), []);
});

test('usage level: severity wins, else 75/90 thresholds', () => {
  assert.equal(usageLevel({ percent: 10, severity: 'warning' }), 'warn');
  assert.equal(usageLevel({ percent: 10, severity: 'critical' }), 'high');
  assert.equal(usageLevel({ percent: 74 }), 'ok');
  assert.equal(usageLevel({ percent: 75 }), 'warn');
  assert.equal(usageLevel({ percent: 90 }), 'high');
  assert.equal(validWindow({ percent: 101 }), false);
  assert.equal(validWindow({ percent: NaN }), false);
});

test('quota windows: Claude 5h/7d, Codex labels from windowMinutes', () => {
  assert.deepEqual(quotaWindows(undefined, 'claude').map(w => w.label), ['5h', '7d']);
  const codex = { available: true, usage: { windows: [{ percent: 1, windowMinutes: 300 }, { percent: 2, windowMinutes: 10080 }, { percent: 3, windowMinutes: 2880 }, { percent: 4 }] } };
  assert.deepEqual(quotaWindows(codex, 'codex').map(w => w.label), ['5h', '7d', '2d', 'Primary']);
  assert.deepEqual(quotaWindows({ available: true, usage: {} }, 'codex'), []);
});

test('meter visibility: hidden without a subscription or Codex windows', () => {
  assert.equal(meterVisible(undefined, 'claude'), false);
  assert.equal(meterVisible({ available: false, reason: 'api-key' }, 'claude'), false);
  assert.equal(meterVisible({ available: false, error: 'expired' }, 'claude'), true);
  assert.equal(meterVisible({ available: true, usage: { fiveHour: { percent: 3 } } }, 'codex'), false);
  assert.equal(meterVisible({ available: true, usage: { windows: [] } }, 'codex'), true);
});

test('line runs: scaled into the box, broken at long gaps, clamped', () => {
  const box = { width: 120, height: 60, padLeft: 10, padRight: 10, padTop: 5, padBottom: 5 };
  const start = NOW - 100 * 60_000, end = NOW;
  const runs = lineRuns([
    { at: at(-100 * 60_000), value: 0 },
    { at: at(-90 * 60_000), value: 100 },
    { at: at(-30 * 60_000), value: 150 },
    { at: at(-20 * 60_000) },
    { at: at(0), value: 50 },
  ], start, end, box);
  assert.equal(runs.length, 2);
  assert.deepEqual(runs[0], [[10, 55], [20, 5]]);
  assert.deepEqual(runs[1], [[80, 5], [110, 30]]);
});

test('nice max and bar layout', () => {
  assert.equal(niceMax(0), 1);
  assert.equal(niceMax(52), 100);
  assert.equal(niceMax(22), 25);
  assert.equal(niceMax(4), 5);
  assert.equal(niceMax(1.7), 2);
  const box = { width: 100, height: 50, padLeft: 0, padRight: 0, padTop: 0, padBottom: 0 };
  const { max, bars } = barLayout([0, 5, 10, 20], box, 0.5);
  assert.equal(max, 20);
  assert.deepEqual(bars.map(b => b.height), [0, 12.5, 25, 50]);
  assert.deepEqual(bars.map(b => b.x), [6.3, 31.3, 56.3, 81.3]);
  assert.equal(bars[3].y, 0);
});

test('ticks, durations and compact numbers', () => {
  assert.equal(historyTicks(24, NOW).length, 5);
  assert.equal(historyTicks(168, NOW).length, 8);
  assert.ok(historyTicks(720, NOW).length <= 9);
  assert.equal(durationText(7 * 3600 + 5 * 60), '7h 5m');
  assert.equal(durationText(2 * 86400 + 3600), '2d 1h');
  assert.equal(durationText(42), '42s');
  assert.equal(compactNumber(48_200_000), '48.2M');
  assert.equal(compactNumber(1234), '1.2K');
  assert.equal(compactNumber(999), '999');
});

test('ring level: 80/95 thresholds, host severity can raise it; fullest window', () => {
  assert.equal(ringLevel({ percent: 79 }), 'ok');
  assert.equal(ringLevel({ percent: 80 }), 'warn');
  assert.equal(ringLevel({ percent: 94 }), 'warn');
  assert.equal(ringLevel({ percent: 95 }), 'high');
  assert.equal(ringLevel({ percent: 10, severity: 'warning' }), 'warn');
  assert.equal(ringLevel({ percent: 96, severity: 'warning' }), 'high');
  assert.equal(fullest([{ percent: 37 }, undefined, { percent: 64 }, { percent: 200 }]).percent, 64);
  assert.equal(fullest([undefined]), undefined);
});

test('agy limits are labelled by model group, the session model\'s group first', () => {
  const win = (name, windowMinutes, percent) => ({ name, windowMinutes, percent });
  const usage = { available: true, usage: { windows: [
    win('Gemini', 10080, 18), win('Gemini', 300, 73), win('Claude/GPT', 10080, 30), win('Claude/GPT', 300, 0),
  ] } };
  assert.deepEqual(quotaWindows(usage, 'agy', 'gemini-4-neon').map(w => w.label), ['Gemini 5h', 'Gemini 7d', 'Claude/GPT 5h', 'Claude/GPT 7d']);
  assert.deepEqual(quotaWindows(usage, 'agy', 'claude-sonnet-5-5').map(w => w.label), ['Claude/GPT 5h', 'Claude/GPT 7d', 'Gemini 5h', 'Gemini 7d']);
  assert.equal(new Set(quotaWindows(usage, 'agy').map(w => w.key)).size, 4);
  assert.equal(meterVisible(usage, 'agy'), true);
  assert.equal(meterVisible({ available: true }, 'agy'), false); // no windows: nothing to draw
});
