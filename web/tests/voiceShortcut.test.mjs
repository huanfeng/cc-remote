import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_VOICE_SHORTCUTS, decodeVoiceShortcuts, matchVoiceShortcut, typesText, voiceShortcutLabel } from '../src/domain/voiceShortcut.ts';
import { decodePreferences } from '../src/domain/preferences.ts';

const key = (code, mods = {}) => ({ code, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods });
const shortcut = (code, mods = {}, mode = 'auto') => ({ code, ctrl: false, alt: false, shift: false, meta: false, mode, ...mods });

test('a modifier key shortcut matches its own key, ignoring its own flag', () => {
  const list = DEFAULT_VOICE_SHORTCUTS;
  assert.equal(matchVoiceShortcut(list, key('AltRight', { altKey: true })), list[0]);
  assert.equal(matchVoiceShortcut(list, key('AltLeft', { altKey: true })), undefined);
  assert.equal(matchVoiceShortcut(list, key('AltRight', { altKey: true, shiftKey: true })), undefined);
  // AltGr layouts send Ctrl with Right Alt.
  assert.equal(matchVoiceShortcut(list, key('AltRight', { altKey: true, ctrlKey: true })), list[0]);
});

test('combinations need exactly their modifiers', () => {
  const list = [shortcut('Space', { ctrl: true }, 'hold'), shortcut('F9')];
  assert.equal(matchVoiceShortcut(list, key('Space', { ctrlKey: true })), list[0]);
  assert.equal(matchVoiceShortcut(list, key('Space')), undefined);
  assert.equal(matchVoiceShortcut(list, key('Space', { ctrlKey: true, shiftKey: true })), undefined);
  assert.equal(matchVoiceShortcut(list, key('F9')), list[1]);
  assert.equal(matchVoiceShortcut(list, key('F9', { altKey: true })), undefined);
});

test('keys that type text cannot be used alone', () => {
  assert.equal(typesText(shortcut('KeyV')), true);
  assert.equal(typesText(shortcut('Space')), true);
  assert.equal(typesText(shortcut('KeyV', { shift: true })), true);
  assert.equal(typesText(shortcut('KeyV', { ctrl: true, shift: true })), false);
  assert.equal(typesText(shortcut('AltRight')), false);
  assert.equal(typesText(shortcut('F13')), false);
  assert.equal(typesText(shortcut('ContextMenu')), false);
});

test('labels name the side of modifier keys', () => {
  assert.equal(voiceShortcutLabel(shortcut('AltRight'), true), '右 Alt');
  assert.equal(voiceShortcutLabel(shortcut('AltRight'), false), 'Right Alt');
  assert.equal(voiceShortcutLabel(shortcut('KeyM', { ctrl: true, shift: true }), false), 'Ctrl+Shift+M');
  assert.equal(voiceShortcutLabel(shortcut('Digit1', { alt: true }), false), 'Alt+1');
});

test('stored shortcuts are validated, and a bad list falls back to the default', () => {
  assert.deepEqual(decodeVoiceShortcuts([{ code: 'F8', mode: 'hold', ctrl: 1 }]), [shortcut('F8', {}, 'hold')]);
  assert.deepEqual(decodeVoiceShortcuts([]), []);
  assert.equal(decodeVoiceShortcuts([{ mode: 'auto' }]), undefined);
  assert.equal(decodeVoiceShortcuts('AltRight'), undefined);

  const defaults = { theme: 'system', voiceEnabled: false, voiceShortcuts: DEFAULT_VOICE_SHORTCUTS, hiddenRecaps: [] };
  const read = state => decodePreferences(JSON.stringify({ state, version: 2 }), defaults);
  assert.deepEqual(read({ voiceShortcuts: [{ code: 'F8', mode: 'hold' }] }).voiceShortcuts, [shortcut('F8', {}, 'hold')]);
  assert.equal(read({ voiceEnabled: true }).voiceEnabled, true);
  // Stored by the version that had it on by default: not a choice to keep.
  assert.equal(read({ voiceInput: true }).voiceEnabled, false);
  assert.deepEqual(read({ voiceShortcuts: [{ nope: true }] }).voiceShortcuts, DEFAULT_VOICE_SHORTCUTS);
  assert.deepEqual(read({}).voiceShortcuts, DEFAULT_VOICE_SHORTCUTS);
});
