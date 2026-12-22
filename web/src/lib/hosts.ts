// Saved host connections. The standalone page (a static site, `vite build --mode
// standalone`) and the desktop app keep a list of hosts. Each page/WebView
// talks to one host; the browser needs its origin allowed (cc-remote --allow-origin). The
// host-served page is the same app with STANDALONE false: one host, relative
// URLs, plain storage keys. Ported from the old client's hosts.ts: address
// switching (a host may have several: home network, VPN, tunnel ...), relocation that
// only follows a port change, per-host storage keys, `?host=` per tab, tokens.
import { create } from 'zustand';
import { MOBILE, MOBILE_HOST, NATIVE } from '@/platform/runtime';
import { connLog, connStep, openConnectionLog } from '@/lib/connectionLog';
import { mobileBridge } from '@/platform/mobileBridge';
import { lang, t } from './i18n';
import { DESKTOP, DESKTOP_TAB } from '@/platform/desktop';
import { moveItem } from '@/domain/hostOrder';
import { reloadWhenIdle } from '@/lib/reloadPrompt';
import {
  FAIL_LIMIT, MAIN_ID, UPGRADE_OK, candidates, decide, livePin, makePin, moved, newState, parsePin, ranked, record, standing,
  type HostAddr, type Pin, type PinDuration, type RouteState, type Status, type StoredAddr, type Standing,
} from '@/domain/hostRoute';
import { createVerifier, guardedFetch, isLocalName, needsProof, probeAddress, type ProbeResult, type ProbeStatus } from '@/lib/hostProbe';
import { resetConnections } from '@/platform/nativeConnections';

declare const __APP_VERSION__: string | undefined;

/** True when this page can hold several hosts (standalone build or desktop app). */
export const multiHost = () => import.meta.env?.MODE === 'standalone' || NATIVE;

export const STANDALONE = multiHost();

/** How a host's address is found: typed in, or the plain-text answer of an entry URL
 * (a tunnel whose public port changes). */
export type HostVia = 'direct' | 'text';

/** url is the main address; an indirect host also keeps the entry it was found through,
 * asked again when the address stops answering. addrs is the list of addresses in the order to
 * prefer them (home network, VPN, tunnel ...), the main one among them; without it the host has
 * only the main address, or, saved before the list, an optional home-network one in lan. name,
 * color and icon are the host's own (it reports them); alias, tint and emblem are this page's,
 * shown over them. */
export type HostEntry = {
  id: string; url: string; token: string; name?: string; color?: string; icon?: string;
  alias?: string; tint?: string; emblem?: string; entry?: string; via?: Exclude<HostVia, 'direct'>; addrs?: StoredAddr[]; lan?: string;
};

/** The colours offered for a host: dark tones that keep the light glyph readable. */
export const PALETTE = ['#293c2e', '#0f5e5c', '#1f4e8c', '#3b3f8f', '#5b3a87', '#8a2f62', '#9b2c2c', '#a4501c', '#7d6210', '#3d4650',
  '#3f6b2a', '#0b5563', '#2b5f80', '#1e2a5a', '#6b2d8a', '#6b2737', '#7a3b2e', '#5a4a1f', '#4a3f35', '#1f2933'];

export const shownName = (host: HostEntry) => host.alias || host.name || host.url;
export const shownColor = (host: HostEntry) => host.tint || host.color || PALETTE[0];
export const shownIcon = (host: HostEntry) => host.emblem || host.icon || '';

/** A palette colour other than current, preferring one no other host shows. */
export function randomColor(taken: string[], current = '', random = Math.random): string {
  const others = PALETTE.filter(c => c !== current);
  const free = others.filter(c => !taken.includes(c));
  const pool = free.length ? free : others;
  return pool[Math.floor(random() * pool.length)];
}

type HostList = { current: string; hosts: HostEntry[]; recent?: string[] };

const KEY = 'cc-hosts:v1';
const browser = typeof window !== 'undefined';

const store = (key: string, value?: string) => { try { if (value === undefined) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* storage unavailable */ } };
const stored = (key: string) => { try { return localStorage.getItem(key) || ''; } catch { return ''; } };
/** Every key of both storages, removing those `drop` picks. Storage can throw (private mode). */
function dropKeys(drop: (key: string) => boolean) {
  for (const name of ['localStorage', 'sessionStorage'] as const) {
    try { const s = window[name]; for (const key of Object.keys(s)) if (drop(key)) s.removeItem(key); } catch { /* storage unavailable */ }
  }
}
/** Keys this page owns: the previous client's `cc-` and this client's `ccn-`. */
const ownKey = (key: string) => key.startsWith('cc-') || key.startsWith('ccn-');

/** The scheme for an address typed without one. The desktop app reaches http hosts too: a
 * name on this machine or the home network (an IP address, localhost, a single label,
 * .local, .lan) is taken as http, anything else as https. */
function bareScheme(value: string): 'http' | 'https' {
  if (!NATIVE) return location.protocol === 'http:' ? 'http' : 'https';
  const host = value.replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  return /^[\d.]+$/.test(host) || host.includes(':') || !host.includes('.') || /\.(local|lan|home|internal)$/.test(host) ? 'http' : 'https';
}

/** Parses the address the user typed: scheme://host[:port][/path]; a bare host gets this
 * page's scheme (an https page cannot call an http host anyway). */
export function normalizeHostUrl(text: string): string {
  let value = text.trim();
  if (!value) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `${bareScheme(value)}://${value}`;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
  } catch { return ''; }
}

/** Whether this page may not call address url: an https page cannot reach a plain
 * http host, except on this machine. */
export const blockedHttp = (url: string) => !NATIVE && location.protocol === 'https:' && url.startsWith('http:') && !isLocalName(new URL(url).hostname);

/** Finds the host address behind an entry URL: the first word of its plain-text answer.
 * The entry must answer this page with CORS (Access-Control-Allow-Origin), or the
 * browser hides the answer. */
export async function resolveEntry(entry: string, fetcher: typeof fetch = fetch): Promise<string> {
  const response = await fetcher(entry, { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
  if (!response) throw new Error(t(`Cannot read ${entry}. It must be reachable and allow this page (Access-Control-Allow-Origin: ${location.origin} or *).`, `无法读取 ${entry}。它必须可以访问，并允许本页面读取（响应头 Access-Control-Allow-Origin: ${location.origin} 或 *）。`));
  if (!response.ok) throw new Error(t(`${entry} answered with an error (${response.status})`, `${entry} 返回错误（${response.status}）`));
  const text = (await response.text()).trim().split(/\s+/)[0] || '';
  const url = /^https?:\/\//i.test(text) ? normalizeHostUrl(text) : '';
  if (!url) throw new Error(t(`${entry} gave no host address`, `${entry} 没有给出宿主地址`));
  if (blockedHttp(url)) throw new Error(t(`${entry} leads to ${url}: a page served over HTTPS cannot reach a plain http:// host. Serve the host over HTTPS (a domain name, a certificate and the changing port are fine).`, `${entry} 指向 ${url}：HTTPS 页面无法访问 http:// 的宿主。请让宿主通过 HTTPS 提供（域名 + 证书 + 变化的端口即可）。`));
  return url;
}

export function loadHosts(): HostList {
  try {
    const data = JSON.parse((MOBILE ? mobileBridge()?.hosts : localStorage.getItem(KEY)) || 'null');
    // A host added through a 302 entry (no longer offered) stays at the address it was found at.
    if (data && Array.isArray(data.hosts)) {
      return {
        current: String(data.current || ''),
        ...(MOBILE && Array.isArray(data.recent) ? { recent: data.recent.filter((id: unknown) => typeof id === 'string') } : {}),
        hosts: data.hosts
          .filter((x: HostEntry) => x && typeof x.id === 'string' && typeof x.url === 'string')
          .map((x: HostEntry) => (x.via && x.via !== 'text' ? { ...x, entry: undefined, via: undefined } : x)),
      };
    }
  } catch { /* corrupt or unavailable: start empty */ }
  return { current: '', hosts: [] };
}

function saveHosts(list: HostList) {
  try { if (MOBILE) mobileBridge()?.saveHosts(JSON.stringify(list)); else localStorage.setItem(KEY, JSON.stringify(list)); } catch { /* storage unavailable */ }
  syncStore();
}

// Drops what this page stored for hosts no longer in the list (a removed host's page
// may still save on its way out).
if (STANDALONE && browser) {
  const known = new Set(loadHosts().hosts.map(x => x.id));
  dropKeys(key => { const id = /@([^@]+)$/.exec(key)?.[1]; return ownKey(key) && !!id && !known.has(id); });
}

/** The query parameter naming the host a tab works with, so each tab keeps its own
 * across reloads; a tab opened without one gets the host chosen last. */
const HOST_PARAM = 'host';
const hostURL = (id: string | undefined) => {
  const query = new URLSearchParams(location.search);
  if (id) query.set(HOST_PARAM, id); else query.delete(HOST_PARAM);
  const search = query.toString();
  return location.pathname + (search ? `?${search}` : '');
};

/** The link that opens a host in a tab of its own. */
export const hostLink = (id: string) => {
  const url = new URL(hostURL(id), location.href);
  url.searchParams.delete('desktop-tab');
  return url.pathname + url.search;
};

/** The host this page works with; undefined until one is added (or on a host's own page). A phone's shell works
 * with none: it only holds the host pages, and each of those looks after its own host's addresses. */
export const currentHost: HostEntry | undefined = STANDALONE && browser && (!MOBILE || MOBILE_HOST) ? (() => {
  const list = loadHosts();
  const named = new URLSearchParams(location.search).get(HOST_PARAM);
  return list.hosts.find(x => x.id === named) || list.hosts.find(x => x.id === list.current) || list.hosts[0];
})() : undefined;
// The address names the host the page opened, so a reload stays on it.
if (STANDALONE && browser && (!DESKTOP || DESKTOP_TAB) && hostURL(currentHost?.id) !== location.pathname + location.search) {
  history.replaceState(history.state, '', hostURL(currentHost?.id) + location.hash);
}

// ---- The host's addresses: the one this page uses ----

const ROUTE_KEY = 'cc-route@', PIN_KEY = 'cc-pin@', OLD_LAN_KEY = 'cc-lan@';
type Memory = { current?: string; moves: number[] };

/** What this device remembers of a host's route (the network is the device's): the address last
 * used, where the page opens, and when it last moved. */
function readMemory(id: string): Memory {
  try {
    const value = JSON.parse(stored(ROUTE_KEY + id) || 'null');
    const moves = Array.isArray(value?.moves) ? value.moves.filter((n: unknown) => typeof n === 'number') : [];
    // Before the list of addresses the page only remembered whether it was on the home network.
    return { current: typeof value?.current === 'string' ? value.current : stored(OLD_LAN_KEY + id) === '1' ? 'lan' : undefined, moves };
  } catch { return { moves: [] }; }
}
const writeMemory = (id: string, memory: Memory) => store(ROUTE_KEY + id, JSON.stringify(memory));
const readPin = (id: string) => parsePin(stored(PIN_KEY + id));

/** The addresses of a host this page can call: an https page cannot reach a plain http one. */
export const hostAddresses = (host: HostEntry): HostAddr[] => candidates(host).filter(a => !blockedHttp(a.url));

/** How an address is called: its label, else its place. */
export const addrName = (addr: HostAddr) => addr.label || (addr.main ? t('Main address', '主地址') : addr.url.replace(/^https?:\/\//, ''));

const routes: HostAddr[] = currentHost ? hostAddresses(currentHost) : [];

/** The address this page talks to, fixed for its lifetime (a move reopens the page): a manual choice, else
 * the one used last, else the main one. */
export const activeAddr: HostAddr | undefined = currentHost && (() => {
  const want = livePin(readPin(currentHost.id), routes, Date.now())?.addr ?? readMemory(currentHost.id).current;
  return routes.find(a => a.id === want) ?? routes.find(a => a.main) ?? routes[0] ?? { id: MAIN_ID, label: '', url: currentHost.url, main: true };
})();

/** Where to try a host that is not open: a forced address alone, else the one used last, then the rest in order. */
export function hostUrls(host: HostEntry): string[] {
  const list = hostAddresses(host);
  if (!list.length) return [host.url];
  const pin = livePin(readPin(host.id), list, Date.now());
  if (pin?.force) return [list.find(a => a.id === pin.addr)!.url];
  const first = pin?.addr ?? readMemory(host.id).current;
  return [...new Set(ranked(list, first ? { addr: first, force: false } : undefined).map(a => a.url))];
}

/** This page's version (the release tag it was built from). */
export const FRONTEND_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev';

// Host addresses can be hidden on this device, for a screen shown or shared.
const HIDE_KEY = 'cc-hide-addresses';
const hideListeners = new Set<() => void>();
export const addressesHidden = () => stored(HIDE_KEY) === '1';
export function hideAddresses(on: boolean) { store(HIDE_KEY, on ? '1' : undefined); hideListeners.forEach(f => f()); }
export function onHiddenAddresses(listener: () => void) {
  hideListeners.add(listener);
  const onStorage = (event: StorageEvent) => { if (event.key === HIDE_KEY || event.key === null) listener(); };
  if (MOBILE) window.addEventListener('storage', onStorage);
  return () => {
    hideListeners.delete(listener);
    if (MOBILE) window.removeEventListener('storage', onStorage);
  };
}
/** A host's address as this page shows it: hidden, or as is. */
export const shownAddress = (address: string, hidden: boolean) => (hidden ? t('Address hidden', '地址已隐藏') : address);

/** Prefix of every API path: the current host's address, or nothing on the host's own page. */
export const apiBase = activeAddr?.url ?? '';

/** An address as the connection log names it: its place among the host's addresses, its name, where it is. */
export function addrDesc(addr: HostAddr): string {
  const i = routes.findIndex(a => a.id === addr.id);
  const place = i < 0 ? '' : ` ${i + 1}/${routes.length}`;
  const name = addr.label ? `「${addr.label}」` : addr.main ? t(' (main)', '（主地址）') : '';
  return `${t('address', '地址')}${place}${name} ${addr.url}`;
}

/** A probe's answer in words, for the connection log and the address test. */
export const probeText = (r: ProbeResult) => r.status === 'ok' ? t(`answers, ${r.ms} ms`, `可用，${r.ms} ms`)
  : r.status === 'mismatch' ? t('answers, but does not hold this token', '有应答，但令牌不符（不是这台宿主）')
    : r.status === 'old' ? t('host too old to prove itself over http', '宿主版本过旧，无法经 http 验证')
      : t(`no answer (${r.reason || 'unknown'})`, `不通（${r.reason || '原因未知'}）`);

// The page that works with the host keeps its log: not a phone's shell, which only holds the host pages.
const LOGGING = STANDALONE && browser && !!currentHost && (!DESKTOP || DESKTOP_TAB);
if (LOGGING && currentHost && activeAddr) {
  openConnectionLog(currentHost.id);
  connLog(t(`Page opened for ${shownName(currentHost)}: ${routes.length} address(es), using ${addrDesc(activeAddr)}`,
    `打开 ${shownName(currentHost)}：共 ${routes.length} 个地址，使用${addrDesc(activeAddr)}`)
    + (activeAddr.entry ? t(` (address URL ${activeAddr.entry})`, `（文本地址，入口 ${activeAddr.entry}）`) : ''));
}

/** A storage key of the current host: hosts never see each other's tabs, drafts or tokens. */
export const hostKey = (key: string) => (currentHost ? `${key}@${currentHost.id}` : key);

/** Adds or updates a host (matched by address or entry) and makes it current. */
export function rememberHost(entry: Omit<HostEntry, 'id'> & { id?: string }): HostEntry {
  const list = loadHosts();
  const old = list.hosts.find(x => x.id === entry.id || x.url === entry.url || (entry.entry && x.entry === entry.entry));
  const host: HostEntry = { ...old, ...entry, id: old?.id || entry.id || Math.random().toString(36).slice(2, 10) };
  list.hosts = old ? list.hosts.map(x => (x.id === old.id ? host : x)) : [...list.hosts, host];
  if (MOBILE) list.recent = recentHostIds(list, host.id);
  list.current = host.id;
  saveHosts(list);
  return host;
}

/** Moves a host one place up (-1) or down (1) in the saved list, which is the order shown. */
export function moveHost(id: string, delta: -1 | 1) {
  const list = loadHosts();
  const hosts = moveItem(list.hosts, id, delta);
  if (hosts !== list.hosts) saveHosts({ ...list, hosts });
}

/** The host already at this address or entry, other than host `except`. */
export function findHost(url: string, entry?: string, except?: string): HostEntry | undefined {
  return loadHosts().hosts.find(x => x.id !== except && (x.url === url || (!!entry && x.entry === entry)));
}

/** Changes a host's record (an undefined field is removed). Editing the current host
 * reopens the page on its new address: the API base is fixed for a page's lifetime. */
export function updateHost(id: string, change: Partial<Omit<HostEntry, 'id'>>) {
  const list = loadHosts();
  list.hosts = list.hosts.map(x => (x.id === id ? { ...x, ...change } : x));
  saveHosts(list);
  if (id === currentHost?.id) reopen();
}

/** Updates the current host's record (its token after a sign-in, its name and colour). */
export function updateCurrentHost(change: Partial<Omit<HostEntry, 'id' | 'url'>>) {
  if (!currentHost) return;
  const list = loadHosts();
  list.hosts = list.hosts.map(x => (x.id === currentHost.id ? { ...x, ...change } : x));
  saveHosts(list);
}

/** Whether a host may move from one address to another without asking: only its port
 * may change (a tunnel's), never its scheme or name. Whoever controls the entry picks
 * where the token goes; a new name is confirmed by adding the host again. */
export function samePlace(from: string, to: string): boolean {
  try { const a = new URL(from), b = new URL(to); return a.protocol === b.protocol && a.hostname === b.hostname; } catch { return false; }
}

// ---- Keeping to the right address ----

// Requests the browser cuts off as the page reloads or leaves fail like an unreachable host.
let leaving = false;
if (browser) window.addEventListener('pagehide', () => { leaving = true; });

/** An address that does not hold up as this host: asking the token to go there is refused. */
export class ProofError extends TypeError { override name = 'ProofError'; }
const refusal = (status: ProbeStatus) => new ProofError(status === 'old'
  ? t('This host is too old to be reached over plain http: it cannot prove it holds the token, so the token is not sent. Update the host (cc-remote update) or use an https address.', '这台宿主版本过旧，无法通过明文 http 连接：它不能证明自己持有令牌，所以不会发送令牌。请升级宿主（cc-remote update），或改用 https 地址。')
  : status === 'mismatch'
    ? t('Something else answers at this address: it does not hold this host\'s token, so the token is not sent.', '这个地址上应答的不是这台宿主（它不持有该令牌），所以不会发送令牌。')
    : t('Cannot reach the host at this address.', '无法连接这个地址上的宿主。'));

// Over plain http the token waits for this proof, so one lost answer would fail the whole try: a native client
// drops its connections (one may be dead after a sleep) and asks once more before giving up. Misses are logged.
const verifier = createVerifier(async (url, token) => {
  const first = await probeAddress(url, token, { timeout: PROBE_MS });
  if (first.status !== 'down') return first;
  connLog(t(`Asked ${url} to prove it is this host: ${probeText(first)}`, `请 ${url} 证明身份（http 地址发送令牌前的检查）：${probeText(first)}`), 'warn');
  if (!NATIVE) return first;
  resetConnections();
  const second = await probeAddress(url, token, { timeout: PROBE_MS });
  connLog(t(`Asked again: ${probeText(second)}`, `再试一次：${probeText(second)}`), second.status === 'ok' ? 'ok' : 'error');
  return second;
});

/** Whether the token may go to url: it needs no proof there (https, this machine), or the host gave it. */
export async function tokenAllowed(url: string, token: string): Promise<boolean> {
  return !needsProof(url) || (await verifier.verify(url, token)).status === 'ok';
}

/** The page's own fetch on a host that is not on this machine over plain http: nothing goes out until the host proved itself. */
export const hostFetch: typeof fetch | undefined = STANDALONE && apiBase && needsProof(apiBase)
  ? guardedFetch(apiBase, (base, token) => verifier.verify(base, token), refusal, { fallbackToken: () => currentHost?.token ?? '', forget: base => verifier.drop(base) }) : undefined;

// A proof is about the network it was given on. The page may not be told when that changes (a Wi-Fi switch while
// it is in the background), so coming back into view or any change of connection starts it over.
if (STANDALONE && browser) {
  const forgetProofs = () => verifier.clear();
  window.addEventListener('online', forgetProofs);
  window.addEventListener('offline', forgetProofs);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') forgetProofs(); });
}

export interface AddrView extends HostAddr { standing: Standing; status?: Status; ms?: number }
/** What the page knows of the current host's addresses, for the switcher. */
export const useRoute = create<{ addrs: AddrView[]; active: string; pin?: Pin; checking: boolean }>(() => ({ addrs: [], active: '', pin: undefined, checking: false }));

let state: RouteState = newState(currentHost ? readMemory(currentHost.id).moves : []);
const lastProbe: Record<string, number> = {};
const token = () => currentHost?.token ?? '';
const sleep = (ms: number) => new Promise<void>(resolve => window.setTimeout(resolve, ms));

function publish() {
  if (!currentHost || !activeAddr) return;
  useRoute.setState({
    active: activeAddr.id, pin: livePin(readPin(currentHost.id), routes, Date.now()),
    addrs: routes.map(a => { const h = state.health[a.id]; return { ...a, standing: standing(h), status: h?.status, ms: h?.ms }; }),
  });
}
publish();

async function probeOne(addr: HostAddr, what = '') {
  lastProbe[addr.id] = Date.now();
  // An address that answered last time and again now is no news: only changes and misses go in the log.
  const known = state.health[addr.id]?.status === 'ok';
  const end = known ? undefined : connStep(`${t('Probe', '探测')}${addrDesc(addr)}${what}`);
  const result = await probeAddress(addr.url, token(), { timeout: PROBE_MS });
  if (end) end(probeText(result), result.status === 'ok' ? 'ok' : 'warn');
  else if (result.status !== 'ok') connLog(`${t('Probe', '探测')}${addrDesc(addr)}${what} → ${probeText(result)}`, 'warn');
  if (!leaving) {
    state = record(state, addr.id, result, Date.now());
    publish();
    // Each answer may settle it (an address that never answered here missed, one above it answered): no waiting
    // for the slowest probe of the round.
    if (checking) evaluate();
  }
  return result;
}
/** A phone's first request to an address (name, TCP, TLS through a tunnel) can take longer than a desktop's. */
const PROBE_MS = MOBILE ? 4000 : 2500;

/** The current address missed an answer: asks again before calling it down, so a blip is not an outage. */
async function checkCurrent() {
  const here = activeAddr!;
  for (let attempt = 0; attempt < FAIL_LIMIT; attempt++) {
    const what = t(` (current, try ${attempt + 1}/${FAIL_LIMIT})`, `（当前地址，第 ${attempt + 1}/${FAIL_LIMIT} 次）`);
    if ((await probeOne(here, what)).status === 'ok' || standing(state.health[here.id]) === 'down') return;
    await sleep(1500);
  }
}

/** An address ranked above the current one answered: asks a few more times, seconds apart, before it is trusted. */
async function confirmBetter(addr: HostAddr) {
  const order = ranked(routes, livePin(readPin(currentHost!.id), routes, Date.now()));
  if (order.findIndex(a => a.id === addr.id) >= order.findIndex(a => a.id === activeAddr!.id)) return;
  for (let have = state.health[addr.id]?.ok ?? 0; have < UPGRADE_OK; have++) {
    await sleep(3000);
    if ((await probeOne(addr)).status !== 'ok') return;
  }
}

let pendingMove = '';
function moveTo(id: string, reason: 'pinned' | 'down' | 'better') {
  const host = currentHost, target = routes.find(a => a.id === id);
  if (!host || !target || !activeAddr || pendingMove === id) return;
  pendingMove = id;
  if (reason !== 'pinned') state = moved(state, Date.now());
  writeMemory(host.id, { current: id, moves: state.moves });
  const from = addrName(activeAddr), to = addrName(target);
  connLog(t(`Moving to ${addrDesc(target)} (${reason}); the page reloads`, `改用${addrDesc(target)}（${reason === 'down' ? '当前地址不通' : reason === 'better' ? '更优先的地址恢复' : '手动指定'}），页面重新加载`), 'ok');
  reopenWhenIdle(reason === 'down'
    ? t(`${from} is not reachable.\nRefresh to use ${to}.`, `${from} 已不可达。\n刷新后改用 ${to}。`)
    : reason === 'better' ? t(`${to} is reachable again.\nRefresh to use it.`, `${to} 已可用。\n刷新后改用它。`)
      : t(`Refresh to use ${to}.`, `刷新后改用 ${to}。`));
}

function evaluate(): boolean {
  if (!currentHost || !activeAddr || leaving || followingEntry) return false;
  const decision = decide({ list: routes, current: activeAddr.id, state, pin: readPin(currentHost.id), now: Date.now() });
  if (decision) moveTo(decision.to, decision.reason);
  return !!decision;
}

const OTHERS_EVERY = 90_000, CURRENT_EVERY = 30_000;
let checking: Promise<void> | undefined;
/** Asks the addresses of the current host and follows what the answers say: all of them, or only those
 * not asked lately (the current one always). */
export function checkRoutes(all = true): Promise<void> {
  if (!currentHost || !activeAddr || leaving) return Promise.resolve();
  return checking ??= (async () => {
    useRoute.setState({ checking: true });
    const now = Date.now();
    const others = routes.filter(a => a.id !== activeAddr.id && (all || now - (lastProbe[a.id] ?? 0) >= OTHERS_EVERY));
    await Promise.all([checkCurrent(), ...others.map(async a => { if ((await probeOne(a)).status === 'ok') await confirmBetter(a); })]);
    // An address found through an entry that stopped answering may only have moved: the entry says where.
    if (!evaluate() && !relocating && routes.some(r => r.entry && standing(state.health[r.id]) === 'down')) void refreshEntries(currentHost!);
  })().finally(() => { checking = undefined; useRoute.setState({ checking: false }); });
}

/** Fixes an address for this device (force: nothing else is used, even when it does not answer; otherwise it goes
 * first and the others are the way out), for an hour, until the network changes, or until removed. */
export function pinAddress(addr: string, force: boolean, duration: PinDuration) {
  if (!currentHost) return;
  store(PIN_KEY + currentHost.id, JSON.stringify(makePin(addr, force, duration, Date.now())));
  applyPin();
}
export function clearPin() {
  if (!currentHost) return;
  store(PIN_KEY + currentHost.id);
  applyPin();
}
function applyPin() {
  publish();
  if (!currentHost || !activeAddr) return;
  const pin = livePin(readPin(currentHost.id), routes, Date.now());
  if (!pin) { void checkRoutes(true); return; }
  // A manual choice is acted on at once. A preferred address that did not answer waits for it to come back.
  const known = state.health[pin.addr];
  if (pin.addr !== activeAddr.id && (pin.force || !known || known.ok > 0)) {
    writeMemory(currentHost.id, { current: pin.addr, moves: state.moves });
    reopen();
  }
}

/** What was learned about the addresses is about the old network: starts again, and drops what was fixed until it changed. */
function networkChanged() {
  if (!currentHost) return;
  verifier.clear();
  state = newState(state.moves);
  if (readPin(currentHost.id)?.net) store(PIN_KEY + currentHost.id);
  publish();
  void checkRoutes(true);
}

/** While the page is open: asks the addresses when it opens, comes back into view, the network changes, and
 * every half minute (the others less often). */
if (STANDALONE && browser && (!DESKTOP || DESKTOP_TAB) && currentHost && routes.length > 1) {
  let woke = 0;
  const wake = () => {
    if (document.visibilityState !== 'visible' || Date.now() - woke < 10_000) return;
    woke = Date.now();
    void checkRoutes(true);
  };
  const connection = (navigator as Navigator & { connection?: EventTarget & { type?: string } }).connection;
  let type = connection?.type;
  void checkRoutes(true);
  window.setInterval(() => { if (document.visibilityState === 'visible') void checkRoutes(false); }, CURRENT_EVERY);
  window.addEventListener('offline', () => { type = ''; });
  window.addEventListener('online', () => networkChanged());
  document.addEventListener('visibilitychange', wake);
  // The connection reports many small changes; only a different kind of network is another network.
  connection?.addEventListener('change', () => { if (connection.type !== type) { type = connection.type; networkChanged(); } else wake(); });
}

/** After the current host stopped answering (or is slow to): asks every address and, at the same time, the
 * entries the addresses were found through (a tunnel's port changed). A new address from an entry that the host
 * proves itself at is taken at once, without waiting for the old one to be given up; one that does not answer
 * yet is followed only once the old address is down. Otherwise the page moves where the addresses' answers lead.
 * Moving reopens the page (with the new address saved). Resolves true when it moved, a message when an entry led
 * elsewhere, false otherwise; each entry that answered is asked at most once a minute, across reloads, so a bad
 * entry cannot loop. */
let relocating: Promise<boolean | string> | undefined;
export function relocateHost(): Promise<boolean | string> {
  const host = currentHost;
  if (!host || leaving) return Promise.resolve(false);
  if (relocating) return relocating;
  if (routes.length < 2 && !routes.some(a => a.entry)) return Promise.resolve(false);
  // A native client may still hold connections from before a sleep or a network change: a request on one waits
  // for an answer that never comes, the probes below included. They start over on fresh connections.
  resetConnections();
  const entries = routes.filter(a => a.entry).length;
  connLog(t(`Looking for a working address: probing ${routes.length} address(es)${entries ? `, asking ${entries} address URL(s) at the same time` : ''}`,
    `开始查找可用地址：探测 ${routes.length} 个地址${entries ? `，同时向 ${entries} 个入口获取地址` : ''}`));
  return relocating = (async (): Promise<boolean | string> => {
    const asked = askEntries(host, routes, true);
    const checked = checkRoutes(true);
    const proven = (answer: EntryAnswer) => answer.moves.filter(m => m.ok);
    const early = await Promise.race([asked.then(a => (proven(a).length ? a : undefined)), checked.then(() => undefined)]);
    if (early) return followMoves(host, proven(early));
    await checked;
    if (pendingMove) return true;
    const answer = await asked;
    const moves = answer.moves.filter(m => m.ok || standing(state.health[m.addr.id]) === 'down');
    if (moves.length) return followMoves(host, moves);
    connLog(t('No working address found yet; tried again with the next retry', '暂未找到可用地址，下次重试时再找'), 'warn');
    return answer.refused || false;
  })().finally(() => { relocating = undefined; });
}

/** Asks the entry of every address that is not answering for where it is now, and follows what moved. */
async function refreshEntries(host: HostEntry): Promise<boolean | string> {
  const answer = await askEntries(host, routes.filter(a => standing(state.health[a.id]) !== 'up'), true);
  return answer.moves.length ? followMoves(host, answer.moves) : answer.refused || false;
}

/** A new address an entry gave; ok: the host proved itself there. */
type EntryMove = { addr: HostAddr; url: string; ok: boolean };
type EntryAnswer = { moves: EntryMove[]; refused: string };
const askingEntry = new Set<string>();

/** Asks the entries of addrs, all at once, where their addresses are now, and probes each new one. Only a new
 * port is followed; a new name or scheme comes back as refused. */
async function askEntries(host: HostEntry, addrs: HostAddr[], log = false): Promise<EntryAnswer> {
  let refused = '';
  const answers = await Promise.all(addrs.map(async (addr): Promise<EntryMove | undefined> => {
    if (!addr.entry) return;
    const key = `cc-relocated@${host.id}${addr.main ? '' : '@' + addr.id}`;
    if (askingEntry.has(key)) return;
    try {
      const since = Date.now() - Number(sessionStorage.getItem(key) || 0);
      if (since < 60_000) {
        if (log) connLog(t(`Address URL ${addr.entry} answered ${Math.round(since / 1000)} s ago: asked again after a minute`, `入口 ${addr.entry} 在 ${Math.round(since / 1000)} 秒前刚应答过，满 1 分钟后再问`));
        return;
      }
    } catch { /* storage unavailable: no loop guard across reloads, the in-page one still holds */ }
    askingEntry.add(key);
    const end = log ? connStep(t(`Ask address URL ${addr.entry} (for ${addrDesc(addr)})`, `向入口 ${addr.entry} 获取地址（${addrDesc(addr)}）`)) : () => {};
    try {
      let failure = '';
      const url = await resolveEntry(addr.entry).catch((e: unknown) => { failure = e instanceof Error ? e.message : String(e); return ''; });
      // Only an answer counts against the minute: an entry that could not be read (a phone waking before its
      // network is up) is asked again on the next retry, not a minute later. An answer, stale or new, is what
      // could loop through reloads, so that is what waits.
      if (!url) { end(t(`failed: ${failure}`, `失败：${failure}`), 'error'); return; }
      try { sessionStorage.setItem(key, String(Date.now())); } catch { /* storage unavailable */ }
      if (url === addr.url) { end(t(`${url}, the same as now`, `得到 ${url}，与当前地址相同`), 'warn'); return; }
      if (!samePlace(addr.url, url)) {
        end(t(`${url}: another name or scheme, not followed by itself`, `得到 ${url}：主机名或协议变了，不自动跟随`), 'error');
        refused ||= t(`${addr.entry} now leads to ${url}, not ${addr.url}. Only a new port is followed by itself; add the host again to trust the new address.`, `${addr.entry} 现在指向 ${url}，而不是 ${addr.url}。只有端口变化会自动跟随；如信任新地址，请重新添加该宿主。`);
        return;
      }
      end(t(`new address ${url}`, `得到新地址 ${url}`), 'ok');
      // A first connection to a tunnel (name, TCP, TLS) can take longer than a probe of a known address.
      const probed = log ? connStep(t(`Probe the new address ${url}`, `探测入口给出的新地址 ${url}`)) : () => {};
      const result = await probeAddress(url, host.token, { timeout: ENTRY_PROBE_MS });
      probed(probeText(result), result.status === 'ok' ? 'ok' : 'warn');
      return { addr, url, ok: result.status === 'ok' };
    } finally { end(t('stopped', '已中止'), 'warn'); askingEntry.delete(key); }
  }));
  return { moves: answers.filter((m): m is EntryMove => !!m), refused };
}
const ENTRY_PROBE_MS = 5000;

/** Saves the new addresses of host. */
function saveMoves(id: string, moves: EntryMove[]) {
  const list = loadHosts();
  list.hosts = list.hosts.map(x => {
    if (x.id !== id) return x;
    const main = moves.find(m => m.addr.main);
    return {
      ...x, ...(main ? { url: main.url } : {}),
      addrs: x.addrs?.map(a => { const moved = moves.find(m => !m.addr.main && m.addr.id === a.id); return moved ? { ...a, url: moved.url } : a; }),
    };
  });
  saveHosts(list);
}

let followingEntry = false;
function followMoves(host: HostEntry, moves: EntryMove[]): true {
  // The page is leaving for the new address: the address checks still running must not send it elsewhere.
  followingEntry = true;
  connLog(t(`Following the address URL to ${moves.map(m => m.url).join(', ')}; the page reloads`, `跟随入口改用 ${moves.map(m => m.url).join('、')}，页面重新加载`), 'ok');
  // Saving the new address is what reloads a phone's page (the shell watches the host list), so it waits too.
  reloadWhenIdle(() => { saveMoves(host.id, moves); reopen(); }, t('The server address changed.\nRefresh to reconnect.', '服务器地址已变化。\n刷新后重新连接。'));
  return true;
}

/** For a host this page does not have open (the switcher, notifications), none of whose addresses answered:
 * asks its entries where it is now and saves an address the host proves itself at. True when one moved. */
export async function followHostEntries(host: HostEntry): Promise<boolean> {
  if (host.id === currentHost?.id || !host.token) return false;
  const addrs = hostAddresses(host);
  if (!addrs.some(a => a.entry)) return false;
  resetConnections();
  const moves = (await askEntries(host, addrs)).moves.filter(m => m.ok);
  if (moves.length) saveMoves(host.id, moves);
  return moves.length > 0;
}

/** An automatic move reloads the page: at once when nothing is being typed; otherwise a toast offers
 * the refresh (the keyboard would close and the text could be lost) and the page follows once the box is empty. */
function reopenWhenIdle(message: string) {
  reloadWhenIdle(() => reopen(), message);
}

/** Reloads on host id (this one by default) without the session route: it belongs to
 * the old host. replaceState fires no hashchange, so the old host's page does not record
 * an empty selection on its way out. On a phone this page may be one of those kept in the background: reloading
 * itself (its address changed) must not bring it to the front. */
export function reopen(id = currentHost?.id, hash = '') {
  if (MOBILE) {
    if (id && id === currentHost?.id && !hash) mobileBridge()?.reload(id);
    else mobileBridge()?.select(id || '', true, hash);
    return;
  }
  if (DESKTOP && id && (!DESKTOP_TAB || id !== currentHost?.id)) {
    void import('@/platform/desktopTabs').then(({ requestDesktopHost }) => requestDesktopHost(id, hash));
    return;
  }
  leaving = true;
  history.replaceState(null, '', hostURL(id) + hash);
  location.reload();
}

/** Opens or activates a desktop server tab. In browsers, reload this page to
 * discard the previous host's state. Also remembers the default for new pages. */
export function switchHost(id: string, hash = '') {
  const list = loadHosts();
  if (!list.hosts.some(x => x.id === id)) return;
  const recent = MOBILE ? recentHostIds(list, id) : undefined;
  saveHosts({ ...list, current: id, recent });
  if (MOBILE) { mobileBridge()?.select(id, false, hash); return; }
  if (DESKTOP) {
    void import('@/platform/desktopTabs').then(({ requestDesktopHost }) => requestDesktopHost(id));
    return;
  }
  reopen(id);
}

function recentHostIds(list: HostList, next: string): string[] {
  return [...new Set([next, list.current, ...(list.recent ?? [])])].filter(Boolean);
}

/** Forgets a host and everything this page stored for it. */
export function removeHost(id: string) {
  const list = loadHosts();
  const hosts = list.hosts.filter(x => x.id !== id);
  const current = list.current === id ? hosts[0]?.id || '' : list.current;
  saveHosts({ hosts, current, recent: list.recent?.filter(previous => previous !== id) });
  dropKeys(key => key.endsWith(`@${id}`));
  if (currentHost?.id === id) reopen(current || undefined);
}

/** Forgets every host and everything this page stored (tokens, drafts, tabs, its own
 * settings), and opens the page empty: leaving no trace on a shared device. */
export function forgetAllHosts() {
  dropKeys(ownKey);
  if (MOBILE) { saveHosts({ hosts: [], current: '' }); mobileBridge()?.select(''); return; }
  leaving = true;
  history.replaceState(null, '', location.pathname);
  location.reload();
}

/** The access token: the current host's record here, the browser's storage on a host's own page. */
export function loadToken(): string {
  if (STANDALONE) return currentHost?.token || '';
  try { return localStorage.getItem('cc-token') || sessionStorage.getItem('cc-token') || ''; } catch { return ''; }
}
export function saveToken(token: string) {
  if (STANDALONE) { if (currentHost) currentHost.token = token; updateCurrentHost({ token }); return; }
  try { localStorage.setItem('cc-token', token); sessionStorage.removeItem('cc-token'); } catch { /* storage unavailable: signed in for this page only */ }
}
export function clearToken() {
  if (STANDALONE) { if (currentHost) currentHost.token = ''; updateCurrentHost({ token: '' }); return; }
  try { localStorage.removeItem('cc-token'); sessionStorage.removeItem('cc-token'); } catch { /* storage unavailable */ }
}

// ---- Checking hosts other than the open one (the switcher, the add/edit form) ----

export type Ping = { online: boolean; running: number; waiting: number };

/** Checks a host with its saved token: reachable, and how many sessions run or wait. Of a host that is
 * not open, every address is tried, the one used last first. */
export async function pingHost(host: HostEntry, signal?: AbortSignal, followed = false): Promise<Ping> {
  for (const base of host.id === currentHost?.id ? [apiBase] : hostUrls(host)) {
    try {
      if (!(await tokenAllowed(base, host.token))) continue;
      const response = await fetch(`${base}/api/sessions`, { headers: { Authorization: `Bearer ${host.token}`, 'X-CC-Lang': lang }, cache: 'no-store', credentials: 'omit', signal });
      if (!response.ok) return { online: response.status !== 401 && response.status < 500, running: 0, waiting: 0 };
      const items: { status?: string }[] = await response.json();
      return { online: true, running: items.filter(x => x.status === 'running').length, waiting: items.filter(x => x.status === 'waiting').length };
    } catch { /* this address did not answer: the next one */ }
  }
  // None answered: a host found through an entry may have moved (a tunnel's port changed) while it was not open.
  if (!followed && !signal?.aborted && await followHostEntries(host)) {
    const moved = loadHosts().hosts.find(x => x.id === host.id);
    if (moved) return pingHost(moved, signal, true);
  }
  return { online: false, running: 0, waiting: 0 };
}

/** What a host runs to let this page in: it applies at once (cc-remote --allow-origin
 * does the same for a host started by hand). */
export const allowCommand = () => `cc-remote service config --allow-origin ${location.origin}`;

/** Why a host could not be reached from this page, in words the user can act on. A host
 * that does not allow this page fails the preflight: that looks like no answer at all. */
export function connectError(status?: number, cause?: unknown): string {
  if (cause instanceof ProofError) return cause.message;
  if (status === 401) return t('The access token is not valid for this host', '访问令牌与这个宿主不符');
  if (status) return t(`The host answered with an error (${status})`, `宿主返回错误（${status}）`);
  if (!STANDALONE) return t('Cannot reach the host. Check that it is running and try again.', '无法连接宿主。请确认宿主正在运行，然后重试。');
  if (NATIVE) {
    const detail = typeof cause === 'object' && cause && 'message' in cause ? String(cause.message) : typeof cause === 'string' ? cause : '';
    return detail
      ? t(`Could not reach the host: ${detail}`, `无法连接宿主：${detail}`)
      : t('Cannot reach the host. Check its address and that it is reachable from this device.', '无法连接宿主。请检查地址，并确认宿主正在运行且本设备可以访问。');
  }
  return t(`Cannot reach the host. Check the address, that it is served over HTTPS (this page is ${location.protocol.replace(':', '')}), and that the host allows this page (on the host: ${allowCommand()})`, `无法连接宿主。请检查地址、宿主是否通过 HTTPS 提供（本页为 ${location.protocol.replace(':', '')}），以及宿主是否允许本页面（在宿主上运行：${allowCommand()}）`);
}

/** Asks a host for /api/info with token: its name and colour, or why it refused. */
/** Whether a cc-remote host answers at url, without sending it a token (testing an address not trusted yet). */
export const probeWithoutToken = (url: string) => probeAddress(url, '', { timeout: 10_000 });

/** How long the check of a host being added, edited or tested may take. */
const CHECK_MS = 15_000;

/** unreachable: nothing answered (or a proxy said the host is down), as opposed to an answer that refused: a wrong
 * token, another device at the address. Only the first may pass for now, when saving. */
export async function checkHost(base: string, token: string): Promise<{ ok: true; name?: string; color?: string; icon?: string } | { ok: false; status?: number; cause?: unknown; unreachable?: boolean }> {
  let response: Response;
  const proof = needsProof(base) ? (await verifier.verify(base, token)).status : 'ok';
  if (proof !== 'ok') return { ok: false, cause: refusal(proof), unreachable: proof === 'down' };
  try { response = await fetch(`${base}/api/info`, { headers: { Authorization: `Bearer ${token}`, 'X-CC-Lang': lang }, cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(CHECK_MS) }); }
  catch (cause) { return { ok: false, cause, unreachable: true }; }
  if (!response.ok) return { ok: false, status: response.status, unreachable: [502, 503, 504].includes(response.status) };
  try {
    const info: { name?: string; color?: string; icon?: string } = await response.json();
    return { ok: true, name: info.name, color: info.color, icon: info.icon };
  } catch { return { ok: false, status: response.status }; }
}

// ---- The list as a store, for the switcher ----

export interface HostSummary {
  id: string;
  name: string;
  /** The address shown (the entry for an indirect host). */
  url: string;
  color: string;
  icon?: string;
  /** The saved record; absent for the mock's demo hosts. */
  entry?: HostEntry;
  /** Last ping: null = not yet known. */
  ping: Ping | null;
}

interface HostsState {
  hosts: HostSummary[];
  currentId: string;
  set(patch: Partial<Pick<HostsState, 'hosts' | 'currentId'>>): void;
}

export const useHosts = create<HostsState>()(set => ({
  hosts: [],
  currentId: '',
  set: patch => set(patch),
}));

const summary = (host: HostEntry, ping: Ping | null): HostSummary => ({
  id: host.id, name: shownName(host), url: host.entry || host.url, color: shownColor(host), icon: shownIcon(host), entry: host, ping,
});

/** Mirrors the saved list into the store, keeping the pings already known. */
function syncStore() {
  if (!STANDALONE) return;
  const old = new Map(useHosts.getState().hosts.map(h => [h.id, h.ping]));
  useHosts.getState().set({ hosts: loadHosts().hosts.map(h => summary(h, old.get(h.id) ?? null)), currentId: currentHost?.id || '' });
}
if (STANDALONE && browser) {
  syncStore();
  if (MOBILE) window.addEventListener('mobile-hosts', syncStore);
  // Another tab added, edited or removed a host.
  window.addEventListener('storage', e => { if (e.key === KEY) syncStore(); });
}

/** Pings every saved host and records the result in the store. */
export function pingAll(signal: AbortSignal) {
  for (const host of loadHosts().hosts) {
    void pingHost(host, signal).then(ping => {
      if (signal.aborted) return;
      useHosts.getState().set({ hosts: useHosts.getState().hosts.map(h => (h.id === host.id ? { ...h, ping } : h)) });
    });
  }
}
