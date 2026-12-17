// Choosing among a host's addresses (home network, VPN, tunnel ...). Pure: it gets what the
// probes found and says where to go, so the timing cases (a flapping VPN) can be tested
// without a network.
//
// The ranking is the order the user gave. The rules that keep it steady:
//  - sticky: a working address is not left for a better one that only just answered;
//  - leaving takes evidence: a failed address is probed again, and it is `down` only after
//    FAIL_LIMIT answers in a row are missing;
//  - going back up takes evidence too: UPGRADE_OK probes in a row, and not while the page
//    has been moving between addresses (each move within FLAP_WINDOW makes the wait longer);
//  - except from an address that has not answered once on this page: there is nothing to keep.

/** An address as saved: the main one stands for the host's own `url` (which a text entry may move). Any other
 * may also be found through a text entry (`entry`, a URL whose plain-text answer is the address): its `url` is
 * then the address last found, asked again when it stops answering. */
export interface StoredAddr { id: string; label?: string; url: string; main?: boolean; entry?: string }
export interface HostAddr { id: string; label: string; url: string; main: boolean; entry?: string }

export const MAIN_ID = 'main';
export const FAIL_LIMIT = 2;
export const UPGRADE_OK = 3;
export const FLAP_WINDOW = 10 * 60_000;
export const FLAP_LIMIT = 3;
export const MAX_HOLD = 30 * 60_000;

/** The addresses of a host in the order to prefer them. A host saved before addresses were a list has
 * an optional home-network one, which was always preferred. The main address is always among them. */
export function candidates(host: { url: string; addrs?: StoredAddr[]; lan?: string; entry?: string }): HostAddr[] {
  const saved: StoredAddr[] = host.addrs ?? (host.lan ? [{ id: 'lan', url: host.lan }] : []);
  const seen = new Set<string>();
  const list: HostAddr[] = [];
  for (const a of saved) {
    const main = !!a.main;
    const url = main ? host.url : a.url;
    if (!url || seen.has(url) || seen.has('#' + a.id)) continue;
    seen.add(url); seen.add('#' + a.id);
    const entry = main ? host.entry : a.entry;
    list.push({ id: main ? MAIN_ID : a.id, label: a.label ?? '', url, main, ...(entry ? { entry } : {}) });
  }
  if (!list.some(a => a.main)) {
    if (seen.has(host.url)) { // the main address was also typed as an extra one: that entry is the main one
      const same = list.find(a => a.url === host.url)!;
      same.main = true; same.id = MAIN_ID;
    } else list.push({ id: MAIN_ID, label: '', url: host.url, main: true, ...(host.entry ? { entry: host.entry } : {}) });
  }
  return list;
}

/** What to save of an edited list: the main address by position only, the rest as typed. */
export function storedAddrs(list: HostAddr[]): StoredAddr[] | undefined {
  if (list.length === 1 && list[0].main && !list[0].label) return undefined;
  return list.map(a => (a.main ? { id: MAIN_ID, main: true, url: '', ...(a.label ? { label: a.label } : {}) } : { id: a.id, url: a.url, ...(a.entry ? { entry: a.entry } : {}), ...(a.label ? { label: a.label } : {}) }));
}

/** The urls in `after` that `before` did not have: where a saved token would newly be sent. */
export const addedUrls = (before: HostAddr[], after: HostAddr[]) => after.filter(a => !before.some(b => b.url === a.url)).map(a => a.url);

// ---- A manual choice ----

/** The user fixed an address. force: nothing else is used, even when it does not answer. Otherwise it only
 * goes first. until: when it lapses; net: it lapses when the network changes. Neither: until removed. */
export interface Pin { addr: string; force: boolean; until?: number; net?: boolean }
export type PinDuration = 'hour' | 'network' | 'forever';

export function makePin(addr: string, force: boolean, duration: PinDuration, now: number): Pin {
  return { addr, force, ...(duration === 'hour' ? { until: now + 3_600_000 } : duration === 'network' ? { net: true } : {}) };
}

/** The pin if it is still in force and names an address that exists. */
export function livePin(pin: Pin | undefined, list: HostAddr[], now: number): Pin | undefined {
  if (!pin || !list.some(a => a.id === pin.addr)) return undefined;
  return pin.until !== undefined && now >= pin.until ? undefined : pin;
}

export function parsePin(text: string): Pin | undefined {
  try {
    const v = JSON.parse(text);
    if (!v || typeof v.addr !== 'string') return undefined;
    return { addr: v.addr, force: v.force === true, ...(typeof v.until === 'number' ? { until: v.until } : {}), ...(v.net === true ? { net: true } : {}) };
  } catch { return undefined; }
}

/** The order to try addresses in: a pin first, then as ranked. */
export function ranked(list: HostAddr[], pin?: Pin): HostAddr[] {
  const first = pin && list.find(a => a.id === pin.addr);
  return first ? [first, ...list.filter(a => a !== first)] : list;
}

// ---- What the probes found ----

export type Status = 'ok' | 'down' | 'mismatch' | 'old';
/** ok, fail: answers and misses in a row; seen: it answered at least once on this page. */
export interface Health { ok: number; fail: number; status?: Status; ms?: number; at?: number; seen?: boolean }
export interface RouteState { health: Record<string, Health>; moves: number[] }

export const newState = (moves: number[] = []): RouteState => ({ health: {}, moves });

export function record(state: RouteState, id: string, result: { status: Status; ms?: number }, now: number): RouteState {
  const was = state.health[id] ?? { ok: 0, fail: 0 };
  const next: Health = result.status === 'ok'
    ? { ok: was.ok + 1, fail: 0, status: 'ok', ms: result.ms, at: now, seen: true }
    : { ok: 0, fail: was.fail + 1, status: result.status, at: now, ...(was.seen ? { seen: true } : {}) };
  return { ...state, health: { ...state.health, [id]: next } };
}

/** The page moved to another address. */
export const moved = (state: RouteState, now: number): RouteState => ({ ...state, moves: [...state.moves, now].filter(t => now - t < MAX_HOLD).slice(-20) });

export type Standing = 'up' | 'down' | 'unknown';
export function standing(h: Health | undefined): Standing {
  if (!h) return 'unknown';
  if (h.status === 'mismatch' || h.status === 'old') return 'down'; // another probe will not change that
  if (h.ok > 0) return 'up';
  return h.fail >= FAIL_LIMIT ? 'down' : 'unknown';
}

/** How long after the last move a return to a better address has to wait. */
export function upgradeHold(moves: number[], now: number): number {
  const recent = moves.filter(t => now - t < FLAP_WINDOW);
  if (recent.length < FLAP_LIMIT) return 0;
  return Math.min(MAX_HOLD, 60_000 * 2 ** (recent.length - FLAP_LIMIT + 1));
}

export interface Decision { to: string; reason: 'pinned' | 'down' | 'better' }

export function decide(input: { list: HostAddr[]; current: string; state: RouteState; pin?: Pin; now: number }): Decision | undefined {
  const { list, current, state, now } = input;
  const pin = livePin(input.pin, list, now);
  if (pin?.force) return pin.addr === current ? undefined : { to: pin.addr, reason: 'pinned' };
  const order = ranked(list, pin);
  const at = (id: string) => standing(state.health[id]);
  const here = order.find(a => a.id === current);
  if (pin && pin.addr !== current && at(pin.addr) === 'up') return { to: pin.addr, reason: 'pinned' };
  if (!here || at(here.id) === 'down') {
    const best = order.find(a => a.id !== current && at(a.id) === 'up');
    return best ? { to: best.id, reason: 'down' } : undefined;
  }
  // The page opened on an address that has not answered once (the tunnel used last time, out of reach at home):
  // there is nothing to stay for. One miss is enough to take an address ranked above it that answers.
  const mine = state.health[here.id];
  if (mine && !mine.seen && mine.fail > 0) {
    const above = order.slice(0, order.indexOf(here)).find(a => at(a.id) === 'up');
    if (above) return { to: above.id, reason: 'better' };
  }
  const better = order.slice(0, order.indexOf(here)).find(a => at(a.id) === 'up' && state.health[a.id].ok >= UPGRADE_OK);
  if (!better) return undefined;
  const last = Math.max(0, ...state.moves);
  return now - last >= upgradeHold(state.moves, now) ? { to: better.id, reason: 'better' } : undefined;
}
