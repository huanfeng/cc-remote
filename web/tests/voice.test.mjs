import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeWav, insertText, SAMPLE_RATE } from '../src/features/voice/audio.ts';

test('recognized text goes in at the caret, spaced from Latin words only', () => {
  assert.deepEqual(insertText('', 0, '你好'), { text: '你好', start: 0, caret: 2 });
  assert.deepEqual(insertText('请看', 2, '这个文件'), { text: '请看这个文件', start: 2, caret: 6 });
  assert.deepEqual(insertText('open', 4, 'React'), { text: 'open React', start: 5, caret: 10 });
  assert.deepEqual(insertText('ab', 1, 'X'), { text: 'a X b', start: 2, caret: 4 });
  assert.deepEqual(insertText('用 ', 2, 'git'), { text: '用 git', start: 2, caret: 5 });
  assert.deepEqual(insertText('文件', 0, 'React 组件'), { text: 'React 组件文件', start: 0, caret: 8 });
});

test('WAV is 16 kHz mono 16-bit PCM with clamped samples', async () => {
  const blob = encodeWav(new Float32Array([0, 1, -1, 2, -0.5]));
  assert.equal(blob.type, 'audio/wav');
  const view = new DataView(await blob.arrayBuffer());
  const text = (at, n) => String.fromCharCode(...new Uint8Array(view.buffer, at, n));
  assert.equal(text(0, 4), 'RIFF');
  assert.equal(text(8, 4), 'WAVE');
  assert.equal(view.getUint16(20, true), 1);
  assert.equal(view.getUint16(22, true), 1);
  assert.equal(view.getUint32(24, true), SAMPLE_RATE);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(view.getUint32(40, true), 10);
  assert.deepEqual([0, 1, 2, 3, 4].map(i => view.getInt16(44 + i * 2, true)), [0, 32767, -32768, 32767, -16384]);
});
