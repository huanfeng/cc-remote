import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engineSupports } from '../src/domain/providers.ts';

test('built-in table applies to hosts without an engine registry', () => {
  assert.equal(engineSupports(undefined, 'claude', 'modeSwitch'), true);
  assert.equal(engineSupports(undefined, 'codex', 'modeSwitch'), false);
  assert.equal(engineSupports({}, 'codex', 'steer'), true);
});

test('a host that declares engines decides, including engines it does not list', () => {
  const info = { engines: [{ id: 'agy', name: 'Antigravity', capabilities: { modeSwitch: true, steer: false } }] };
  assert.equal(engineSupports(info, 'agy', 'modeSwitch'), true);
  assert.equal(engineSupports(info, 'agy', 'steer'), false);
  assert.equal(engineSupports(info, 'agy', 'fork'), false); // omitted capability is unsupported
  assert.equal(engineSupports(info, 'claude', 'modeSwitch'), false);
});
