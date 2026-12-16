// Native clients send the page's requests from Rust (desktop.ts, mobileBridge.ts), over pooled connections.
// After a sleep or a network change those connections can be dead without anyone being told: a request
// on one waits for its timeout. Dropping the pool makes the next requests open fresh ones.
import { invoke } from '@tauri-apps/api/core';
import { MOBILE, MOBILE_HOST, NATIVE } from './runtime';
import { mobileBridge } from './mobileBridge';

const SPACING_MS = 3000;
let last = 0;

/** Drops the native client's pooled connections (at most every few seconds); nothing in a browser. */
export function resetConnections() {
  if (!NATIVE || Date.now() - last < SPACING_MS) return;
  last = Date.now();
  // A host page on a phone has no Tauri of its own: the shell it lives in holds the client.
  if (MOBILE && MOBILE_HOST) { mobileBridge()?.reset?.(); return; }
  void invoke('http_reset').catch(() => { /* an older shell without the command: the pool times out by itself */ });
}
