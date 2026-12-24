import { test } from 'node:test';
import assert from 'node:assert/strict';
import { voiceChanged, voiceDraft, voiceKeyRemoval, voiceWrite } from '../src/features/voice/voiceSettingsState.ts';

const status = {
  supported: true, tiers: [], install: null, tier: 'accurate', hotwords: 'pnpm', builtinHotwords: '', idleMinutes: 10, clean: true, live: false,
  polish: { baseUrl: 'https://api.example.com', model: 'demo', hasKey: true },
};

test('only real edits count as unsaved', () => {
  const saved = voiceDraft(status);
  assert.equal(voiceChanged({ ...saved }, saved), false);
  assert.equal(voiceChanged({ ...saved, hotwords: 'pnpm ' }, saved), false);
  for (const edit of [{ tier: 'light' }, { hotwords: 'pnpm, vite' }, { idle: '' }, { clean: false }, { live: true }, { baseUrl: '' }, { model: 'x' }, { apiKey: 'fixture-key-not-real' }]) {
    assert.equal(voiceChanged({ ...saved, ...edit }, saved), true, JSON.stringify(edit));
  }
});

test('saving keeps the key unless a new one is typed', () => {
  const saved = voiceDraft(status);
  assert.equal('apiKey' in voiceWrite(saved).polish, false);
  assert.equal(voiceWrite({ ...saved, apiKey: ' fixture-key-not-real ' }).polish.apiKey, 'fixture-key-not-real');
});

test('removing the key sends every other setting as the host has it', () => {
  assert.deepEqual(voiceKeyRemoval(status), {
    tier: 'accurate', hotwords: 'pnpm', idleMinutes: 10, clean: true, live: false,
    polish: { baseUrl: 'https://api.example.com', model: 'demo', apiKey: '' },
  });
});
