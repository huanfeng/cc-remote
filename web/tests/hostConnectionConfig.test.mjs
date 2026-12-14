import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  HOST_CONNECTION_CONFIG_LIMIT, parseHostConnectionConfig, serializeHostConnectionConfig,
} from '../src/domain/hostConnectionConfig.ts';

const connection = {
  via: 'text',
  url: 'https://example.com/resolve?site=office%20one&port=auto',
  lan: 'https://lan.example.com/cc-remote',
  alias: '办公室服务器',
  tint: '#293c2e',
  emblem: '🖥️',
};

for (const format of ['json', 'text']) {
  test(`${format} round-trips one host without exporting the token by default`, () => {
    const host = { ...connection, token: 'private-access-token', id: 'local-id', name: 'live identity', cachedAddress: 'https://old.example.com' };
    const exported = serializeHostConnectionConfig(host, format);
    if (format === 'text') assert.match(exported, /^cc-remote#[A-Za-z0-9_-]+$/);
    assert.deepEqual(parseHostConnectionConfig(' \n' + exported + '\n'), connection);
    const json = format === 'json' ? exported : Buffer.from(exported.slice('cc-remote#'.length), 'base64url').toString();
    assert.equal(Object.hasOwn(JSON.parse(json), 'token'), false);
    assert.doesNotMatch(json, /private-access-token|local-id|live identity|old\.example/);
    assert.deepEqual(parseHostConnectionConfig(serializeHostConnectionConfig(host, format, true)), { ...connection, token: host.token });
  });
}

test('accepts a JSON file with a UTF-8 BOM and a direct HTTP host', () => {
  const direct = { via: 'direct', url: 'http://[::1]:8080/a' };
  assert.deepEqual(parseHostConnectionConfig('\uFEFF' + serializeHostConnectionConfig(direct, 'json')), direct);
});

test('rejects unknown formats, unsafe addresses and oversized import data', () => {
  const valid = { type: 'cc-remote-host', version: 1, ...connection };
  for (const patch of [
    { type: 'other' }, { version: 2 }, { via: 'redirect' }, { url: '/local' },
    { url: 'file:///tmp/host' }, { url: 'https://user:secret@example.com' },
    { lan: 'data:text/plain,example' }, { token: {} }, { token: 'a\nb' }, { tint: 'invalid' },
  ]) {
    assert.throws(() => parseHostConnectionConfig(JSON.stringify({ ...valid, ...patch })));
  }
  for (const invalid of ['', '[]', 'cc-remote#%', 'cc-remote#_w', 'x'.repeat(HOST_CONNECTION_CONFIG_LIMIT + 1)]) {
    assert.throws(() => parseHostConnectionConfig(invalid));
  }
});

test('a list of addresses round-trips with the main one by position, and a lone main address exports nothing', async () => {
  const { exportedAddrs, importedAddrs } = await import('../src/domain/hostConnectionConfig.ts');
  const host = { url: 'https://tunnel.example.com', addrs: [{ id: 'a', label: '家里', url: 'https://home.example.com' }, { id: 'main', main: true, url: '' }, { id: 'b', url: 'http://10.8.0.2:8787' }] };
  const config = { via: 'direct', url: host.url, ...exportedAddrs(host) };
  assert.equal(config.lan, 'https://home.example.com');
  const parsed = parseHostConnectionConfig(serializeHostConnectionConfig(config, 'text'));
  assert.deepEqual(parsed, config);
  let n = 0;
  assert.deepEqual(importedAddrs(parsed, () => `new${++n}`).map(a => [a.id, a.label, a.url, a.main]),
    [['new1', '家里', 'https://home.example.com', false], ['main', '', host.url, true], ['new2', '', 'http://10.8.0.2:8787', false]]);
  assert.deepEqual(exportedAddrs({ url: host.url }), {});
});

test('an older export with only a home-network address lists it before the main one', async () => {
  const { importedAddrs } = await import('../src/domain/hostConnectionConfig.ts');
  const parsed = parseHostConnectionConfig(JSON.stringify({ type: 'cc-remote-host', version: 1, via: 'direct', url: 'https://a.example.com', lan: 'https://lan.example.com' }));
  assert.deepEqual(importedAddrs(parsed, () => 'x').map(a => [a.url, a.main]), [['https://lan.example.com', false], ['https://a.example.com', true]]);
});

test('rejects malformed address lists', () => {
  const valid = { type: 'cc-remote-host', version: 1, via: 'direct', url: 'https://a.example.com' };
  for (const addrs of ['x', [1], [{ url: '/local' }], [{ url: 'file:///x' }], [{ url: 'https://a.example.com', label: 'x'.repeat(21) }], [{ url: 'https://a.example.com', label: 'a\nb' }], Array(9).fill({ main: true })]) {
    assert.throws(() => parseHostConnectionConfig(JSON.stringify({ ...valid, addrs })));
  }
});

test('each address may be direct or found through a text entry, and the export keeps which', async () => {
  const { exportedAddrs, importedAddrs } = await import('../src/domain/hostConnectionConfig.ts');
  const host = {
    url: 'https://tunnel.example.com', entry: 'https://example.com/main.txt', via: 'text',
    addrs: [
      { id: 'a', label: '家里', url: 'https://home.example.com:45678', entry: 'https://example.com/home.txt?k=1' },
      { id: 'main', main: true, url: '' },
      { id: 'b', url: 'https://vpn.example.com' },
    ],
  };
  const exported = exportedAddrs(host);
  // The legacy single address is a direct one: a found address would go stale there.
  assert.equal(exported.lan, 'https://vpn.example.com');
  assert.deepEqual(exported.addrs, [
    { url: 'https://example.com/home.txt?k=1', via: 'text', label: '家里' }, { main: true }, { url: 'https://vpn.example.com' },
  ]);
  const config = { via: 'text', url: host.entry, ...exported };
  const parsed = parseHostConnectionConfig(serializeHostConnectionConfig(config, 'json'));
  assert.deepEqual(parsed, config);
  let n = 0;
  assert.deepEqual(importedAddrs(parsed, () => `new${++n}`).map(a => [a.id, a.url, a.entry, a.main]), [
    ['new1', '', 'https://example.com/home.txt?k=1', false], ['main', '', host.entry, true], ['new2', 'https://vpn.example.com', undefined, false],
  ]);
  assert.throws(() => parseHostConnectionConfig(JSON.stringify({ type: 'cc-remote-host', version: 1, via: 'direct', url: 'https://a.example.com', addrs: [{ url: 'https://b.example.com', via: 'jump' }] })));
});
