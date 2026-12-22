// The address switching of a standalone page, run for real: hosts.ts is loaded as the page loads it, against a
// fake browser and a fake network, once per scenario (a page's address is fixed for its lifetime).
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { register } from 'node:module';
import { test } from 'node:test';

register('./support/aliasLoader.mjs', import.meta.url);

const TOKEN = 'fixture-key-not-real';
// openPage stubs setInterval; a probe that waits for its timeout needs a timer that keeps node running.
const keepAlive = globalThis.setInterval.bind(globalThis), stopKeepAlive = globalThis.clearInterval.bind(globalThis);
const proofOf = (token, nonce) => createHmac('sha256', token).update('cc-remote network proof\0' + nonce).digest('hex');
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

function storage(initial = {}) {
  const data = { ...initial };
  Object.defineProperties(data, {
    getItem: { value: key => (Object.hasOwn(data, key) ? data[key] : null) },
    setItem: { value: (key, value) => { data[key] = String(value); } },
    removeItem: { value: key => { delete data[key]; } },
  });
  return data;
}

let serial = 0;
/** Loads the page with `host` saved, `memory` of earlier visits, and `network` saying which addresses answer
 * (origin → 'host' | 'other' | 'old' | 'down'). */
async function openPage({ host, others = [], memory = {}, network, phone }) {
  const local = storage({ 'cc-hosts:v1': JSON.stringify({ current: 'h', hosts: [{ id: 'h', token: TOKEN, ...host }, ...others] }), ...memory });
  const asked = [], reloads = [], calls = [];
  globalThis.__bridge = phone && {
    hosts: local.getItem('cc-hosts:v1'), saveHosts(value) { this.hosts = value; },
    select: (id, reload) => calls.push(['select', id, !!reload]), reload: id => calls.push(['reload', id]),
  };
  Object.assign(globalThis, {
    __reloads: [], localStorage: local, sessionStorage: storage(),
    document: { visibilityState: 'visible', documentElement: {}, addEventListener() {} },
    history: { state: null, replaceState() {} },
    location: { search: '', pathname: '/', href: 'http://localhost/', hash: '', protocol: 'http:', origin: 'http://localhost', reload: () => reloads.push(Date.now()) },
    addEventListener() {},
    setInterval: () => 0,
    fetch: async (input, init) => {
      const url = new URL(String(input));
      asked.push(url.origin + url.pathname + (init?.headers?.Authorization ? ' +token' : ''));
      const kind = network[url.origin] ?? 'down';
      if (typeof kind === 'function') return kind(url, init);
      if (kind === 'down') throw new TypeError('network down');
      if (url.pathname === '/api/hello') {
        if (kind === 'old') return json({ error: 'Invalid access token' }, 401);
        return json({ proof: proofOf(kind === 'other' ? 'someone-elses-token' : TOKEN, url.searchParams.get('nonce')), scope: 'network' });
      }
      return json(url.pathname === '/api/sessions' ? [] : {});
    },
  });
  globalThis.window = globalThis;
  const setTimeoutNow = globalThis.setTimeout;
  window.setTimeout = fn => setTimeoutNow(fn, 0); // waiting between probes would only slow the test
  const hosts = await import(`../src/lib/hosts.ts?page=${++serial}${phone ? `&phone=${phone}` : ''}`);
  return { hosts, local, asked, reloads, calls, messages: globalThis.__reloads };
}

const memoryOf = local => JSON.parse(local.getItem('cc-route@h') || 'null');
const home = { id: 'home', label: 'Home', url: 'https://home.example.com' };
const vpn = { id: 'vpn', label: 'VPN', url: 'http://10.8.0.2:8787' };
const host = { url: 'https://tunnel.example.com', addrs: [home, vpn, { id: 'main', main: true, url: '' }] };

test('the page opens on the address used last, else the main one', async () => {
  assert.equal((await openPage({ host, network: {} })).hosts.activeAddr.id, 'main');
  const page = await openPage({ host, memory: { 'cc-route@h': JSON.stringify({ current: 'home', moves: [] }) }, network: {} });
  assert.equal(page.hosts.activeAddr.id, 'home');
  assert.equal(page.hosts.apiBase, home.url);
  // A host saved with only a home-network address, on the home network last time.
  const old = await openPage({ host: { url: host.url, lan: home.url }, memory: { 'cc-lan@h': '1' }, network: {} });
  assert.equal(old.hosts.apiBase, home.url);
});

test('when the current address is down and another answers, the page moves there and remembers it', async () => {
  const page = await openPage({
    host, memory: { 'cc-route@h': JSON.stringify({ current: 'home', moves: [] }) },
    network: { 'https://tunnel.example.com': 'host' },
  });
  assert.equal(await page.hosts.relocateHost(), true);
  assert.equal(memoryOf(page.local).current, 'main');
  assert.equal(page.reloads.length, 1);
  assert.match(page.messages[0], /Home is not reachable/);
  assert.equal(memoryOf(page.local).moves.length, 1);
});

test('an address that answers but with another token is never moved to, nor sent the token', async () => {
  const page = await openPage({
    host, memory: { 'cc-route@h': JSON.stringify({ current: 'home', moves: [] }) },
    network: { 'http://10.8.0.2:8787': 'other' },
  });
  assert.equal(await page.hosts.relocateHost(), false);
  assert.equal(page.reloads.length, 0);
  assert.ok(!page.asked.some(call => call.endsWith('+token')), page.asked.join('\n'));
  assert.equal(page.hosts.useRoute.getState().addrs.find(a => a.id === 'vpn').status, 'mismatch');
});

test('a host before the proof is not used over plain http, and the page says why', async () => {
  const page = await openPage({ host: { url: 'http://10.8.0.2:8787' }, network: { 'http://10.8.0.2:8787': 'old' } });
  assert.equal(await page.hosts.tokenAllowed('http://10.8.0.2:8787', TOKEN), false);
  await assert.rejects(page.hosts.hostFetch('http://10.8.0.2:8787/api/info', { headers: { Authorization: `Bearer ${TOKEN}` } }), /too old/);
  assert.ok(!page.asked.some(call => call.endsWith('+token')));
  assert.equal(await page.hosts.tokenAllowed('http://127.0.0.1:8787', TOKEN), true);
  assert.equal(await page.hosts.tokenAllowed('https://anywhere.example.com', TOKEN), true);
});

test('fixing an address moves the page there at once; forced, even when it does not answer', async () => {
  const page = await openPage({ host, network: { 'https://tunnel.example.com': 'host' } });
  page.hosts.pinAddress('vpn', true, 'forever');
  assert.equal(memoryOf(page.local).current, 'vpn');
  assert.equal(page.reloads.length, 1);
  assert.equal(JSON.parse(page.local.getItem('cc-pin@h')).force, true);
  // The next page opens there whatever the memory says, and never leaves it.
  const next = await openPage({ host, memory: { 'cc-pin@h': page.local.getItem('cc-pin@h'), 'cc-route@h': JSON.stringify({ current: 'main', moves: [] }) }, network: { 'https://tunnel.example.com': 'host' } });
  assert.equal(next.hosts.activeAddr.id, 'vpn');
  assert.equal(await next.hosts.relocateHost(), false);
  assert.equal(next.reloads.length, 0);
});

test('a preferred address that is down is not moved to, and removing the pin brings back the automatic choice', async () => {
  const page = await openPage({ host, network: { 'https://tunnel.example.com': 'host' } });
  await page.hosts.checkRoutes(true);
  page.hosts.pinAddress('vpn', false, 'hour'); // the vpn is down
  assert.equal(page.reloads.length, 0);
  assert.equal(page.hosts.useRoute.getState().pin.addr, 'vpn');
  page.hosts.clearPin();
  assert.equal(page.local.getItem('cc-pin@h'), null);
  assert.equal(page.hosts.useRoute.getState().pin, undefined);
});

test('a better address is taken only once it has answered steadily', async () => {
  const page = await openPage({ host, network: { 'https://tunnel.example.com': 'host', 'https://home.example.com': 'host' } });
  await page.hosts.checkRoutes(true);
  assert.equal(page.reloads.length, 1, 'the home address answered the confirming probes in a row');
  assert.equal(memoryOf(page.local).current, 'home');
  assert.match(page.messages[0], /Home is reachable again/);
});

test('an entry that could not be read does not hold back the next try', async () => {
  // A tunnel's port changed while the phone slept; on waking, the network is not up yet and the entry cannot be read.
  let entryUp = false;
  const page = await openPage({
    host: { url: 'https://home.example.com:1111', entry: 'https://addr.example.com/', via: 'text' },
    network: {
      'https://addr.example.com': () => {
        if (!entryUp) throw new TypeError('network down');
        return new Response('https://home.example.com:2222\n');
      },
      'https://home.example.com:2222': 'host',
    },
  });
  assert.equal(await page.hosts.relocateHost(), false);
  assert.equal(page.reloads.length, 0);
  // Seconds later the network is back: the entry is asked again at once, not a minute later.
  entryUp = true;
  assert.equal(await page.hosts.relocateHost(), true);
  assert.equal(page.reloads.length, 1);
  assert.equal(JSON.parse(page.local.getItem('cc-hosts:v1')).hosts[0].url, 'https://home.example.com:2222');
});

test('an entry that answered is asked at most once a minute, so a stale answer cannot loop', async () => {
  let asked = 0;
  const page = await openPage({
    host: { url: 'https://home.example.com:1111', entry: 'https://addr.example.com/', via: 'text' },
    network: { 'https://addr.example.com': () => { asked++; return new Response('https://home.example.com:1111'); } },
  });
  assert.equal(await page.hosts.relocateHost(), false);
  assert.equal(await page.hosts.relocateHost(), false);
  assert.equal(asked, 1);
});

/** An address that takes no connection: the request waits until it is given up. */
const hangs = (_url, init) => new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal.reason)));
const tunnel = { url: 'https://home.example.com:1111', entry: 'https://addr.example.com/', via: 'text' };

test('a new port the host proves itself at is taken without waiting for the old address to time out', async () => {
  const page = await openPage({
    host: tunnel,
    network: {
      'https://home.example.com:1111': hangs,
      'https://addr.example.com': () => new Response('https://home.example.com:2222'),
      'https://home.example.com:2222': 'host',
    },
  });
  const started = Date.now();
  assert.equal(await page.hosts.relocateHost(), true);
  assert.ok(Date.now() - started < 2000, `followed the entry after ${Date.now() - started} ms`);
  assert.equal(page.reloads.length, 1);
  assert.equal(JSON.parse(page.local.getItem('cc-hosts:v1')).hosts[0].url, 'https://home.example.com:2222');
});

test('a new port that does not answer is not taken while the old address still answers', async () => {
  const page = await openPage({
    host: tunnel,
    network: {
      'https://home.example.com:1111': 'host',
      'https://addr.example.com': () => new Response('https://home.example.com:2222'),
    },
  });
  assert.equal(await page.hosts.relocateHost(), false);
  assert.equal(page.reloads.length, 0);
  assert.equal(JSON.parse(page.local.getItem('cc-hosts:v1')).hosts[0].url, 'https://home.example.com:1111');
});

test('a new port that does not answer yet is still followed once the old address is down', async () => {
  const page = await openPage({
    host: tunnel,
    network: { 'https://addr.example.com': () => new Response('https://home.example.com:2222') },
  });
  assert.equal(await page.hosts.relocateHost(), true);
  assert.equal(page.reloads.length, 1);
});

test('an entry leading to another name is refused, and the page says so', async () => {
  const page = await openPage({
    host: tunnel,
    network: { 'https://addr.example.com': () => new Response('https://elsewhere.example.com:2222'), 'https://elsewhere.example.com:2222': 'host' },
  });
  assert.match(String(await page.hosts.relocateHost()), /Only a new port is followed/);
  assert.equal(page.reloads.length, 0);
});

test('a host not open here follows its entry when none of its addresses answers, without reloading the page', async () => {
  const other = { id: 'o', token: TOKEN, url: 'https://far.example.com:1111', entry: 'https://far-addr.example.com/', via: 'text' };
  const page = await openPage({
    host: { url: 'https://here.example.com' }, others: [other],
    network: {
      'https://here.example.com': 'host',
      'https://far-addr.example.com': () => new Response('https://far.example.com:3333'),
      'https://far.example.com:3333': 'host',
    },
  });
  const ping = await page.hosts.pingHost(other);
  assert.equal(ping.online, true);
  assert.equal(JSON.parse(page.local.getItem('cc-hosts:v1')).hosts[1].url, 'https://far.example.com:3333');
  assert.equal(page.reloads.length, 0);
  // The open host is left to its own page.
  assert.equal(await page.hosts.followHostEntries(JSON.parse(page.local.getItem('cc-hosts:v1')).hosts[0]), false);
});

test('the connection log tells which address was tried and what the entry gave', async () => {
  const { useConnectionLog } = await import('../src/lib/connectionLog.ts');
  const page = await openPage({
    host: tunnel,
    network: { 'https://addr.example.com': () => new Response('https://home.example.com:2222'), 'https://home.example.com:2222': 'host' },
  });
  const before = useConnectionLog.getState().entries.length;
  assert.equal(await page.hosts.relocateHost(), true);
  const lines = useConnectionLog.getState().entries.slice(before).map(e => e.text).join('\n');
  assert.match(lines, /1\/1.*https:\/\/home\.example\.com:1111/, lines);  // the current address, by its place
  assert.match(lines, /https:\/\/addr\.example\.com\/.*https:\/\/home\.example\.com:2222/, lines); // the entry's answer
  // Every step of this page ended (an earlier test's page may still wait on an address that hangs).
  assert.ok(!useConnectionLog.getState().steps.some(x => /addr\.example\.com|:2222/.test(x.text)), 'every step ended');
  assert.ok(JSON.parse(page.local.getItem('ccn-connlog@h')).length > 0, 'saved for the next page');
});

test('opened on a tunnel the home network cannot reach, the page moves home at the tunnel\'s first miss', async () => {
  const page = await openPage({
    host: { url: 'https://tunnel.example.com:53236', addrs: [{ id: 'home', url: 'https://home.example.com' }, { id: 'main', main: true, url: '' }] },
    memory: { 'cc-route@h': JSON.stringify({ current: 'main', moves: [] }) },
    network: { 'https://tunnel.example.com:53236': hangs, 'https://home.example.com': 'host' },
  });
  assert.equal(page.hosts.activeAddr.id, 'main');
  const started = Date.now();
  const alive = keepAlive(() => {}, 100);
  await page.hosts.checkRoutes(true).finally(() => stopKeepAlive(alive));
  assert.equal(page.reloads.length, 1);
  assert.equal(memoryOf(page.local).current, 'home');
  // One probe timeout, not two of them plus the confirmations a working address would need.
  assert.ok(page.reloads[0] - started < 4000, `moved after ${page.reloads[0] - started} ms`);
});

test("a phone's host page that changes its address reloads itself and never asks to be brought to the front", async () => {
  const page = await openPage({ host, phone: 'host', network: { [home.url]: 'host' } });
  await page.hosts.checkRoutes(true);
  assert.equal(memoryOf(page.local).current, 'home');
  assert.deepEqual(page.calls, [['reload', 'h']]);
});

test("switching on a phone still brings the other host to the front", async () => {
  const other = { id: 'o', url: 'https://other.example.com', token: TOKEN };
  const page = await openPage({ host: { url: host.url }, others: [other], phone: 'host', network: {} });
  page.hosts.switchHost('o');
  page.hosts.reopen('o');
  assert.deepEqual(page.calls, [['select', 'o', false], ['select', 'o', true]]);
});

test("a phone's shell works with no host: it checks no address and moves nothing", async () => {
  const page = await openPage({ host, phone: 'shell', network: { [home.url]: 'host' } });
  assert.equal(page.hosts.currentHost, undefined);
  await page.hosts.checkRoutes(true);
  page.hosts.updateHost('h', { alias: 'Renamed' }); // the shell's host list says what changed
  assert.deepEqual([page.asked, page.calls], [[], []]);
  assert.equal(page.hosts.loadHosts().hosts[0].alias, 'Renamed');
});
