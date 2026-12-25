import type { HostListener } from '../../backend/types.ts';

/** lan: every private IPv4 address, followed automatically; all4 / all6: 0.0.0.0 / ::. */
export type ListenMode = 'local' | 'lan' | 'pick' | 'all4' | 'all6';
export interface ListenDraft { port: string; mode: ListenMode; picked: string[] }

const bare = (host: string) => host.toLowerCase().replace(/^\[|\]$/g, '');
export const isLoopback = (host: string) => /^127\./.test(host) || bare(host) === '::1' || host.toLowerCase() === 'localhost';
const isIPv4 = (host: string) => /^\d+(\.\d+){3}$/.test(host);
const isIP = (host: string) => isIPv4(host) || host.includes(':');
const isPrivateIPv4 = (host: string) => isIPv4(host) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);

export function listenDraft(v: HostListener): ListenDraft {
  const others = v.hosts.filter(h => !isLoopback(h));
  const mode: ListenMode = others.includes('::') ? 'all6' : others.includes('0.0.0.0') ? 'all4'
    : !others.length ? 'local' : others.length === 1 && others[0] === 'lan' ? 'lan' : 'pick';
  return { port: String(v.port), mode, picked: mode === 'pick' ? others : [] };
}

/** What to listen on besides this machine, which the host always adds. */
export function listenHosts(d: ListenDraft): string[] {
  return d.mode === 'local' ? [] : d.mode === 'lan' ? ['lan'] : d.mode === 'all4' ? ['0.0.0.0'] : d.mode === 'all6' ? ['::'] : d.picked;
}

export function listenPort(d: ListenDraft): number | undefined {
  const port = /^\d{1,5}$/.test(d.port.trim()) ? Number(d.port) : 0;
  return port >= 1 && port <= 65535 ? port : undefined;
}

export function listenChanged(d: ListenDraft, saved: HostListener): boolean {
  const key = (hosts: string[]) => [...hosts].sort().join();
  return d.port.trim() !== String(saved.port) || key(listenHosts(d)) !== key(listenHosts(listenDraft(saved)));
}

/** Reachable from beyond private networks: the host asks for confirmation too. */
export function listenExposed(d: ListenDraft, v: HostListener): boolean {
  return listenHosts(d).some(h => h === '0.0.0.0' || h === '::' || v.addresses.some(a => a.ip === h && a.kind === 'public')
    || h !== 'lan' && !v.addresses.some(a => a.ip === h));
}

/**
 * What the change does to the connection of a page that reaches the host at url:
 * same, moved (to `url`), lost (that address is no longer listened on), or relayed
 * (a proxy or tunnel stands between and has to be pointed at the new port).
 */
export function listenImpact(url: string, d: ListenDraft, saved: HostListener): { kind: 'same' | 'lost' | 'relayed' } | { kind: 'moved'; url: string } {
  const at = new URL(url);
  const port = listenPort(d);
  const portMoves = port !== saved.activePort;
  const direct = at.protocol === 'http:' && Number(at.port || 80) === saved.activePort;
  if (!direct) return { kind: portMoves ? 'relayed' : 'same' };
  const host = bare(at.hostname), hosts = listenHosts(d);
  const reached = isLoopback(host) || hosts.includes('::') || hosts.includes(host)
    || (isIP(host) ? isIPv4(host) && hosts.includes('0.0.0.0') || isPrivateIPv4(host) && hosts.includes('lan') : hosts.length > 0);
  if (!reached) return { kind: 'lost' };
  if (!portMoves) return { kind: 'same' };
  at.port = String(port);
  return { kind: 'moved', url: at.origin + at.pathname.replace(/\/+$/, '') };
}
