// The connection log: kept per host across page loads, capped, steps that end into entries, addresses masked.
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';

register('./support/aliasLoader.mjs', import.meta.url);

const data = {};
globalThis.localStorage = {
  getItem: k => (k in data ? data[k] : null),
  setItem: (k, v) => { data[k] = String(v); },
  removeItem: k => { delete data[k]; },
};

const log = await import('../src/lib/connectionLog.ts');

test('the log is kept per host and comes back on the next page', () => {
  log.openConnectionLog('h1');
  log.connLog('first');
  const end = log.connStep('probe https://home.example.com:1111');
  assert.equal(log.useConnectionLog.getState().steps.length, 1);
  end('no answer', 'warn');
  end('twice', 'error'); // a step ends once
  assert.equal(log.useConnectionLog.getState().steps.length, 0);
  const saved = JSON.parse(data['ccn-connlog@h1']);
  assert.deepEqual(saved.map(e => e.text), ['first', 'probe https://home.example.com:1111 → no answer']);
  assert.equal(saved[1].level, 'warn');
  // Another load of the page: what was logged before is there.
  log.useConnectionLog.setState({ entries: [] });
  log.openConnectionLog('h1');
  assert.equal(log.useConnectionLog.getState().entries.length, 2);
  log.clearConnectionLog();
  assert.deepEqual(JSON.parse(data['ccn-connlog@h1']), []);
});

test('the log keeps only the last entries', () => {
  log.openConnectionLog('h2');
  for (let i = 0; i < log.MAX_LOG_ENTRIES + 20; i++) log.connLog(`line ${i}`);
  const entries = log.useConnectionLog.getState().entries;
  assert.equal(entries.length, log.MAX_LOG_ENTRIES);
  assert.equal(entries.at(-1).text, `line ${log.MAX_LOG_ENTRIES + 19}`);
});

test('addresses can be masked, and the text for a report has dates and marks', () => {
  assert.equal(log.maskAddresses('ask https://addr.example.com/ for http://10.0.0.2:8787，then', '[x]'), 'ask [x] for [x]，then');
  const text = log.logText([{ at: Date.UTC(2026, 0, 2, 3, 4, 5), level: 'error', text: 'failed' }], 'header');
  assert.match(text, /^header\n# 2026-01-0\d\n\d\d:\d\d:05\.000 ✗ failed$/);
});
