// The address switching of a standalone page, run for real: hosts.ts is loaded as the page loads it, against a
// fake browser and a fake network, once per scenario (a page's address is fixed for its lifetime).
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { register } from 'node:module';
import { test } from 'node:test';

register('./support/aliasLoader.mjs', import.meta.url);

const TOKEN = 'fixture-key-not-real';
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
async function openPage({ host, memory = {}, network }) {
  const local = storage({ 'cc-hosts:v1': JSON.stringify({ current: 'h', hosts: [{ id: 'h', token: TOKEN, ...host }] }), ...memory });
  const asked = [], reloads = [];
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
      if (kind === 'down') throw new TypeError('network down');
      if (url.pathname === '/api/hello') {
        if (kind === 'old') return json({ error: 'Invalid access token' }, 401);
        return json({ proof: proofOf(kind === 'other' ? 'someone-elses-token' : TOKEN, url.searchParams.get('nonce')), scope: 'network' });
      }
      return json({});
    },
  });
  globalThis.window = globalThis;
  const setTimeoutNow = globalThis.setTimeout;
  window.setTimeout = fn => setTimeoutNow(fn, 0); // waiting between probes would only slow the test
  const hosts = await import(`../src/lib/hosts.ts?page=${++serial}`);
  return { hosts, local, asked, reloads, messages: globalThis.__reloads };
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
