import { invoke } from '@tauri-apps/api/core';
import { DesktopSocket, desktopFetch } from './desktop';
import { MOBILE, MOBILE_HOST } from './runtime';

/** A file for the shell to save: its one-time link, and the request that asks its host for another one. */
export interface MobileDownload { url: string; name: string; hostId: string; request: string }

export interface MobileBridge {
  hosts: string;
  saveHosts(value: string): void;
  /** Brings a host to the front: only for what the user asked for. */
  select(id: string, reload?: boolean, hash?: string): void;
  /** Reloads a host's page where it is, in front or in the background. */
  reload(id: string): void;
  openServerManager(): void;
  openAppSettings(): void;
  download(file: MobileDownload): void;
  openDownloads(): void;
  fetch(input: string, init?: RequestInit, owner?: string): Promise<Response>;
  socket(url: string, owner?: string): DesktopSocket;
  release(owner: string): void;
  external(url: string): void;
  /** Drops the pooled connections (see nativeConnections.ts). Absent in a shell from before it. */
  reset?(): void;
  /** Android 17's local network permission: its state, or (request) asks for it. See mobileLocalNetwork.ts. */
  localNetwork?(request: boolean): Promise<LocalNetworkPermission>;
}

export interface LocalNetworkPermission { required: boolean; allowed: boolean; state: 'granted' | 'prompt' | 'denied' }
declare global { interface Window { __CC_MOBILE__?: MobileBridge; __CC_MOBILE_ACTIVE__?: boolean; __CC_MOBILE_FLUSH__?: () => void; __CC_MOBILE_BACK__?: () => boolean; __CC_MOBILE_OPEN_ROUTE__?: (hash: string) => void } }

export const mobileBridge = () => {
  if (!MOBILE) return undefined;
  try { return (MOBILE_HOST ? window.parent : window).__CC_MOBILE__; } catch { return undefined; }
};

export async function installMobileBridge() {
  if (!MOBILE) return;
  if (!MOBILE_HOST) {
    const result = await invoke<{ value: string }>('plugin:mobile|vault_read');
    let queue = Promise.resolve();
    const resources = new Map<string, Set<() => void>>();
    const track = (owner: string, dispose: () => void) => { const entries = resources.get(owner) || new Set(); entries.add(dispose); resources.set(owner, entries); return () => entries.delete(dispose); };
    window.__CC_MOBILE__ = {
      hosts: result.value || '{"current":"","hosts":[]}',
      saveHosts(value) {
        this.hosts = value;
        queue = queue.catch(() => {}).then(() => invoke('plugin:mobile|vault_write', { value }));
        void queue.catch(error => window.dispatchEvent(new CustomEvent('mobile-error', { detail: String(error) })));
        window.dispatchEvent(new Event('mobile-hosts'));
        for (const frame of document.querySelectorAll('iframe')) frame.contentWindow?.dispatchEvent(new Event('mobile-hosts'));
      },
      select(id, reload = false, hash = '') { window.dispatchEvent(new CustomEvent('mobile-select', { detail: { id, reload, hash } })); },
      reload(id) { window.dispatchEvent(new CustomEvent('mobile-reload', { detail: id })); },
      openServerManager() { window.dispatchEvent(new Event('mobile-open-servers')); },
      openAppSettings() { window.dispatchEvent(new Event('mobile-open-app-settings')); },
      download(file) { window.dispatchEvent(new CustomEvent('mobile-download', { detail: file })); },
      openDownloads() { window.dispatchEvent(new Event('mobile-open-downloads')); },
      async fetch(input, init, owner = 'shell') {
        const controller = new AbortController();
        const abort = () => controller.abort();
        if (init?.signal?.aborted) abort();
        init?.signal?.addEventListener('abort', abort, { once: true });
        const untrack = track(owner, abort);
        try { return await desktopFetch(input, { ...init, signal: controller.signal }); }
        finally { untrack(); init?.signal?.removeEventListener('abort', abort); }
      },
      socket(url, owner = 'shell') { const socket = new DesktopSocket(url); track(owner, () => socket.close()); return socket; },
      release(owner) { resources.get(owner)?.forEach(dispose => dispose()); resources.delete(owner); },
      external(url) { void invoke('plugin:opener|open_url', { url }).catch(error => window.dispatchEvent(new CustomEvent('mobile-error', { detail: String(error) }))); },
      reset() { void invoke('http_reset').catch(() => { /* the pool times out by itself */ }); },
      localNetwork(request) { return invoke<LocalNetworkPermission>(`plugin:mobile|local_network_${request ? 'request' : 'status'}`); },
    };
    // Back from the background or on another network, the connections of before are likely dead. This runs
    // before the shell tells the host pages they are visible again, so their retries go out on fresh ones.
    let hiddenAt = document.hidden ? Date.now() : 0;
    const reset = () => window.__CC_MOBILE__?.reset?.();
    window.addEventListener('online', reset);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { hiddenAt = Date.now(); return; }
      if (hiddenAt && Date.now() - hiddenAt >= RESUME_RESET_MS) reset();
      hiddenAt = 0;
    });
  }
  const bridge = mobileBridge();
  if (!bridge) throw new Error('Mobile workspace bridge unavailable');
  const owner = MOBILE_HOST ? crypto.randomUUID() : 'shell';
  socketOwner = owner;
  window.addEventListener('pagehide', () => bridge.release(owner));
  const originalFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (!/^https?:$/.test(url.protocol) || url.origin === location.origin || url.hostname === 'ipc.localhost') return originalFetch(input, init);
    if (input instanceof Request) return input.arrayBuffer().then(body => bridge.fetch(url.href, { method: input.method, headers: [...input.headers], body: ['GET', 'HEAD'].includes(input.method) ? undefined : body, signal: input.signal, ...init }, owner));
    return bridge.fetch(url.href, init, owner);
  };
  document.addEventListener('click', event => {
    const anchor = (event.target as Element)?.closest?.('a[href]') as HTMLAnchorElement | null;
    // A download link counts too: left alone, the WebView would navigate this frame to the remote
    // address, which frame-src rejects (a CSP error) and which leaves no page to go back to.
    // A link the page opens through the host (data-cc-host-link) has its own handler.
    if (!anchor || anchor.hasAttribute('data-cc-host-link')) return;
    const url = new URL(anchor.href);
    if (url.origin !== location.origin && /^(https?|mailto):$/.test(url.protocol)) { event.preventDefault(); bridge.external(url.href); }
  }, true);
  window.open = ((value?: string | URL) => { if (value) { const url = new URL(String(value), location.href); if (/^(https?|mailto):$/.test(url.protocol) && url.origin !== location.origin) bridge.external(url.href); } return null; }) as typeof window.open;
}

/** How long in the background before the connections are not trusted any more. */
const RESUME_RESET_MS = 20_000;

/** Channels remain in the owning native document; host documents only receive socket events. */
let socketOwner = 'shell';
export const MobileSocket = class { constructor(url: string) { return mobileBridge()!.socket(url, socketOwner); } } as unknown as typeof DesktopSocket;
