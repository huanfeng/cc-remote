import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HttpClient } from '../src/backend/http/client.ts';
import { BackendError } from '../src/backend/errors.ts';

// A fetch that never answers until its signal aborts, like a connection cut by a network switch.
const hanging = () => (_url, init = {}) => new Promise((_, reject) => {
  init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
});
const client = fetch => new HttpClient({ baseUrl: 'http://host.test', token: 't', lang: 'en', fetch });

test('一个一直不应答的 GET 会超时，表现为无法连接（status 0），而不是永远挂起', async () => {
  await assert.rejects(client(hanging()).json('/api/info', { timeoutMs: 20 }), err => err instanceof BackendError && err.status === 0);
});

test('调用方自己取消时仍是取消，不被当成超时', async () => {
  const controller = new AbortController();
  const pending = client(hanging()).json('/api/sessions', { signal: controller.signal, timeoutMs: 5000 });
  controller.abort();
  await assert.rejects(pending, err => !(err instanceof BackendError) && err.name === 'AbortError');
});

test('写请求默认不设超时，可显式指定', async () => {
  let signal;
  const c = client((_url, init) => { signal = init.signal; return Promise.resolve(new Response('{}', { headers: { 'Content-Type': 'application/json' } })); });
  await c.json('/api/x', { method: 'POST', body: {} });
  assert.equal(signal, undefined);
  await c.json('/api/x', { method: 'GET' });
  assert.ok(signal instanceof AbortSignal);
});
