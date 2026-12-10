export type ConversationLink =
  | { kind: 'web' | 'session' | 'heading' | 'file'; value: string; open: boolean }
  | { kind: 'unsupported' };

/** A portable link points to the host-served Web app and does not carry browser-local state. */
export function sessionPermalink(base: string, hash: string): string | undefined {
  try {
    const url = new URL(base);
    if (!/^https?:$/.test(url.protocol) || url.hostname === 'tauri.localhost' || url.username || url.password) return;
    url.search = '';
    url.hash = hash;
    return url.href;
  } catch { return undefined; }
}

export function isSessionHash(hash: string): boolean {
  const match = /^#\/(?:s|native|native-codex|native-agy)\/([^/?#]+)$/.exec(hash);
  if (!match) return false;
  try { return !!decodeURIComponent(match[1]); } catch { return false; }
}

function isDesktopApp(url: URL): boolean {
  return (url.protocol === 'tauri:' && url.host === 'localhost' || /^https?:$/.test(url.protocol) && url.host === 'tauri.localhost')
    && ['', '/', '/index.html'].includes(url.pathname);
}

export function desktopSessionHash(href: string): string | undefined {
  try {
    const url = new URL(href);
    if (!url.username && !url.password && isDesktopApp(url) && isSessionHash(url.hash)) return url.hash;
  } catch { /* Not an absolute desktop link. */ }
}

export function conversationLink(href: string, file: string | undefined, page: string, host: string): ConversationLink {
  if (file) return { kind: 'file', value: file, open: true };
  if (!href) return { kind: 'unsupported' };

  if (href.startsWith('#')) {
    if (isSessionHash(href)) {
      const value = sessionPermalink(host, href);
      return value ? { kind: 'session', value, open: true } : { kind: 'unsupported' };
    }
    return { kind: 'heading', value: href, open: href.length > 1 };
  }

  try {
    const app = new URL(page);
    const url = new URL(href, /^\/\//.test(href) && host ? host : page);
    const localApp = url.protocol === app.protocol && url.host === app.host && url.pathname === app.pathname;
    const desktopApp = isDesktopApp(url);
    if (url.username || url.password) return { kind: 'unsupported' };
    if (localApp || desktopApp) {
      if (isSessionHash(url.hash)) {
        const value = sessionPermalink(host, url.hash);
        return value ? { kind: 'session', value, open: true } : { kind: 'unsupported' };
      }
      if (desktopApp || !/^https?:$/.test(url.protocol)) return { kind: 'unsupported' };
    }
    if (/^(https?|mailto):$/.test(url.protocol)) return { kind: 'web', value: url.href, open: true };
  } catch { /* Invalid or unsupported link. */ }
  return { kind: 'unsupported' };
}

export function markdownLink(label: string, destination: string): string {
  const escapedLabel = label.trim().replace(/\s*\r?\n\s*/g, ' ').replace(/[\\[\]]/g, '\\$&');
  const escapedTarget = destination.replace(/[\\<>\r\n]/g, char => encodeURIComponent(char));
  return `[${escapedLabel || escapedTarget}](<${escapedTarget}>)`;
}
