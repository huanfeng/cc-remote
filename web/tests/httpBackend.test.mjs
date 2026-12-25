import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HttpBackend } from '../src/backend/http/httpBackend.ts';
import { HttpClient } from '../src/backend/http/client.ts';
import { BackendError } from '../src/backend/errors.ts';
import { codexTerminalSupport, newSessionBody } from '../src/domain/providers.ts';

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(check, ms = 1000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await wait(5); }
  assert.fail('condition not reached in time');
}

/**
 * A fake host: routes(method, path, body, headers) returns { status, body, etag } or a plain
 * value (200 JSON). Every request is logged.
 */
function fakeHost(routes) {
  const log = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url, 'http://host.test');
    const path = u.pathname + u.search;
    const method = (init.method || 'GET').toUpperCase();
    const headers = init.headers || {};
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    log.push({ method, path, body, headers, url });
    let r = await routes(method, path, body, headers);
    if (r === undefined) r = { status: 404, body: { error: `no route ${method} ${path}` } };
    if (!r || typeof r !== 'object' || typeof r.status !== 'number') r = { status: 200, body: r };
    if (r.status === 304) return new Response(null, { status: 304 });
    const h = { 'Content-Type': 'application/json' };
    if (r.etag) h.ETag = r.etag;
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status, headers: h });
  };
  return { fetch, log };
}

const FEATURES = ['sendId', 'mentions', 'codex', 'codexSteer', 'queueControls'];
const info = (features = FEATURES) => ({ version: '1', cwd: '/', claudeAvailable: true, features });

test('supplier switch warnings use the host preference and degrade on older hosts', async () => {
  let enabled = true;
  const host = fakeHost((method, path, body) => {
    if (path !== '/api/profiles/switch-warning') return;
    if (method === 'GET') return { enabled };
    enabled = body.enabled;
    return { status: 204 };
  });
  const options = { baseUrl: 'http://host.test', token: 'test' };
  const one = new HttpBackend({ ...options, fetch: host.fetch });
  const two = new HttpBackend({ ...options, fetch: host.fetch });
  assert.equal(await one.supplierSwitchWarning(), true);
  await one.setSupplierSwitchWarning(false);
  assert.equal(await two.supplierSwitchWarning(), false);
  await two.setSupplierSwitchWarning(true);
  assert.equal(await one.supplierSwitchWarning(), true);
  const old = new HttpBackend({ ...options, fetch: fakeHost(() => undefined).fetch });
  assert.equal(await old.supplierSwitchWarning(), undefined);
});

test('OAuth editing keeps the original id and omits an unchanged token on existing hosts', async () => {
  const host = fakeHost((method, path) => {
    if (method === 'PATCH' && path === '/api/profiles/oauth/stable-id') return { id: 'oauth:stable-id', name: 'Renamed' };
  });
  const backend = make(host);
  await backend.editOAuthProfile('oauth:stable-id', { name: 'Renamed' });
  assert.deepEqual(host.log.map(({ method, path, body }) => ({ method, path, body })), [
    { method: 'PATCH', path: '/api/profiles/oauth/stable-id', body: { name: 'Renamed' } },
  ]);
  backend.dispose();
});

test('OAuth saves preserve detailed validation messages from the host', async () => {
  const detail = 'OAuth token must not contain spaces or control characters.';
  const host = fakeHost(() => ({ status: 400, body: { error: detail } }));
  const backend = make(host);
  await assert.rejects(backend.addOAuthProfile('Work', 'sk-ant-oat invalid'), error => error instanceof BackendError && error.status === 400 && error.message === detail);
  await assert.rejects(backend.editOAuthProfile('oauth:stable-id', { name: 'Work', token: 'sk-ant-oat invalid' }), error => error instanceof BackendError && error.message === detail);
  backend.dispose();
});
const session = (id, extra = {}) => ({ id, title: id, cwd: '/w', updatedAt: '2026-11-07T00:00:00Z', status: 'idle', ...extra });
const ev = (seq, kind = 'assistant') => ({ seq, kind, text: `e${seq}`, createdAt: '2026-11-07T00:00:00Z' });
const fast = { sessions: 15, transcript: 15, usage: 15 };
const make = (host, extra = {}) => new HttpBackend({ baseUrl: '', token: 'tok', lang: 'en', fetch: host.fetch, intervals: fast, ...extra });

test('project text saves send UTF-8 text including an empty file and its revision', async () => {
  const log = [];
  const backend = make({ fetch: async (input, init) => {
    const url = new URL(input, 'https://host.test');
    log.push({ url, method: init.method, text: init.body, type: init.headers['Content-Type'] });
    return init.method === 'PUT' ? new Response(null, { status: 204 }) : Response.json({ text: '\uFEFFnew\r\n', revision: 'abc' });
  } });
  const path = 'docs/file & notes.txt';
  assert.deepEqual(await backend.readProjectText('s1', path), { text: '\uFEFFnew\r\n', revision: 'abc' });
  await backend.saveProjectText('s1', path, 'abc', '');
  assert.equal(log[0].url.pathname, '/api/sessions/s1/project-files/text');
  assert.equal(log[0].url.searchParams.get('path'), path);
  assert.equal(log[1].url.searchParams.get('path'), path);
  assert.equal(log[1].url.searchParams.get('revision'), 'abc');
  assert.equal(log[1].text, '');
  assert.equal(log[1].type, 'text/plain; charset=utf-8');
  backend.dispose();
});

test('host file listings and previews use separate authenticated routes and preserve absolute paths', async () => {
  const entries = [{ name: 'file & notes.txt', path: 'D:/other folder/file & notes.txt', kind: 'file' }];
  const listing = { path: 'D:/other folder', parent: 'D:/', entries };
  const controller = new AbortController();
  const log = [];
  const backend = make({ fetch: async (input, init) => {
    const url = new URL(input, 'https://host.test');
    log.push({ url, init });
    if (url.pathname.endsWith('/host-files')) return Response.json(listing);
    if (url.pathname.endsWith('/host-files/content')) {
      const path = url.searchParams.get('path');
      const headers = { 'Content-Type': 'application/octet-stream', 'X-CC-Path': encodeURIComponent(path) };
      if (path.endsWith('large.zip')) return new Response(null, { status: 413, headers: { ...headers, 'X-CC-File-Size': '22000000' } });
      if (path.endsWith('binary')) return new Response(new Uint8Array([0xFF, 0xFE, 0x41]), { headers });
      return new Response('hello', { headers });
    }
    return new Response('project', { headers: { 'Content-Type': 'text/plain' } });
  } });
  try {
    assert.deepEqual(await backend.hostFiles('s1', 'D:/other folder', controller.signal), listing);
    // The request carries a signal derived from the caller's (it also times out); abort propagation is covered in httpTimeout.test.mjs.
    assert.ok(log[0].init.signal instanceof AbortSignal);
    assert.equal((await backend.readFile('s1', entries[0].path, ['/unused'], 'host')).text, 'hello');
    const binary = await backend.readFile('s1', 'D:/binary', undefined, 'host');
    try {
      assert.ok(binary.url);
      assert.deepEqual(new Uint8Array(await (await fetch(binary.url)).arrayBuffer()), new Uint8Array([0xFF, 0xFE, 0x41]));
    } finally {
      if (binary.url) URL.revokeObjectURL(binary.url);
    }
    assert.deepEqual(await backend.readFile('s1', 'D:/large.zip', undefined, 'host'), { path: 'D:/large.zip', mime: '', size: 22_000_000, tooLarge: true });
    assert.equal((await backend.readFile('s1', 'README.md', undefined, 'project')).text, 'project');
    assert.deepEqual(log.map(({ url, init }) => [
      init.method, url.pathname, Object.fromEntries(url.searchParams), init.headers.Authorization,
    ]), [
      ['GET', '/api/sessions/s1/host-files', { path: 'D:/other folder' }, 'Bearer tok'],
      ['GET', '/api/sessions/s1/host-files/content', { path: entries[0].path }, 'Bearer tok'],
      ['GET', '/api/sessions/s1/host-files/content', { path: 'D:/binary' }, 'Bearer tok'],
      ['GET', '/api/sessions/s1/host-files/content', { path: 'D:/large.zip' }, 'Bearer tok'],
      ['GET', '/api/sessions/s1/file', { path: 'README.md', scope: 'project', downloadOnly: '1' }, 'Bearer tok'],
    ]);
  } finally {
    backend.dispose();
  }
});

test('renaming a session sends its title and refreshes the watched list', async () => {
  let title = 'Original';
  const host = fakeHost((method, path, body) => {
    if (method === 'GET' && path === '/api/sessions') return [session('s1', { title })];
    if (method === 'PATCH' && path === '/api/sessions/s1') {
      title = body.title;
      return session('s1', { title });
    }
  });
  const backend = make(host, { intervals: { ...fast, sessions: 60_000 } });
  let latest;
  const stop = backend.watchSessions(list => { latest = list[0]; });
  try {
    await until(() => latest?.title === 'Original');
    assert.equal((await backend.patchSession('s1', { title: 'New name' })).title, 'New name');
    assert.deepEqual(host.log.find(r => r.method === 'PATCH')?.body, { title: 'New name' });
    await until(() => latest?.title === 'New name');
  } finally {
    stop();
    backend.dispose();
  }
});

test('pinning and unpinning a session send explicit booleans and refresh the watched list', async () => {
  let pinned = false;
  const host = fakeHost((method, path, body) => {
    if (method === 'GET' && path === '/api/sessions') return [session('s1', { pinned })];
    if (method === 'PATCH' && path === '/api/sessions/s1') {
      pinned = body.pinned;
      return session('s1', { pinned });
    }
  });
  const backend = make(host, { intervals: { ...fast, sessions: 60_000 } });
  let latest;
  const stop = backend.watchSessions(list => { latest = list[0]; });
  try {
    await until(() => latest?.pinned === false);
    assert.equal((await backend.patchSession('s1', { pinned: true })).pinned, true);
    await until(() => latest?.pinned === true);
    assert.equal((await backend.patchSession('s1', { pinned: false })).pinned, false);
    await until(() => latest?.pinned === false);
    assert.deepEqual(host.log.filter(r => r.method === 'PATCH').map(r => r.body), [{ pinned: true }, { pinned: false }]);
  } finally {
    stop();
    backend.dispose();
  }
});

test('bulk archive adds a terminal guard without changing the archive body', async () => {
  const host = fakeHost((method, path, body) => {
    if (method === 'PATCH') return session('s1', { archived: body.archived });
  });
  const backend = make(host);
  try {
    await backend.patchSession('s1', { archived: true, skipRunningTerminal: true });
    await backend.patchSession('s1', { archived: false });
    const requests = host.log.filter(r => r.method === 'PATCH');
    assert.deepEqual(requests.map(({ path, body }) => ({ path, body })), [
      { path: '/api/sessions/s1?skipRunningTerminal=1', body: { archived: true } },
      { path: '/api/sessions/s1', body: { archived: false } },
    ]);
  } finally {
    backend.dispose();
  }
});

test('completion read receipts retry after an unchanged session poll and refresh the list', async () => {
  const at = '2026-11-26T00:00:00Z';
  let viewed = '';
  let attempts = 0;
  const host = fakeHost((method, path, body, headers) => {
    if (method === 'PUT' && path === '/api/sessions/s1/completion-read') {
      assert.deepEqual(body, { completedAt: at });
      if (++attempts === 1) return { status: 503, body: { error: 'Try again' } };
      viewed = at;
      return { status: 204 };
    }
    if (path === '/api/sessions') {
      const etag = viewed ? '"read"' : '"unread"';
      return headers['If-None-Match'] === etag
        ? { status: 304 }
        : { status: 200, etag, body: [session('s1', { status: 'completed', completedAt: at, completionReadAt: viewed })] };
    }
  });
  const b = make(host);
  const seen = [];
  const stop = b.watchSessions(sessions => seen.push(sessions[0].completionReadAt));
  try {
    await until(() => seen.length > 0);
    b.markCompletionRead('s1', at);
    b.markCompletionRead('s1', at);
    await until(() => seen.at(-1) === at);
    assert.deepEqual(seen, ['', at]);
    assert.equal(attempts, 2);
    const [first, revalidate, retry] = host.log.slice(1);
    assert.equal(first.method, 'PUT');
    assert.equal(revalidate.headers['If-None-Match'], '"unread"');
    assert.equal(retry.method, 'PUT');
  } finally {
    stop();
    b.dispose();
  }
});

test('unsupported completion receipts fall back without interrupting session polls', async () => {
  const at = '2026-11-26T00:00:00Z';
  const host = fakeHost(method => method === 'PUT' ? { status: 405 } : [session('s1', { completedAt: at, completionReadAt: '' })]);
  const b = make(host);
  const polls = () => host.log.filter(entry => entry.path === '/api/sessions').length;
  const stop = b.watchSessions(() => {});
  try {
    b.markCompletionRead('s1', at);
    await until(() => polls() > 1);
    b.markCompletionRead('s1', at);
    await until(() => polls() > 2);
    assert.equal(host.log.filter(entry => entry.method === 'PUT').length, 1);
  } finally {
    stop();
    b.dispose();
  }
});

test('Codex terminal support distinguishes released hosts and explicit capabilities', () => {
  assert.equal(codexTerminalSupport({ version: 'v0.40.0', features: ['codex'] }), undefined);
  assert.equal(codexTerminalSupport({ version: 'v0.41.0' }), 'native');
  assert.equal(codexTerminalSupport({ version: '0.42.0' }), 'native');
  assert.equal(codexTerminalSupport({ version: 'v0.43.1' }), 'suppliers');
  assert.equal(codexTerminalSupport({ version: 'v0.45.0' }), 'suppliers');
  assert.equal(codexTerminalSupport({ version: 'v0.46.0-rc.1' }), undefined);
  assert.equal(codexTerminalSupport({ version: 'dev', features: ['codex-terminal'] }), 'suppliers');
});

test('createSession sends Codex terminal mode with its supplier and omits managed settings', async () => {
  const host = fakeHost(() => session('new'));
  const backend = make(host);
  const overrides = { model: ' gpt-5 ', permissionMode: 'danger-full-access', effort: 'high' };
  try {
    await backend.createSession(newSessionBody('codex', ' Example ', ' /w ', overrides, 'terminal', true, 'local:work'));
    await backend.createSession(newSessionBody('codex', ' Example ', ' /w ', overrides, 'managed', false, 'local:work'));
    await backend.createSession(newSessionBody('claude', ' Example ', ' /w ', overrides, 'terminal', true));
    assert.deepEqual(host.log.map(entry => entry.body), [
      { provider: 'codex', mode: 'terminal', title: 'Example', cwd: '/w', profileId: 'local:work' },
      { provider: 'codex', mode: 'managed', title: 'Example', cwd: '/w', profileId: 'local:work', model: 'gpt-5', permissionMode: 'danger-full-access', effort: 'high', confirmDangerous: true },
      { mode: 'terminal', trustFolder: true, title: 'Example', cwd: '/w', model: 'gpt-5', permissionMode: 'danger-full-access', effort: 'high', confirmDangerous: false },
    ]);
  } finally {
    backend.dispose();
  }
});

test('statusline: older hosts return unsupported without blocking settings or sessions', async () => {
  for (const reply of [
    { status: 404, body: { error: 'not found' } },
    { status: 405, body: { error: 'method not allowed' } },
    { status: 200, body: { legacy: true } },
  ]) {
    const host = fakeHost((m, p) => p === '/api/statusline' ? reply : p === '/api/claude/settings' ? { model: 'opus', revision: 'old' } : []);
    const b = make(host);
    assert.equal(await b.statusline(), null);
    assert.equal((await b.claudeSettings()).model, 'opus');
    assert.deepEqual(await b.preferences('claude'), []);
    b.dispose();
  }
  const b = new HttpBackend({ baseUrl: '', token: 'tok', lang: 'en', fetch: async () => new Response('<html>old host</html>') });
  assert.equal(await b.statusline(), null);
  b.dispose();
});

test('statusline: saves style and uninstalls using the host revision', async () => {
  const state = { installed: true, style: 'color', revision: 'r2' };
  const host = fakeHost(() => state);
  const b = make(host);
  assert.deepEqual(await b.statusline(), state);
  assert.deepEqual(await b.saveStatusline({ style: 'color', revision: 'r1', extra: 'omit' }), state);
  await b.removeStatusline({ revision: 'r2' });
  assert.deepEqual(host.log.map(x => [x.method, x.path, x.body]), [
    ['GET', '/api/statusline', undefined],
    ['PUT', '/api/statusline', { style: 'color', revision: 'r1' }],
    ['DELETE', '/api/statusline', { revision: 'r2' }],
  ]);
  b.dispose();
});

test('client: headers, and a cursorless GET answered 304 returns the cached object itself', async () => {
  const data = { a: [1, 2] };
  const host = fakeHost((m, p, b, h) => (h['If-None-Match'] === '"v1"' ? { status: 304 } : { status: 200, body: data, etag: '"v1"' }));
  const c = new HttpClient({ baseUrl: 'https://h.example:8787/', token: 'tok', lang: 'zh', fetch: host.fetch });
  const first = await c.json('/api/sessions');
  const second = await c.json('/api/sessions');
  assert.equal(second, first);
  assert.equal(host.log[0].url, 'https://h.example:8787/api/sessions');
  assert.equal(host.log[0].headers.Authorization, 'Bearer tok');
  assert.equal(host.log[0].headers['X-CC-Lang'], 'zh');
  assert.equal(host.log[0].headers['If-None-Match'], undefined);
  assert.equal(host.log[1].headers['If-None-Match'], '"v1"');
  // Cursor queries are never revalidated.
  await c.json('/api/sessions/s1/events?after=3');
  await c.json('/api/sessions/s1/events?after=3');
  assert.equal(host.log[3].headers['If-None-Match'], undefined);
  // Managed transcripts keep their response in the page cache only.
  const path = '/api/sessions/s1?tail=200&compact=1';
  const snapshot = await c.json(path, { revalidate: false });
  assert.notEqual(await c.json(path, { revalidate: false }), snapshot);
  assert.equal(host.log[5].headers['If-None-Match'], undefined);
});

test('client: errors carry the host message, status, code and delivery', async () => {
  const host = fakeHost((m, p) => {
    if (p === '/a') return { status: 409, body: { error: 'still delivering', delivery: 'pending' } };
    if (p === '/b') return { status: 428, body: { error: 'trust it', code: 'trust-required' } };
    return { status: 500 };
  });
  const c = new HttpClient({ baseUrl: '', token: 't', lang: 'en', fetch: host.fetch });
  await assert.rejects(c.json('/a'), e => e instanceof BackendError && e.status === 409 && e.message === 'still delivering' && e.delivery === 'pending');
  await assert.rejects(c.json('/b'), e => e instanceof BackendError && e.status === 428 && e.code === 'trust-required');
  await assert.rejects(c.json('/c'), e => e instanceof BackendError && e.status === 500 && e.message === 'Request failed (500)');
  const down = new HttpClient({ baseUrl: '', token: 't', lang: 'en', fetch: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(down.json('/x'), e => e instanceof BackendError && e.status === 0 && /Could not reach the host/.test(e.message));
});

test('client: 401 calls onUnauthorized once and rejects every time', async () => {
  let calls = 0;
  const host = fakeHost(() => ({ status: 401, body: { error: 'Invalid access token' } }));
  const c = new HttpClient({ baseUrl: '', token: 't', lang: 'en', fetch: host.fetch, onUnauthorized: () => calls++ });
  await assert.rejects(c.json('/api/info'), e => e.status === 401);
  await assert.rejects(c.json('/api/sessions'), e => e.status === 401);
  assert.equal(calls, 1);
});

test('watchTranscript: tail with reset, after-cursor advances, requests filtered, 409 reloads with reset', async () => {
  let events = [ev(1, 'user'), ev(2)];
  let renumbered = false;
  const requests = [{ id: 'r1', kind: 'approval', toolName: 'Bash', input: {}, status: 'pending' }, { id: 'r0', kind: 'approval', toolName: 'Bash', input: {}, status: 'resolved' }];
  const host = fakeHost((m, p) => {
    if (p === '/api/sessions') return { status: 200, body: [session('s1')], etag: '"l"' };
    if (p.startsWith('/api/requests?sessionId=s1')) return { status: 200, body: requests };
    if (p.startsWith('/api/sessions/s1?')) return { status: 200, body: { session: session('s1'), events, hasMore: true } };
    if (p.startsWith('/api/sessions/s1/events?after=')) {
      const after = Number(new URLSearchParams(p.split('?')[1]).get('after'));
      if (renumbered && after > events.length) return { status: 409, body: { error: 'history changed' } };
      return events.filter(e => e.seq > after);
    }
  });
  const b = make(host);
  const updates = [];
  const stop = b.watchTranscript('s1', u => updates.push(u));
  await until(() => updates.length >= 1);
  assert.equal(updates[0].reset, true);
  assert.equal(updates[0].hasMore, true);
  assert.deepEqual(updates[0].events.map(e => e.seq), [1, 2]);
  assert.deepEqual(updates[0].requests.map(r => r.id), ['r1']);
  const tail = host.log.find(l => l.path.startsWith('/api/sessions/s1?'));
  assert.match(tail.path, /tail=200&compact=1&viewing=1/);

  events = [...events, ev(3), ev(4)];
  await until(() => updates.some(u => u.events.some(e => e.seq === 4)));
  const grown = updates.find(u => u.events.some(e => e.seq === 4));
  assert.ok(!grown.reset);
  assert.deepEqual(grown.events.map(e => e.seq), [3, 4]);
  await until(() => host.log.some(l => l.path.startsWith('/api/sessions/s1/events?after=4&compact=1')));

  // The transcript is rewritten shorter: the host answers 409 and the watch starts over.
  events = [ev(1, 'user')];
  renumbered = true;
  const before = updates.length;
  await until(() => updates.slice(before).some(u => u.reset));
  const reset = updates.slice(before).find(u => u.reset);
  assert.deepEqual(reset.events.map(e => e.seq), [1]);
  stop();
  b.dispose();
});

test('watchTranscript: native history uses /api/native/sessions with provider=codex and no requests', async () => {
  const host = fakeHost((m, p) => {
    if (p.startsWith('/api/native/sessions/n1?')) return { session: { id: 'n1', title: 'n', cwd: '/', updatedAt: 'x' }, events: [ev(1)], hasMore: false };
    if (p.startsWith('/api/native/sessions/n1/events?')) return [];
  });
  const b = make(host);
  const updates = [];
  const stop = b.watchTranscript('n1', u => updates.push(u), { native: 'codex' });
  await until(() => host.log.some(l => l.path.includes('/events?after=1')));
  stop();
  assert.equal(updates[0].session.provider, 'codex');
  assert.ok(host.log.every(l => !l.path.startsWith('/api/requests')));
  assert.ok(host.log.every(l => l.path.includes('provider=codex')));
  await b.loadOlder('n1', 5, { native: 'codex' }).catch(() => {});
  assert.match(host.log.at(-1).path, /^\/api\/native\/sessions\/n1\/events\?before=5&limit=200&compact=1&provider=codex$/);
});

test('watchTranscript refreshes fork anchors for messages first received during a turn', async () => {
  const original = ev(1, 'user');
  let current = { ...session('s1'), status: 'running', canFork: true };
  const host = fakeHost((method, path) => {
    if (path === '/api/sessions') return [current];
    if (path.startsWith('/api/requests?')) return [];
    if (path.startsWith('/api/sessions/s1?')) {
      const events = current.status === 'running' ? [original] : [{ ...original, branchable: true, branchAnchor: 'anchor' }];
      return { session: current, events, hasMore: true };
    }
    if (path.startsWith('/api/sessions/s1/events?')) return [];
  });
  const backend = make(host);
  const updates = [];
  const stop = backend.watchTranscript('s1', update => updates.push(update));
  try {
    await until(() => updates.some(u => u.reset && !u.events[0]?.branchable));
    current = { ...current, status: 'completed' };
    await until(() => updates.some(u => u.events[0]?.branchAnchor === 'anchor'));
    assert.equal(updates.filter(u => u.reset).length, 1);
    assert.equal(updates.find(u => u.events[0]?.branchAnchor === 'anchor').hasMore, true);
  } finally { stop(); backend.dispose(); }
});

test('watchTranscript refreshes the prompt even when a long turn fills the tail', async () => {
  const prompt = ev(1, 'user');
  const annotated = { ...prompt, branchable: true, editableInBranch: true, branchAnchor: 'older-anchor' };
  let current = { ...session('s1'), status: 'running', canFork: true };
  const host = fakeHost((method, path) => {
    if (path === '/api/sessions') return [current];
    if (path.startsWith('/api/requests?')) return [];
    if (path.startsWith('/api/sessions/s1?')) return {
      session: current, events: current.status === 'running' ? [prompt] : [ev(202)], hasMore: false,
    };
    if (path.startsWith('/api/sessions/s1/events?')) return [];
    if (path === '/api/sessions/s1/events/1') return annotated;
  });
  const backend = make(host);
  const updates = [];
  const stop = backend.watchTranscript('s1', update => updates.push(update));
  try {
    await until(() => updates.some(u => u.reset && u.events[0]?.seq === 1));
    current = { ...current, status: 'completed' };
    await until(() => updates.some(u => u.events[0]?.branchAnchor === 'older-anchor'));
    assert.equal(updates.filter(u => u.reset).length, 1);
  } finally { stop(); backend.dispose(); }
});

test('forkSession sends the verified boundary and attachments to the appropriate source route', async () => {
  const reply = { session: session('child'), attachmentIds: ['upload'] };
  const host = fakeHost(() => reply);
  const backend = make(host);
  const body = { requestId: 'request-1', anchorSeq: 2, anchorToken: 'anchor', before: true, attachmentIds: ['upload'] };
  assert.deepEqual(await backend.forkSession('thread-1', body, 'codex'), reply);
  assert.deepEqual(await backend.forkSession('source-1', { requestId: 'request-2' }), reply);
  assert.deepEqual(host.log.map(({ method, path, body: payload }) => ({ method, path, payload })), [
    { method: 'POST', path: '/api/native/sessions/thread-1/fork?provider=codex', payload: body },
    { method: 'POST', path: '/api/sessions/source-1/fork', payload: { requestId: 'request-2' } },
  ]);
  backend.dispose();
});

test('history edit preview and resend use the original session and preserve the pending request on retry', async () => {
  const anchor = { anchorSeq: 2, anchorToken: 'anchor' };
  const edit = { ...anchor, token: 'preview', text: 'Edited message', attachmentIds: ['upload'], requestId: 'retry-id' };
  const preview = { token: edit.token, messages: [{ kind: 'user', text: 'Old message' }], messageCount: 2, pending: edit };
  let resendCount = 0;
  const host = fakeHost((method, path) => {
    if (method === 'POST' && path === '/api/sessions/source-1/revert/preview') return preview;
    if (method === 'POST' && path === '/api/sessions/source-1/revert') {
      if (++resendCount === 1) return { status: 502, body: { error: 'Could not confirm the edit' } };
      return { status: 202, body: { status: 'running' } };
    }
  });
  const backend = make(host);
  const recovered = await backend.previewHistoryEdit('source-1', anchor);
  assert.deepEqual(recovered, preview);
  assert.equal(resendCount, 0);
  await assert.rejects(backend.resendHistoryEdit('source-1', recovered.pending), error => error instanceof BackendError && error.status === 502 && error.message === 'Could not confirm the edit');
  await backend.resendHistoryEdit('source-1', recovered.pending);
  assert.deepEqual(host.log.map(({ method, path, body }) => ({ method, path, body })), [
    { method: 'POST', path: '/api/sessions/source-1/revert/preview', body: anchor },
    { method: 'POST', path: '/api/sessions/source-1/revert', body: edit },
    { method: 'POST', path: '/api/sessions/source-1/revert', body: edit },
  ]);
  backend.dispose();
});

test('unsubscribe stops polling and ignores replies still in flight', async () => {
  let release;
  const host = fakeHost(async (m, p) => {
    if (p === '/api/sessions') return [session('s1')];
    if (p.startsWith('/api/requests')) return [];
    if (p.startsWith('/api/sessions/s1?')) { await new Promise(r => { release = r; }); return { session: session('s1'), events: [ev(1)] }; }
  });
  const b = make(host);
  const updates = [];
  const stop = b.watchTranscript('s1', u => updates.push(u));
  await until(() => !!release);
  stop();
  release();
  await wait(60);
  assert.equal(updates.length, 0);
  const count = host.log.length;
  await wait(80);
  assert.equal(host.log.length, count, 'no request after unsubscribe');
});

test('watchSessions: delivers changes only; one shared poll; stops with the last watcher', async () => {
  let version = 1;
  const host = fakeHost((m, p, b, h) => {
    if (p !== '/api/sessions') return;
    if (h['If-None-Match'] === `"v${version}"`) return { status: 304 };
    return { status: 200, body: [session(`s${version}`)], etag: `"v${version}"` };
  });
  const b = make(host);
  const a = [], c = [];
  const stopA = b.watchSessions(s => a.push(s));
  const stopC = b.watchSessions(s => c.push(s));
  await until(() => host.log.length >= 4);
  assert.equal(a.length, 1);
  assert.equal(c.length, 1);
  version = 2;
  await until(() => a.length === 2);
  assert.equal(a[1][0].id, 's2');
  stopA(); stopC();
  const count = host.log.length;
  await wait(60);
  assert.ok(host.log.length <= count + 1);
});

test('an unrelated session update keeps the open transcript and its fresher detail intact', async () => {
  let otherStatus = 'running';
  let selectedTitle = 'a';
  const host = fakeHost((_method, path) => {
    if (path === '/api/sessions') return [session('a', { status: 'running', title: selectedTitle }), session('b', { status: otherStatus })];
    if (path.startsWith('/api/sessions/a?')) return { session: session('a', { status: 'completed' }), events: [ev(1)] };
    if (path.startsWith('/api/sessions/a/events?') || path.startsWith('/api/requests?')) return [];
  });
  const backend = make(host);
  const lists = [], updates = [];
  const stopList = backend.watchSessions(list => lists.push(list));
  const stopTranscript = backend.watchTranscript('a', update => updates.push(update));
  try {
    await until(() => lists.length && updates.length);
    assert.equal(updates.at(-1).session.status, 'completed');
    const firstSelected = lists[0][0];
    otherStatus = 'completed';
    await until(() => lists.at(-1)[1].status === 'completed');
    await until(() => host.log.filter(entry => entry.path.startsWith('/api/sessions/a/events?')).length >= 3);
    assert.equal(lists.length, 2, 'equivalent list polls without an ETag add no changes');
    assert.equal(lists.at(-1)[0], firstSelected);
    assert.equal(updates.length, 1, 'session B does not publish a transcript update for A');
    selectedTitle = 'Renamed';
    await until(() => updates.at(-1).session.title === 'Renamed');
  } finally {
    stopTranscript();
    stopList();
    backend.dispose();
  }
});

test('session polling reports recovery even when the next ETag is unchanged', async () => {
  let offline = false;
  const host = fakeHost((_method, path, _body, headers) => {
    if (path !== '/api/sessions') return;
    if (offline) return { status: 503, body: { error: 'offline' } };
    if (headers['If-None-Match'] === '"list"') return { status: 304 };
    return { status: 200, etag: '"list"', body: [session('a')] };
  });
  const backend = make(host);
  const lists = [], errors = [];
  const stop = backend.watchSessions(list => lists.push(list), error => errors.push(error));
  try {
    await until(() => lists.length);
    offline = true;
    await until(() => errors.length);
    offline = false;
    await until(() => lists.length === 2);
    assert.equal(lists[1], lists[0], 'recovery keeps the same session data');
  } finally {
    stop();
    backend.dispose();
  }
});

test('send gates sendId and defer on host features; steerStatus turns 409 into a delivery', async () => {
  for (const [features, expected] of [
    [FEATURES, { text: 'hi', attachmentIds: ['a1'], defer: true, sendId: 'abcdefgh12' }],
    [['mentions'], { text: 'hi', attachmentIds: ['a1'] }],
  ]) {
    const host = fakeHost((m, p) => {
      if (p === '/api/info') return info(features);
      if (p === '/api/sessions/s1/messages') return { status: 202, body: { status: 'queued' } };
      if (p === '/api/sessions/s1/steer/abcdefgh12') return { status: 409, body: { error: 'unknown', delivery: 'pending' } };
      if (p.startsWith('/api/sessions/s1/mentions')) return { paths: ['a.ts'] };
    });
    const b = make(host);
    const r = await b.send('s1', { text: 'hi', attachmentIds: ['a1'], defer: true, sendId: 'abcdefgh12' });
    assert.equal(r.status, 'queued');
    assert.deepEqual(host.log.find(l => l.path === '/api/sessions/s1/messages').body, expected);
    b.dispose();
  }
  const host = fakeHost((m, p) => {
    if (p === '/api/info') return info(['sendId']);
    if (p === '/api/sessions/s1/steer/abcdefgh12') return { status: 409, body: { error: 'unknown', delivery: 'pending' } };
  });
  const b = make(host);
  assert.deepEqual(await b.mentions('s1', 'a'), [], 'no mentions feature: no request');
  assert.ok(host.log.every(l => !l.path.includes('/mentions')));
  const s = await b.steerStatus('s1', 'abcdefgh12');
  assert.equal(s.delivery, 'pending');
  await assert.rejects(b.steer('s1', 'more', 'abcdefgh12'), e => e.delivery === 'rejected');
});

test('request bodies carry only host fields', async () => {
  const host = fakeHost((m, p) => {
    if (p === '/api/sessions' && m === 'POST') return { status: 201, body: session('n') };
    if (p === '/api/sessions/s1' && m === 'PATCH') return session('s1');
    if (p.startsWith('/api/requests/')) return { status: 'resolved' };
    if (p.startsWith('/api/native/sessions/x/import')) return { status: 201, body: session('x') };
    if (p.startsWith('/api/profiles/oauth/')) return { status: 'ok' };
    if (p.startsWith('/api/preferences')) return { permissionMode: '', model: '', effort: '', revision: 'r2' };
    if (p === '/api/sessions') return [];
  });
  const b = make(host);
  await b.createSession({ provider: 'claude', title: 't', cwd: '/w', mode: 'terminal', trustFolder: true, permissionMode: 'default', model: '', effort: '', confirmDangerous: false });
  assert.deepEqual(host.log.at(-1).body, { title: 't', cwd: '/w', mode: 'terminal', trustFolder: true, permissionMode: 'default', model: '', effort: '', confirmDangerous: false });
  await b.patchSession('s1', { permissionMode: 'bypassPermissions', confirmDangerous: true });
  assert.deepEqual(host.log.find(l => l.method === 'PATCH').body, { permissionMode: 'bypassPermissions', confirmDangerous: true });
  await b.answer('r1', { decision: 'allow', answers: { q: 'a' } });
  assert.deepEqual(host.log.find(l => l.path === '/api/requests/r1').body, { decision: 'allow', answers: { q: 'a' } });
  await b.importNative('x', 'codex');
  assert.deepEqual(host.log.find(l => l.path.startsWith('/api/native/sessions/x/import')), { ...host.log.find(l => l.path.startsWith('/api/native/sessions/x/import')), path: '/api/native/sessions/x/import?provider=codex', body: { confirmStopped: true } });
  await b.editOAuthProfile('oauth:ab12', { name: 'Renamed', token: 'sk-ant-oat-x' });
  assert.equal(host.log.find(l => l.method === 'PATCH' && l.path.startsWith('/api/profiles')).path, '/api/profiles/oauth/ab12');
  assert.deepEqual(host.log.at(-1).body, { name: 'Renamed', token: 'sk-ant-oat-x' });
  await b.editOAuthProfile('oauth:ab12', { name: 'Renamed', baseUrl: '' });
  assert.deepEqual(host.log.at(-1).body, { name: 'Renamed', baseUrl: '' });
  await b.savePreferences('codex', { provider: 'codex', permissionMode: 'read-only', model: '', effort: '', revision: 'r1' });
  const put = host.log.find(l => l.method === 'PUT');
  assert.equal(put.path, '/api/preferences?provider=codex');
  assert.deepEqual(put.body, { permissionMode: 'read-only', model: '', effort: '', revision: 'r1' });
  b.dispose();
});

test('watchUsage: a failed poll keeps the last reading, marked stale', async () => {
  let fail = false;
  const host = fakeHost((m, p) => {
    if (!p.startsWith('/api/usage')) return;
    return fail ? { status: 502, body: { error: 'down' } } : { available: true, usage: { fiveHour: { percent: 12 } } };
  });
  const b = make(host);
  const seen = [];
  const stop = b.watchUsage({ provider: 'codex', sessionId: 's1' }, u => seen.push(u));
  await until(() => seen.length >= 1);
  assert.equal(host.log[0].path, '/api/usage?sessionId=s1&provider=codex');
  fail = true;
  await until(() => seen.some(u => u.stale));
  const stale = seen.find(u => u.stale);
  assert.equal(stale.usage.fiveHour.percent, 12);
  assert.equal(stale.error, 'request-failed');
  stop();
});

class FakeSocket {
  static last;
  constructor(url) { this.url = url; this.readyState = 0; this.sent = []; FakeSocket.last = this; }
  send(d) { this.sent.push(d); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.({}); }
  message(data) { this.onmessage?.({ data }); }
  closeWith(code, reason = '') { this.readyState = 3; this.onclose?.({ code, reason }); }
}

test('terminal: ticket, wss URL, binary frames, size messages, 4001 exits', async () => {
  const host = fakeHost((m, p) => (p === '/api/terminals/t1/ticket' && m === 'POST' ? { ticket: 'tk' } : undefined));
  const b = make(host, { baseUrl: 'https://h.example:8787', WebSocket: FakeSocket });
  const states = [], data = [], sizes = [];
  const s = b.openTerminal('t1', { onData: c => data.push(c), onSize: z => sizes.push(z), onState: (st, d, o) => states.push([st, d, o]) });
  await until(() => !!FakeSocket.last && FakeSocket.last.url.includes('tk'));
  const ws = FakeSocket.last;
  assert.equal(ws.url, 'wss://h.example:8787/api/terminals/t1/stream?ticket=tk');
  ws.open();
  s.send('ls\r');
  s.resize(100, 30);
  s.redraw();
  assert.deepEqual([...ws.sent[0]], [...new TextEncoder().encode('ls\r')]);
  assert.deepEqual(JSON.parse(ws.sent[1]), { type: 'resize', cols: 100, rows: 30 });
  assert.deepEqual(JSON.parse(ws.sent[2]), { type: 'redraw' });
  ws.message(new Uint8Array([104, 105]).buffer);
  ws.message(JSON.stringify({ type: 'size', cols: 120, rows: 40, held: true }));
  assert.deepEqual([...data[0]], [104, 105]);
  assert.deepEqual(sizes, [{ cols: 120, rows: 40, held: true }]);
  ws.closeWith(4001, 'Claude Code exited');
  assert.deepEqual(states.map(x => x[0]), ['connecting', 'open', 'exited']);
  assert.equal(states[2][1], 'Claude Code exited');
});

test('terminal: other closes fail (retryable); a 404 ticket fails for good; close() is silent', async () => {
  const host = fakeHost((m, p) => (p === '/api/terminals/ok/ticket' ? { ticket: 'tk' } : { status: 404, body: { error: 'Terminal session not found' } }));
  const b = make(host, { WebSocket: FakeSocket });
  const states = [];
  FakeSocket.last = undefined;
  b.openTerminal('ok', { onData() {}, onSize() {}, onState: (st, d, o) => states.push([st, d, o]) });
  await until(() => FakeSocket.last?.url.endsWith('ticket=tk'));
  FakeSocket.last.open();
  FakeSocket.last.closeWith(1006);
  assert.equal(states.at(-1)[0], 'failed');
  assert.equal(states.at(-1)[2], undefined);

  const gone = [];
  b.openTerminal('gone', { onData() {}, onSize() {}, onState: (st, d, o) => gone.push([st, d, o]) });
  await until(() => gone.length === 2);
  assert.deepEqual(gone[1], ['failed', 'Terminal session not found', { retry: false }]);

  const quiet = [];
  FakeSocket.last = undefined;
  const s = b.openTerminal('ok', { onData() {}, onSize() {}, onState: st => quiet.push(st) });
  await until(() => !!FakeSocket.last);
  s.close();
  FakeSocket.last.closeWith(1000);
  assert.deepEqual(quiet, ['connecting']);
});

class FakeXHR {
  constructor() { this.headers = {}; this.upload = {}; FakeXHR.last = this; }
  open(method, url) { this.method = method; this.url = url; }
  setRequestHeader(k, v) { this.headers[k] = v; }
  send(form) {
    this.form = form;
    setTimeout(() => {
      this.upload.onprogress?.({ lengthComputable: true, loaded: 50, total: 100 });
      this.upload.onprogress?.({ lengthComputable: true, loaded: 100, total: 100 });
      this.status = FakeXHR.status;
      this.responseText = JSON.stringify(FakeXHR.reply);
      this.onload?.();
    }, 5);
  }
  abort() { this.onabort?.(); }
}

test('upload: multipart with the token, progress, and mapped errors', async () => {
  const b = make(fakeHost(() => undefined), { XMLHttpRequest: FakeXHR });
  FakeXHR.status = 201;
  FakeXHR.reply = { id: 'u1', kind: 'image', name: 'a.png', mime: 'image/png', size: 3, url: '/api/sessions/s1/uploads/u1' };
  const progress = [];
  const a = await b.upload('s1', new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' }), { onProgress: f => progress.push(f) });
  assert.equal(a.id, 'u1');
  assert.deepEqual(progress, [0.5, 1]);
  assert.equal(FakeXHR.last.url, '/api/sessions/s1/uploads');
  assert.equal(FakeXHR.last.headers.Authorization, 'Bearer tok');
  assert.ok(FakeXHR.last.form.get('file'));
  FakeXHR.status = 400;
  FakeXHR.reply = { error: 'A file cannot be larger than 20 MiB' };
  await assert.rejects(b.upload('s1', new File(['x'], 'x.bin')), e => e instanceof BackendError && e.status === 400 && /20 MiB/.test(e.message));
});

test('download links carry the scope of the file', async () => {
  const log = [];
  const backend = make({ fetch: async (input, init) => {
    const url = new URL(input, 'https://host.test');
    log.push([init.method, url.pathname, Object.fromEntries(url.searchParams)]);
    return Response.json({ url: '/api/download/abc', name: 'a.zip', size: 1 });
  } });
  try {
    assert.match((await backend.fileLink('s1', 'D:/out/a.zip', undefined, 'host')).url, /\/api\/download\/abc$/);
    await backend.fileLink('s1', 'a.zip', ['/work']);
    assert.deepEqual(log, [
      ['POST', '/api/sessions/s1/file/link', { path: 'D:/out/a.zip', scope: 'host' }],
      ['POST', '/api/sessions/s1/file/link', { path: 'a.zip', base: '/work' }],
    ]);
  } finally { backend.dispose(); }
});

test('readFile distinguishes download-only files, oversized files, and legacy missing sizes', async () => {
  const fetch = async url => {
    const query = new URL(url, 'http://host.test').searchParams;
    assert.equal(query.get('downloadOnly'), '1');
    const name = query.get('path');
    if (name === 'legacy.log') return new Response('', { status: 413 });
    if (name === 'big.log' || name === 'BouncyBells.exe') return new Response('{"error":"no preview"}', {
      status: name.endsWith('.exe') ? 415 : 413,
      headers: { 'X-CC-File-Size': '120270264', 'X-CC-Path': encodeURIComponent(`/w/${name}`) },
    });
    return new Response('hello', { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-CC-Path': encodeURIComponent('/w/a.txt') } });
  };
  const b = new HttpBackend({ baseUrl: '', token: 't', lang: 'en', fetch });
  assert.deepEqual(await b.readFile('s1', 'legacy.log'), { path: 'legacy.log', mime: '', tooLarge: true });
  assert.deepEqual(await b.readFile('s1', 'big.log'), { path: '/w/big.log', mime: '', size: 120270264, tooLarge: true });
  assert.deepEqual(await b.readFile('s1', 'BouncyBells.exe'), { path: '/w/BouncyBells.exe', mime: '', size: 120270264 });
  const f = await b.readFile('s1', 'a.txt', ['/w']);
  assert.equal(f.text, 'hello');
  assert.equal(f.path, '/w/a.txt');
  assert.equal(f.mime, 'text/plain');
});

test('new transcript events poll the list at once; the refreshed session record follows', async () => {
  let events = [ev(1)];
  let status = 'running';
  const host = fakeHost((m, p) => {
    if (p === '/api/sessions') return [session('s1', { status })];
    if (p.startsWith('/api/requests')) return [];
    if (p.startsWith('/api/sessions/s1?')) return { session: session('s1', { status }), events };
    if (p.startsWith('/api/sessions/s1/events?after=')) {
      const after = Number(new URLSearchParams(p.split('?')[1]).get('after'));
      return events.filter(e => e.seq > after);
    }
  });
  const b = make(host, { intervals: { sessions: 60_000, transcript: 15, usage: 60_000 } });
  const updates = [];
  const stop = b.watchTranscript('s1', u => updates.push(u));
  await until(() => updates.length >= 1);
  await wait(30);
  const lists = () => host.log.filter(l => l.path === '/api/sessions').length;
  const before = lists();
  status = 'completed';
  events = [...events, ev(2, 'result')];
  await until(() => updates.some(u => u.session.status === 'completed'), 500);
  assert.ok(lists() > before, 'list polled right after new events');
  stop();
  b.dispose();
});

test('opening a transcript fetches pending requests concurrently and preserves fresh detail status', async () => {
  let releaseDetail;
  const gate = new Promise(resolve => { releaseDetail = resolve; });
  let pendingStarted = false;
  const host = fakeHost(async (_method, path, _body, headers) => {
    if (path === '/api/sessions') return headers['If-None-Match'] ? { status: 304 } : { status: 200, etag: '"stale"', body: [session('a', { status: 'running' })] };
    if (path.startsWith('/api/sessions/a?')) {
      await gate;
      return { session: session('a', { status: 'completed' }), events: [ev(1)] };
    }
    if (path.startsWith('/api/requests?')) { pendingStarted = true; return headers['If-None-Match'] ? { status: 304 } : { status: 200, etag: '"empty"', body: [] }; }
    if (path.startsWith('/api/sessions/a/events?')) return [];
  });
  const b = make(host, { intervals: { sessions: 60_000, transcript: 15 } });
  const updates = [];
  const stop = b.watchTranscript('a', u => updates.push(u));
  try {
    await until(() => pendingStarted);
    assert.equal(updates.length, 0);
    releaseDetail();
    await until(() => updates.length > 0);
    assert.equal(updates[0].session.status, 'completed');
    await wait(45);
    assert.ok(updates.every(u => u.session.status === 'completed'), 'incremental ticks do not restore the superseded list snapshot');
  } finally { releaseDetail(); stop(); b.dispose(); }
});

test('background running and waiting sessions sync without viewing, fetch completion then pause until active again', async () => {
  let status = 'running', seq = 1, viewing = false;
  const host = fakeHost((_method, path, _body, headers) => {
    if (path === '/api/sessions') {
      const etag = `"${status}-${seq}"`;
      return headers['If-None-Match'] === etag ? { status: 304 } : { status: 200, etag, body: [session('a', { status, updatedAt: String(seq) })] };
    }
    if (path.startsWith('/api/sessions/a?')) return { session: session('a', { status, updatedAt: String(seq) }), events: [ev(1)] };
    if (path.startsWith('/api/sessions/a/events?')) {
      const after = Number(new URL(path, 'http://h').searchParams.get('after'));
      return Array.from({ length: Math.max(0, seq - after) }, (_, i) => ev(after + i + 1));
    }
    if (path.startsWith('/api/requests?')) return status === 'waiting' ? [{ id: 'approval', status: 'pending' }] : [];
  });
  const b = make(host);
  const updates = [];
  const stop = b.watchTranscript('a', u => updates.push(u), { isViewing: () => viewing });
  const eventRequests = () => host.log.filter(x => x.path.includes('/events?')).length;
  try {
    await until(() => updates.length > 0);
    status = 'waiting'; seq = 2;
    await until(() => updates.some(u => u.requests.length && u.events.some(e => e.seq === 2)));
    status = 'completed'; seq = 3;
    await until(() => updates.some(u => u.events.some(e => e.seq === 3)) && updates.at(-1).session.status === 'completed');
    await wait(60);
    const settled = eventRequests();
    await wait(60);
    assert.equal(eventRequests(), settled, 'idle background transcript stops network polling');
    assert.ok(host.log.every(x => !x.path.includes('viewing=1')));
    status = 'running'; seq = 4;
    await until(() => updates.some(u => u.events.some(e => e.seq === 4)));
    viewing = true;
    await until(() => host.log.some(x => x.path.includes('/events?') && x.path.includes('viewing=1')));
  } finally { stop(); b.dispose(); }
});

test('a list update received while pending requests are in flight wins over older detail', async () => {
  let status = 'running';
  let detailReturned = false;
  let releasePending;
  const gate = new Promise(resolve => { releasePending = resolve; });
  const host = fakeHost(async (_method, path) => {
    if (path === '/api/sessions') return [session('a', { status })];
    if (path.startsWith('/api/sessions/a?')) {
      detailReturned = true;
      return { session: session('a', { status: 'running' }), events: [ev(1)] };
    }
    if (path.startsWith('/api/requests?')) { await gate; return []; }
    if (path.startsWith('/api/sessions/a/events?')) return [];
  });
  const b = make(host);
  const updates = [], lists = [];
  const stopList = b.watchSessions(s => lists.push(s));
  const stop = b.watchTranscript('a', u => updates.push(u));
  try {
    await until(() => detailReturned);
    status = 'completed';
    await until(() => lists.at(-1)?.[0].status === 'completed');
    releasePending();
    await until(() => updates.length > 0);
    assert.equal(updates[0].session.status, 'completed');
  } finally { releasePending(); stop(); stopList(); b.dispose(); }
});

test('host upload limit can be updated, re-read, and omitted by older servers', async () => {
  let limitMiB = 20;
  const path = '/api/settings/upload-limit';
  const host = fakeHost((method, url, body) => {
    if (url !== path) return;
    if (method === 'PUT') limitMiB = body.limitMiB;
    return { limitMiB, maxMiB: 256 };
  });
  const one = make(host), two = make(host), legacy = make(fakeHost(() => undefined));
  assert.equal((await one.uploadLimit()).limitMiB, 20);
  assert.equal((await two.setUploadLimit(64)).limitMiB, 64);
  assert.equal((await one.uploadLimit()).limitMiB, 64);
  assert.equal(await legacy.uploadLimit(), undefined);
  assert.deepEqual(host.log.find(x => x.method === 'PUT').body, { limitMiB: 64 });
  one.dispose(); two.dispose(); legacy.dispose();
});
