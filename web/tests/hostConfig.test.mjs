import { test } from 'node:test';
import assert from 'node:assert/strict';
import { originList, proxyChanged, proxyDraft, proxyValues, usesSocks } from '../src/features/settings/hostConfigState.ts';

const none = { https: '', http: '', all: '', no: '' };

test('one proxy address covers both variables unless they differ', () => {
  const draft = proxyDraft(none);
  assert.equal(draft.separate, false);
  assert.deepEqual(proxyValues({ ...draft, https: ' http://127.0.0.1:7890 ' }), { ...none, https: 'http://127.0.0.1:7890', http: 'http://127.0.0.1:7890' });
  const split = proxyDraft({ ...none, https: 'http://a:1', all: 'socks5://b:2' });
  assert.equal(split.separate, true, 'existing differences must stay visible');
  assert.deepEqual(proxyValues(split), { ...none, https: 'http://a:1', all: 'socks5://b:2' });
});

test('opening the page is not an edit; clearing is', () => {
  for (const saved of [none, { ...none, https: 'http://a:1' }, { ...none, https: 'http://a:1', http: 'http://a:1', no: 'localhost' }]) {
    assert.equal(proxyChanged(proxyDraft(saved), saved), false);
  }
  const saved = { ...none, https: 'http://a:1', http: 'http://a:1' };
  assert.equal(proxyChanged({ ...proxyDraft(saved), https: '' }, saved), true);
});

test('SOCKS is recognised, origins are split and deduplicated', () => {
  assert.equal(usesSocks({ ...none, all: 'SOCKS5://h:1' }), true);
  assert.equal(usesSocks({ ...none, https: 'http://h:1' }), false);
  assert.deepEqual(originList(' https://a.example.com/\nhttps://b.example.com, https://a.example.com '), ['https://a.example.com', 'https://b.example.com']);
});
