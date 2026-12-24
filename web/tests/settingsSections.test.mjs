import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SETTINGS_SECTIONS, settingsDestination } from '../src/domain/settingsSections.ts';

test('every section leads to itself', () => {
  for (const name of SETTINGS_SECTIONS) assert.equal(settingsDestination(name), name);
});

test('names saved by earlier versions still lead to their content', () => {
  for (const name of ['defaults', 'claude', 'codex', 'agy']) assert.equal(settingsDestination(name), 'engines');
  assert.equal(settingsDestination('computer'), 'host');
  assert.equal(settingsDestination('oauth'), 'suppliers');
  assert.equal(settingsDestination('browser'), 'appearance');
  assert.equal(settingsDestination('hostConfig'), 'network');
});

test('no name or an unknown one leads nowhere', () => {
  for (const name of [undefined, '', 'gone', 'constructor']) assert.equal(settingsDestination(name), undefined);
});
