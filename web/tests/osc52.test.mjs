import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeOsc52 } from '../src/features/terminal/osc52.ts';

test('an OSC 52 write decodes to its UTF-8 text', () => {
  assert.equal(decodeOsc52('c;' + Buffer.from('复制 me').toString('base64')), '复制 me');
  assert.equal(decodeOsc52(';' + Buffer.from('x').toString('base64')), 'x');
});

test('reads and malformed data copy nothing', () => {
  assert.equal(decodeOsc52('c;?'), '');
  assert.equal(decodeOsc52('c;'), '');
  assert.equal(decodeOsc52('nonsense'), '');
  assert.equal(decodeOsc52('c;***'), '');
});
