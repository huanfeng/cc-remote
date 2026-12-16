// Plain TypeScript with no imports: node --test loads it.
// Whether an address is on the local network as Android 17 counts it (private, link-local and unique-local
// ranges, mDNS names): an app targeting Android 17 needs ACCESS_LOCAL_NETWORK to reach one, and without it a
// connection just times out. A single-label name resolves through the local network too.

function ipv4(host: string): number[] | undefined {
  const parts = host.split('.');
  if (parts.length !== 4 || !parts.every(p => /^\d{1,3}$/.test(p) && Number(p) <= 255)) return undefined;
  return parts.map(Number);
}

export function isLocalNetworkHost(url: string): boolean {
  let host: string;
  try { host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, ''); } catch { return false; }
  const v4 = ipv4(host);
  if (v4) {
    const [a, b] = v4;
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (host.includes(':')) return /^f[cd]/.test(host) || /^fe[89ab]/.test(host); // fc00::/7, fe80::/10
  if (host === 'localhost') return false; // this device: not the network
  return host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.home.arpa') || !host.includes('.');
}
