import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversationLink, desktopSessionHash, markdownLink, sessionPermalink } from '../src/domain/conversationLinks.ts';
import { appendConversationQuote } from '../src/features/composer/composerLogic.ts';

const page = 'tauri://localhost/index.html?host=private&desktop-tab=local';
const host = 'https://ccr.example.test/remote?token=secret';

test('session permalinks use the server address without WebView state or credentials', () => {
  const value = 'https://ccr.example.test/remote#/s/a%2Fb';
  assert.equal(sessionPermalink(host, '#/s/a%2Fb'), value);
  for (const link of ['#/s/a%2Fb', 'tauri://localhost/index.html?host=other#/s/a%2Fb', 'http://tauri.localhost/#/s/a%2Fb']) {
    assert.deepEqual(conversationLink(link, undefined, page, host), { kind: 'session', value, open: true });
  }
  assert.equal(sessionPermalink('https://user:password@ccr.example.test', '#/s/1'), undefined);
  assert.equal(sessionPermalink(page, '#/s/1'), undefined);
  assert.equal(sessionPermalink('http://tauri.localhost/', '#/s/1'), undefined);
  assert.equal(desktopSessionHash('https://tauri.localhost/#/native-codex/abc'), '#/native-codex/abc');
  assert.equal(desktopSessionHash('https://tauri.localhost/#/s/%E0'), undefined);
  assert.equal(desktopSessionHash('tauri://elsewhere/#/s/1'), undefined);
  assert.deepEqual(conversationLink('#/s/1', undefined, page, ''), { kind: 'unsupported' });
});

test('file and heading targets are not resolved through the desktop URL', () => {
  assert.deepEqual(conversationLink('#', 'src/test.ts', page, host), { kind: 'file', value: 'src/test.ts', open: true });
  assert.deepEqual(conversationLink('#setup', undefined, page, host), { kind: 'heading', value: '#setup', open: true });
  assert.deepEqual(conversationLink('https://example.test/docs?q=1#setup', undefined, page, host),
    { kind: 'web', value: 'https://example.test/docs?q=1#setup', open: true });
  for (const value of ['javascript:alert(1)', 'file:///C:/example.txt', 'blob:tauri://localhost/id', 'http://tauri.localhost/#setup']) {
    assert.deepEqual(conversationLink(value, undefined, page, host), { kind: 'unsupported' });
  }
});

test('Markdown copies and prompt quotes preserve the draft and quote each line', () => {
  assert.equal(markdownLink('Read [docs]', 'https://example.test/a(b)'), '[Read \\[docs\\]](<https://example.test/a(b)>)');
  assert.equal(appendConversationQuote('My draft\n', ' one\n\ntwo '), 'My draft\n\n> one\n>\n> two\n\n');
  assert.equal(appendConversationQuote('My draft', '  '), 'My draft');
});
