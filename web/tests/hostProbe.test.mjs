import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { hmacSha256Hex, hmacSha256HexPortable } from '../src/lib/hmac.ts';
import { createVerifier, guardedFetch, needsProof, probeAddress } from '../src/lib/hostProbe.ts';

const TOKEN = 'fixture-key-not-real';
const proofOf = (token, nonce) => createHmac('sha256', token).update('cc-remote network proof\0' + nonce).digest('hex');
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

// A host as the server answers GET /api/hello?nonce&scope=network, and /api/info with the token.
function host({ token = TOKEN, scope = true, legacy = 'old', info = true } = {}) {
  const calls = [];
  const fetcher = async (input, init) => {
    const url = new URL(String(input));
    calls.push(url.pathname + (init?.headers?.Authorization ? ' +token' : ''));
    if (url.pathname === '/api/hello') {
      if (legacy === 'unauthorized') return json({ error: 'Invalid access token' }, 401);
      if (legacy === 'page') return new Response('<html>', { status: 200 });
      const nonce = url.searchParams.get('nonce');
      return scope && url.searchParams.get('scope') === 'network' ? json({ proof: proofOf(token, nonce), scope: 'network' }) : json({ proof: 'bound-to-an-address' });
    }
    if (url.pathname === '/api/info') return init?.headers?.Authorization === `Bearer ${TOKEN}` && info ? json({}) : json({}, 401);
    return json({}, 404);
  };
  return { fetcher, calls };
}

test('the portable HMAC equals the platform one, for short, long and non-ASCII input', async () => {
  for (const [key, message] of [['k', 'm'], [TOKEN, 'cc-remote network proof\0abc'], ['x'.repeat(100), 'y'.repeat(200)], ['密钥', '消息 ✓'], ['', '']]) {
    const expected = createHmac('sha256', key).update(message).digest('hex');
    assert.equal(hmacSha256HexPortable(key, message), expected);
    assert.equal(await hmacSha256Hex(key, message), expected);
  }
});

test('a host that holds the token is ok, and the token is never sent to prove it', async () => {
  const { fetcher, calls } = host();
  const result = await probeAddress('http://10.8.0.2:8787', TOKEN, { fetcher });
  assert.equal(result.status, 'ok');
  assert.deepEqual(calls, ['/api/hello']);
});

test('something at the address that holds another token is a mismatch and gets no token', async () => {
  const { fetcher, calls } = host({ token: 'someone-elses-token' });
  assert.equal((await probeAddress('http://192.168.1.5:8787', TOKEN, { fetcher })).status, 'mismatch');
  assert.ok(!calls.some(call => call.includes('+token')));
});

test('no answer, a failing proxy and a page that is not a host are all down', async () => {
  assert.equal((await probeAddress('http://10.8.0.2', TOKEN, { fetcher: async () => { throw new TypeError('network'); } })).status, 'down');
  assert.equal((await probeAddress('http://10.8.0.2', TOKEN, { fetcher: async () => json({}, 502) })).status, 'down');
  assert.equal((await probeAddress('http://10.8.0.2', TOKEN, { fetcher: host({ legacy: 'page' }).fetcher })).status, 'down');
});

test('a host before the proof cannot be used over plain http, and nothing is sent to it', async () => {
  for (const legacy of ['unauthorized', 'old']) {
    const { fetcher, calls } = host({ scope: false, legacy });
    assert.equal((await probeAddress('http://10.8.0.2:8787', TOKEN, { fetcher })).status, 'old');
    assert.ok(!calls.some(call => call.includes('+token')), 'the token stayed home');
  }
});

test('a host before the proof still works where https or this machine vouches for it', async () => {
  for (const url of ['https://home.example.com', 'http://127.0.0.1:8787', 'http://localhost:8787']) {
    const { fetcher, calls } = host({ scope: false, legacy: 'unauthorized' });
    assert.equal((await probeAddress(url, TOKEN, { fetcher })).status, 'ok', url);
    assert.ok(calls.includes('/api/info +token'));
  }
  assert.equal((await probeAddress('https://home.example.com', 'wrong', { fetcher: host({ scope: false, legacy: 'unauthorized' }).fetcher })).status, 'down');
});

test('without a token an address is ok when it answers as a host (nothing can be proved yet)', async () => {
  assert.equal((await probeAddress('http://10.8.0.2:8787', '', { fetcher: host().fetcher })).status, 'ok');
});

test('needsProof is plain http away from this machine only', () => {
  assert.deepEqual(['http://10.0.0.2', 'http://nas.lan:8787', 'https://a.example.com', 'http://localhost', 'http://127.0.0.1:1', 'http://[::1]:1', 'nonsense'].map(needsProof),
    [true, true, false, false, false, false, false]);
});

test('the verifier asks once for a while and asks again after a miss', async () => {
  let now = 0, asked = 0, status = 'ok';
  const verifier = createVerifier(async () => { asked++; return { status }; }, 1000, () => now);
  await verifier.verify('http://a', 't'); await verifier.verify('http://a', 't');
  assert.equal(asked, 1);
  now = 1000; await verifier.verify('http://a', 't');
  assert.equal(asked, 2);
  await verifier.verify('http://a', 'other-token');
  assert.equal(asked, 3);
  status = 'down';
  verifier.clear();
  await verifier.verify('http://b', 't'); await new Promise(r => setImmediate(r)); await verifier.verify('http://b', 't');
  assert.equal(asked, 5);
});

test('with no token nothing counts as proven', async () => {
  let asked = 0;
  const verifier = createVerifier(async () => { asked++; return { status: 'ok' }; });
  assert.equal((await verifier.verify('http://a', '')).status, 'down');
  assert.equal(asked, 0);
});

test('the guarded fetch holds back a request to an unproven plain-http host and lets the rest through', async () => {
  const sent = [];
  const send = async input => { sent.push(String(input)); return json({}); };
  const options = { fetcher: send };
  const proven = guardedFetch('http://10.8.0.2:8787/ccr/', async () => ({ status: 'ok' }), s => new Error(`blocked: ${s}`), options);
  await proven('http://10.8.0.2:8787/ccr/api/sessions', { headers: { Authorization: 'Bearer x' } });
  const refused = guardedFetch('http://192.168.5.5:8787', async () => ({ status: 'mismatch' }), s => new Error(`blocked: ${s}`), options);
  await assert.rejects(refused('http://192.168.5.5:8787/api/sessions'), /blocked: mismatch/);
  await assert.rejects(refused('http://192.168.5.5:8787'), /blocked: mismatch/);
  // Other addresses are none of its business, and an address that needs no proof is not asked for one.
  await refused('https://elsewhere.example.com/api/sessions');
  await refused('http://192.168.5.50:8787/api/sessions');
  await guardedFetch('https://home.example.com', async () => ({ status: 'down' }), s => new Error(s), options)('https://home.example.com/api/info');
  await guardedFetch('http://127.0.0.1:8787', async () => ({ status: 'down' }), s => new Error(s), options)('http://127.0.0.1:8787/api/info');
  assert.deepEqual(sent, ['http://10.8.0.2:8787/ccr/api/sessions', 'https://elsewhere.example.com/api/sessions', 'http://192.168.5.50:8787/api/sessions', 'https://home.example.com/api/info', 'http://127.0.0.1:8787/api/info']);
});

test('the proof is checked with the token the request carries, and lost when the address stops answering', async () => {
  const proofs = [], forgotten = [];
  const verify = async (base, token) => { proofs.push([base, token]); return { status: 'ok' }; };
  const failing = guardedFetch('http://10.8.0.2:8787', verify, s => new Error(s), {
    fetcher: async () => { throw new TypeError('network down'); }, fallbackToken: () => 'saved-token', forget: base => forgotten.push(base),
  });
  await assert.rejects(failing('http://10.8.0.2:8787/api/sessions', { headers: { Authorization: 'Bearer the-request-token' } }), /network down/);
  await assert.rejects(failing('http://10.8.0.2:8787/api/download/ticket'), /network down/);
  await assert.rejects(failing(new Request('http://10.8.0.2:8787/api/info', { headers: { authorization: 'bearer from-a-request' } })), /network down/);
  assert.deepEqual(proofs, [['http://10.8.0.2:8787', 'the-request-token'], ['http://10.8.0.2:8787', 'saved-token'], ['http://10.8.0.2:8787', 'from-a-request']]);
  assert.deepEqual(forgotten, Array(3).fill('http://10.8.0.2:8787'));
});
