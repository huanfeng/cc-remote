import { MAIN_ID, candidates, type HostAddr, type StoredAddr } from './hostRoute.ts';

const prefix = 'cc-remote#';
const type = 'cc-remote-host';
export const HOST_CONNECTION_CONFIG_LIMIT = 64 * 1024;

/** One address of the host, in the order to prefer them: the main one (the `url` above, reached as its `via` says)
 * has no address of its own. Another is reached as its own `via` says (direct when absent): `url` is the address
 * itself, or with `via: "text"` the entry URL whose plain-text answer is the address. */
export interface HostConnectionAddr { url?: string; via?: 'direct' | 'text'; label?: string; main?: boolean }
export const MAX_ADDRS = 8;
export const MAX_LABEL = 20;

export interface HostConnectionConfig {
  via: 'direct' | 'text';
  url: string;
  /** The first of `addrs` that is not the main one, for older versions that only know one home-network address. */
  lan?: string;
  addrs?: HostConnectionAddr[];
  alias?: string;
  tint?: string;
  emblem?: string;
  token?: string;
}

export function serializeHostConnectionConfig(config: HostConnectionConfig, format: 'json' | 'text', includeToken = false): string {
  const { via, url, lan, addrs, alias, tint, emblem, token } = config;
  const data = { type, version: 1, via, url, lan, addrs, alias, tint, emblem, token: includeToken ? token || undefined : undefined };
  if (format === 'json') return JSON.stringify(data, null, 2) + '\n';
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  const base64 = btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''));
  return prefix + base64.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

const invalid = () => new Error('Invalid host connection configuration');

function address(value: unknown): string {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\s\\]/.test(value)) throw invalid();
  const url = new URL(value);
  if (!url.hostname || url.username || url.password) throw invalid();
  return value;
}

export function parseHostConnectionConfig(input: string): HostConnectionConfig {
  if (input.length > HOST_CONNECTION_CONFIG_LIMIT) throw invalid();
  let json = input.trim();
  if (json.startsWith(prefix)) {
    const payload = json.slice(prefix.length);
    if (!/^[\w-]+$/.test(payload)) throw invalid();
    const bytes = Uint8Array.from(atob(payload.replaceAll('-', '+').replaceAll('_', '/')), ch => ch.charCodeAt(0));
    json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }
  const data = JSON.parse(json);
  if (!data || data.type !== type || data.version !== 1 || (data.via !== 'direct' && data.via !== 'text')) throw invalid();
  const config: HostConnectionConfig = { via: data.via, url: address(data.url) };
  if (data.lan !== undefined) config.lan = address(data.lan);
  if (data.addrs !== undefined) {
    if (!Array.isArray(data.addrs) || data.addrs.length > MAX_ADDRS) throw invalid();
    config.addrs = data.addrs.map((item: unknown): HostConnectionAddr => {
      if (!item || typeof item !== 'object') throw invalid();
      const { url: place, label, main, via } = item as Record<string, unknown>;
      if (via !== undefined && via !== 'direct' && via !== 'text') throw invalid();
      if (label !== undefined && (typeof label !== 'string' || label.length > MAX_LABEL || /[\u0000-\u001f\u007f]/.test(label))) throw invalid();
      const named = label ? { label: label as string } : {};
      return main === true ? { main: true, ...named } : { url: address(place), ...(via === 'text' ? { via: 'text' as const } : {}), ...named };
    });
  }
  for (const key of ['alias', 'tint', 'emblem', 'token'] as const) {
    const value = data[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) throw invalid();
    config[key] = value;
  }
  if ((config.alias?.length ?? 0) > 40 || (config.tint && !/^#[0-9a-f]{6}$/i.test(config.tint))) throw invalid();
  return config;
}

/** What a saved host exports of its addresses: nothing for a host with only its main one. */
export function exportedAddrs(host: { url: string; addrs?: StoredAddr[]; lan?: string }): Pick<HostConnectionConfig, 'addrs' | 'lan'> {
  const list = candidates(host);
  if (list.length < 2) return {};
  return {
    // Older versions know one direct home-network address; a found address would go stale there.
    lan: list.find(a => !a.main && !a.entry)?.url,
    addrs: list.map(a => (a.main ? { main: true, ...(a.label ? { label: a.label } : {}) }
      : { url: a.entry ?? a.url, ...(a.entry ? { via: 'text' as const } : {}), ...(a.label ? { label: a.label } : {}) })),
  };
}

/** The addresses an imported configuration stands for, main one included (the others get ids from newId). */
export function importedAddrs(config: HostConnectionConfig, newId: () => string): HostAddr[] {
  const items: HostConnectionAddr[] = config.addrs ?? (config.lan ? [{ url: config.lan }, { main: true }] : [{ main: true }]);
  const list = items.map((item): HostAddr => (item.main
    ? { id: MAIN_ID, label: item.label ?? '', url: config.via === 'text' ? '' : config.url, main: true, ...(config.via === 'text' ? { entry: config.url } : {}) }
    : item.via === 'text'
      // Found when the configuration is saved: until then there is only the entry.
      ? { id: newId(), label: item.label ?? '', url: '', main: false, entry: item.url ?? '' }
      : { id: newId(), label: item.label ?? '', url: item.url ?? '', main: false }));
  if (!list.some(a => a.main)) list.push({ id: MAIN_ID, label: '', url: config.via === 'text' ? '' : config.url, main: true, ...(config.via === 'text' ? { entry: config.url } : {}) });
  return list;
}
