// Links that only make sense on the host or inside its network. A phone or
// another computer cannot follow them, so the page opens them through the host.

const LOOPBACK = /^(localhost|\[?::1\]?|127(?:\.\d{1,3}){3}|0\.0\.0\.0)$/i;

const ipv4 = (host: string): number[] | undefined => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  const parts = m?.slice(1).map(Number);
  return parts && parts.every(n => n <= 255) ? parts : undefined;
};

export const isLoopbackHost = (hostname: string): boolean => LOOPBACK.test(hostname);

/** Whether a host name or address is not reachable from the public internet: loopback, private, link-local, shared (CGNAT), `.local`/`.lan`/`.internal`/`.home.arpa` or a single-label name. */
export function isNetworkLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (isLoopbackHost(host)) return true;
  const v4 = ipv4(host);
  if (v4) {
    const [a, b] = v4;
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  if (host.includes(':')) return /^(fe80|fc|fd)/.test(host); // link-local and unique-local IPv6
  return !host.includes('.') || /\.(local|lan|internal|home\.arpa)$/.test(host);
}

/**
 * Whether opening `link` from a page served by `pageHost` needs the host's help.
 * A page that is itself on the host's machine (loopback) can follow the link directly.
 */
export function needsHostProxy(link: string, pageHost: string): boolean {
  let url: URL;
  try { url = new URL(link); } catch { return false; }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return false;
  if (!isNetworkLocalHost(url.hostname)) return false;
  return !isLoopbackHost(pageHost.replace(/^\[|\]$/g, ''));
}
