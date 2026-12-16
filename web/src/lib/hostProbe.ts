// Plain TypeScript with explicit .ts imports and no React: node --test loads it.
// Asking an address whether the host answers there, without trusting it with the token.
// The host proves it holds the token (GET /api/hello?scope=network: HMAC of a fresh
// nonce) before anything carrying the token goes out. A device that merely sits at the
// same private address on another network cannot answer, so the token is never sent
// to it. An https address is also vouched for by its certificate; the proof is what
// protects a plain http one. A relay that forwards the challenge to the real host is
// beyond this: only TLS stops that.
import { hmacSha256Hex } from './hmac.ts';

/** ok: the host answers (and, with a token, proved it holds it). down: no answer.
 * mismatch: something answers as a host but does not hold this token. old: a host from before
 * the proof, which cannot be trusted over plain http. */
export type ProbeStatus = 'ok' | 'down' | 'mismatch' | 'old';
/** reason: why an address counts as down (a timeout, an HTTP status, the network error), for the connection log. */
export interface ProbeResult { status: ProbeStatus; ms?: number; reason?: string }

export const isLocalName = (hostname: string) => {
  const host = hostname.replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || /^127\./.test(host);
};

/** Whether the token must not go to url before it has proved itself: plain http away from this machine. */
export function needsProof(url: string): boolean {
  try { const u = new URL(url); return u.protocol === 'http:' && !isLocalName(u.hostname); } catch { return false; }
}

const PROOF_PREFIX = 'cc-remote network proof\0';
const nonce = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');

interface ProbeOptions { fetcher?: typeof fetch; timeout?: number; now?: () => number }

/** One probe of a host address. The token only travels, over an address that needs no proof, to a
 * host that predates the proof (the way addresses were always used). */
export async function probeAddress(url: string, token: string, options: ProbeOptions = {}): Promise<ProbeResult> {
  const { fetcher = (input, init) => globalThis.fetch(input, init), timeout = 2500, now = () => performance.now() } = options;
  const started = now();
  const challenge = nonce();
  const done = (status: ProbeStatus): ProbeResult => ({ status, ms: Math.round(now() - started) });
  let response: Response;
  try {
    response = await fetcher(`${url}/api/hello?nonce=${challenge}&scope=network`, { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(timeout) });
  } catch (err) {
    const name = (err as { name?: string })?.name;
    return { status: 'down', ms: Math.round(now() - started), reason: name === 'TimeoutError' || name === 'AbortError' ? `timeout ${timeout} ms` : String((err as Error)?.message || err) };
  }
  // A host before the proof answers 401 (it wants the token for everything) or 404.
  const before = response.status === 401 || response.status === 404;
  if (!response.ok && !before) return { status: 'down', reason: `HTTP ${response.status}` };
  let reply: { proof?: unknown; scope?: unknown } | undefined;
  if (response.ok) {
    try { reply = await response.json(); } catch { return { status: 'down', reason: 'not a cc-remote host' }; } // a page that is not a host
  }
  if (reply?.scope === 'network') {
    if (!token) return done('ok');
    const expected = await hmacSha256Hex(token, PROOF_PREFIX + challenge);
    return done(reply.proof === expected ? 'ok' : 'mismatch');
  }
  if (response.ok && typeof reply?.proof !== 'string') return { status: 'down', reason: 'not a cc-remote host' };
  // A host that cannot prove itself: acceptable where the certificate vouches for it.
  if (needsProof(url)) return done('old');
  const legacy = await fetcher(`${url}/api/info`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(timeout) }).catch(() => undefined);
  return legacy?.ok ? done('ok') : { status: 'down', reason: legacy ? `HTTP ${legacy.status}` : 'no answer' };
}

/** Remembers a verified address for a short while, so the requests of one page do not each ask. The proof is
 * about this network, now: it is short-lived, and the page drops it when the network may have changed. */
export function createVerifier(probe: (url: string, token: string) => Promise<ProbeResult>, ttl = 15_000, now = () => Date.now()) {
  const known = new Map<string, { at: number; token: string; result: Promise<ProbeResult> }>();
  return {
    verify(url: string, token: string): Promise<ProbeResult> {
      // Without a token there is nothing to prove with: never counts as proven.
      if (!token) return Promise.resolve({ status: 'down' });
      const hit = known.get(url);
      if (hit && hit.token === token && now() - hit.at < ttl) return hit.result;
      const result = probe(url, token);
      const entry = { at: now(), token, result };
      known.set(url, entry);
      // Only a success is kept: a miss is asked again at once.
      void result.then(r => { if (r.status !== 'ok' && known.get(url) === entry) known.delete(url); }, () => { if (known.get(url) === entry) known.delete(url); });
      return result;
    },
    drop(url: string) { known.delete(url); },
    clear() { known.clear(); },
  };
}

/** The token a request carries, from its Authorization header. */
export function bearerOf(input: RequestInfo | URL, init?: RequestInit): string {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  return /^Bearer (.+)$/i.exec(headers.get('authorization') ?? '')?.[1] ?? '';
}

/** A fetch that holds back requests to `base` (an address needing proof) until the host has proved it holds the
 * token the request carries (`fallbackToken` for a request that carries none, such as a ticket download). An
 * address that then fails to answer loses its proof: it is asked again before the next request. */
export function guardedFetch(
  base: string, verify: (base: string, token: string) => Promise<ProbeResult>, explain: (status: ProbeStatus) => Error,
  options: { fetcher?: typeof fetch; fallbackToken?: () => string; forget?: (base: string) => void } = {},
): typeof fetch {
  const { fetcher = (input, init) => globalThis.fetch(input, init), fallbackToken = () => '', forget } = options;
  const root = base.replace(/\/+$/, '');
  return async (input, init) => {
    const href = input instanceof Request ? input.url : String(input);
    const guarded = needsProof(root) && href.startsWith(root) && /^[/?#]?$/.test(href.slice(root.length, root.length + 1));
    if (guarded) {
      const { status } = await verify(root, bearerOf(input, init) || fallbackToken());
      if (status !== 'ok') throw explain(status);
    }
    try {
      return await fetcher(input, init);
    } catch (err) {
      if (guarded && (err as { name?: string })?.name !== 'AbortError') forget?.(root);
      throw err;
    }
  };
}
