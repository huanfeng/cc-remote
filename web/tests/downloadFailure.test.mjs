import { test } from 'node:test';
import assert from 'node:assert/strict';
import { downloadFailure } from '../src/domain/downloadFailure.ts';

test('download failure codes become words', () => {
  const say = code => downloadFailure(code, en => en);
  assert.equal(say('expired'), 'The link expired');
  assert.equal(say('status:403'), 'The host refused it (HTTP 403)');
  assert.equal(say('network:error: tcp: refused'), 'Connection lost: error: tcp: refused');
  assert.equal(say('write:No space left on device (os error 28)'), 'Not enough storage on the phone');
  assert.equal(say(''), 'Download failed');
});
