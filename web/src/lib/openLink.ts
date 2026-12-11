import type { Backend } from '@/backend/backend';
import { toast } from '@/components/ui/toast';
import { apiBase } from '@/lib/hosts';

/**
 * direct: as written (the default: only the user knows whether this device can reach the address);
 * proxy: through the host (the page is sandboxed);
 * trusted: through the host without the sandbox, so the site may keep cookies and storage.
 * A link goes through the host only when the user picks it from the link's menu.
 */
export type LinkMode = 'direct' | 'proxy' | 'trusted';

const direct = (link: string) => { window.open(link, '_blank', 'noopener,noreferrer'); };

export async function openLink(backend: Backend, link: string, mode: LinkMode = 'direct'): Promise<void> {
  const proxied = mode === 'proxy' || mode === 'trusted';
  if (!proxied || !backend.createProxyLink) { direct(link); return; }
  // Opened before the request: a window opened after an await is taken for a pop-up and blocked.
  const tab = window.open('about:blank', '_blank');
  try {
    const { path } = await backend.createProxyLink(link, mode === 'trusted');
    const address = new URL(path, apiBase || location.origin).href;
    if (tab) { tab.opener = null; tab.location.href = address; } else window.open(address, '_blank', 'noopener,noreferrer');
  } catch (err) {
    tab?.close();
    toast(err instanceof Error ? err.message : String(err), { variant: 'warning' });
  }
}
