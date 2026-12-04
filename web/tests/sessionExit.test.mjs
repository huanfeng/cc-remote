import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const initial = { kind: 'session', id: 'initial' };
const released = [];
const warnings = [];
globalThis.location = { hash: '#/s/initial' };
globalThis.window = new EventTarget();
window.history = { state: null };
globalThis.__sessionExitTest = { released, warnings };

const hooks = registerHooks({ resolve(specifier, context, next) {
  const paths = {
    '@/store/app': '../src/store/app.ts',
    '@/lib/overlayHistory': '../src/lib/overlayHistory.ts',
    './closeSessionPage': '../src/features/session/closeSessionPage.ts',
  };
  if (paths[specifier]) return { url: new URL(paths[specifier], import.meta.url).href, shortCircuit: true };
  const mocks = {
    '@/store/transcripts': 'export const releaseSessionCache = id => globalThis.__sessionExitTest.released.push(id);',
    '@/components/ui/toast': 'export const toast = message => globalThis.__sessionExitTest.warnings.push(message);',
    '@/lib/i18n': 'export const t = en => en;',
  };
  if (mocks[specifier]) return { url: 'data:text/javascript,' + encodeURIComponent(mocks[specifier]), shortCircuit: true };
  return next(specifier, context);
} });
const { select, useApp } = await import('../src/store/app.ts');
const { closeSessionPage } = await import('../src/features/session/closeSessionPage.ts');
const { exitSession } = await import('../src/features/session/exitSession.ts');
hooks.deregister();

const session = id => ({ kind: 'session', id });
const success = { exit: async () => {} };

beforeEach(() => {
  location.hash = '#/s/initial';
  useApp.setState({ selection: initial, recentSessionIds: ['initial'], sessions: [] });
  released.length = 0;
  warnings.length = 0;
});

test('consecutive exits fall back through the previously viewed managed sessions', async () => {
  useApp.getState().setSessions([
    { id: 'initial' }, { id: 'b' }, { id: 'archived', archived: true }, { id: 'c' }, { id: 'never-viewed' },
  ]);
  location.hash = '#/s/b';
  window.dispatchEvent(new Event('hashchange'));
  select(session('archived'));
  select(session('deleted'));
  select({ kind: 'native', id: 'native-history', provider: 'codex' });
  select(session('c'));

  await exitSession(success, 'c');
  assert.deepEqual(useApp.getState().selection, session('b'));
  assert.equal(location.hash, '#/s/b');
  await exitSession(success, 'b');
  assert.deepEqual(useApp.getState().selection, initial);
  await exitSession(success, 'initial');
  assert.equal(useApp.getState().selection, null);
  assert.equal(location.hash, '#/');
  assert.deepEqual(released, ['c', 'b', 'initial']);
});

test('exit waits for the host and preserves a selection opened during the request', async () => {
  useApp.getState().setSessions([{ id: 'initial' }, { id: 'other' }]);
  let finish;
  const request = exitSession({ exit: () => new Promise(resolve => { finish = resolve; }) }, 'initial');
  assert.deepEqual(useApp.getState().selection, initial);
  assert.deepEqual(released, []);
  select(session('other'));
  finish();
  await request;
  assert.deepEqual(useApp.getState().selection, session('other'));
  assert.deepEqual(released, ['initial']);

  await exitSession(success, 'other');
  assert.equal(useApp.getState().selection, null);
});

test('exit failures leave the current page intact and show a warning', async () => {
  await exitSession({ exit: async () => { throw new Error('request failed'); } }, 'initial');
  assert.deepEqual(useApp.getState().selection, initial);
  assert.equal(location.hash, '#/s/initial');
  assert.deepEqual(released, []);
  assert.deepEqual(warnings, ['Could not exit session: request failed']);
});

test('ordinary page closures still open the empty state', () => {
  useApp.getState().setSessions([{ id: 'initial' }, { id: 'archived', archived: true }]);
  select(session('archived'));
  closeSessionPage('archived');
  assert.equal(useApp.getState().selection, null);
  assert.deepEqual(released, ['archived']);
});
