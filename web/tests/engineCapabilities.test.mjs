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

import { hostProviders, newSessionBody, providerAvailable, providerEfforts, providerName, providerOf, providerQuery, dangerousPermission } from '../src/domain/providers.ts';
import { permissionOptions, modelEfforts } from '../src/features/pickers/options.ts';

test('agy is listed only when the host declares it', () => {
  assert.deepEqual(hostProviders({ providers: ['claude', 'codex', 'agy'] }), ['claude', 'codex', 'agy']);
  assert.deepEqual(hostProviders({ providers: ['claude', 'codex'] }), ['claude', 'codex']);
  assert.deepEqual(hostProviders({}), ['claude']);
});

test('agy provider helpers', () => {
  assert.equal(providerOf({ provider: 'agy' }), 'agy');
  assert.equal(providerOf({ provider: 'nonsense' }), 'claude');
  assert.equal(providerName('agy'), 'Antigravity');
  assert.equal(providerQuery('/api/models', 'agy'), '/api/models?provider=agy');
  assert.equal(providerQuery('/api/models?x=1', 'agy'), '/api/models?x=1&provider=agy');
  assert.equal(providerQuery('/api/models', 'claude'), '/api/models');
  assert.deepEqual(providerEfforts('agy'), ['low', 'medium', 'high', 'xhigh']);
  assert.equal(dangerousPermission('auto', 'agy'), true);
  assert.equal(dangerousPermission('plan', 'agy'), false);
  assert.equal(providerAvailable({ agyAvailable: false }, 'agy'), false);
  assert.equal(providerAvailable({ agyAvailable: false }, 'claude'), true);
  assert.equal(providerAvailable(undefined, 'agy'), true);
});

test('agy sessions are created managed, with the engine named', () => {
  const body = newSessionBody('agy', ' t ', ' /work ', { permissionMode: 'auto', model: ' gemini-4-neon ', effort: 'high' }, 'managed', false);
  assert.equal(body.provider, 'agy');
  assert.equal(body.mode, 'managed');
  assert.equal(body.model, 'gemini-4-neon');
  assert.equal(body.confirmDangerous, true);
  assert.equal('trustFolder' in body, false);
});

test('agy modes and efforts come from its own lists', () => {
  assert.deepEqual(permissionOptions('agy').map(o => o.value), ['default', 'accept-edits', 'auto', 'plan']);
  const models = [{ id: 'gemini-4-neon', label: 'x', source: 'agy', efforts: ['low', 'high'] }];
  assert.deepEqual(modelEfforts(models, 'gemini-4-neon', 'agy'), ['low', 'high']);
  assert.deepEqual(modelEfforts(models, 'unknown', 'agy'), ['low', 'medium', 'high', 'xhigh']);
});

import { nativeRoute, sessionKey } from '../src/domain/providers.ts';

test('every engine with native history has its own conversation route', () => {
  assert.equal(engineSupports(undefined, 'agy', 'nativeHistory'), true);
  assert.equal(engineSupports(undefined, 'agy', 'fork'), false);
  assert.equal(nativeRoute('claude'), 'native');
  assert.equal(nativeRoute('codex'), 'native-codex');
  assert.equal(nativeRoute('agy'), 'native-agy');
  assert.equal(sessionKey('x', true, 'agy'), 'native-agy:x');
  assert.equal(sessionKey('x', false, 'agy'), 'session:x');
});

import { providerQuery as httpProviderQuery } from '../src/backend/http/client.ts';

test('requests name every engine but the default Claude Code', () => {
  assert.equal(httpProviderQuery('/api/native/sessions', 'claude'), '/api/native/sessions');
  assert.equal(httpProviderQuery('/api/native/sessions', undefined), '/api/native/sessions');
  assert.equal(httpProviderQuery('/api/native/sessions', 'codex'), '/api/native/sessions?provider=codex');
  assert.equal(httpProviderQuery('/api/native/sessions', 'agy'), '/api/native/sessions?provider=agy');
  assert.equal(httpProviderQuery('/api/models?x=1', 'agy'), '/api/models?x=1&provider=agy');
});

import { shownProviders } from '../src/domain/providers.ts';

test('only installed engines that are not turned off are offered, and never none', () => {
  const info = { providers: ['claude', 'codex', 'agy'], claudeAvailable: true, codexAvailable: true, agyAvailable: false };
  assert.deepEqual(shownProviders(info), ['claude', 'codex']);
  assert.deepEqual(shownProviders({ ...info, hiddenEngines: ['claude'] }), ['codex']);
  assert.deepEqual(shownProviders({ ...info, hiddenEngines: ['claude', 'codex'] }), ['claude', 'codex']);
  assert.deepEqual(shownProviders({ ...info, claudeAvailable: false, codexAvailable: false }), ['claude', 'codex', 'agy']);
  assert.deepEqual(shownProviders(undefined), ['claude']);
});
