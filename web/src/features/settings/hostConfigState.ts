import type { HostProxy } from '../../backend/types.ts';

/** One address covers HTTPS and HTTP unless the variables really differ. */
export interface ProxyDraft extends HostProxy { separate: boolean }

export function proxyDraft(p: HostProxy): ProxyDraft {
  return { https: p.https, http: p.http, all: p.all, no: p.no, separate: p.https !== p.http || !!p.all };
}

export function proxyValues(d: ProxyDraft): HostProxy {
  const https = d.https.trim(), no = d.no.trim();
  return d.separate ? { https, http: d.http.trim(), all: d.all.trim(), no } : { https, http: https, all: '', no };
}

export function proxyChanged(d: ProxyDraft, saved: HostProxy): boolean {
  const v = proxyValues(d);
  return v.https !== saved.https || v.http !== saved.http || v.all !== saved.all || v.no !== saved.no;
}

export const proxyActive = (p: HostProxy) => !!(p.https || p.http || p.all);

/** Claude Code itself cannot use a SOCKS proxy; the host's own requests can. */
export const usesSocks = (p: HostProxy) => [p.https, p.http, p.all].some(v => /^socks/i.test(v.trim()));

/** Lines or commas, without duplicates. */
export function originList(text: string): string[] {
  return [...new Set(text.split(/[\s,，]+/).map(v => v.trim().replace(/\/+$/, '')).filter(Boolean))];
}

/** These decide who may do what on the host, so only the host machine changes them. */
export const envNameLocked = (name: string) => /^cc_remote_/i.test(name);

/** Why the host would refuse to set this variable here. */
export function envNameProblem(name: string): 'host' | 'proxy' | 'invalid' | undefined {
  if (envNameLocked(name)) return 'host';
  if (/^(https?|all|no)_proxy$/i.test(name)) return 'proxy';
  return /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) ? undefined : 'invalid';
}
