const prefix = 'cc-remote#';
const type = 'cc-remote-host';
export const HOST_CONNECTION_CONFIG_LIMIT = 64 * 1024;

export interface HostConnectionConfig {
  via: 'direct' | 'text';
  url: string;
  lan?: string;
  alias?: string;
  tint?: string;
  emblem?: string;
  token?: string;
}

export function serializeHostConnectionConfig(config: HostConnectionConfig, format: 'json' | 'text', includeToken = false): string {
  const { via, url, lan, alias, tint, emblem, token } = config;
  const data = { type, version: 1, via, url, lan, alias, tint, emblem, token: includeToken ? token || undefined : undefined };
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
  for (const key of ['alias', 'tint', 'emblem', 'token'] as const) {
    const value = data[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) throw invalid();
    config[key] = value;
  }
  if ((config.alias?.length ?? 0) > 40 || (config.tint && !/^#[0-9a-f]{6}$/i.test(config.tint))) throw invalid();
  return config;
}
