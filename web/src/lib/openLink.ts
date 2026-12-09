import type { Backend } from '@/backend/backend';
import { toast } from '@/components/ui/toast';
import { needsHostProxy } from '@/domain/hostLinks';
import { apiBase } from '@/lib/hosts';

/**
 * auto: through the host when the link only the host can reach and this page is elsewhere;
 * proxy: always through the host (the page is sandboxed);
 * trusted: through the host without the sandbox, so the site may keep cookies and storage;
 * direct: as written.
 */
export type LinkMode = 'auto' | 'proxy' | 'trusted' | 'direct';

const pageHost = () => {
  try { return new URL(apiBase || location.href).hostname; } catch { return location.hostname; }
};

/** Whether a link would go through the host in auto mode. */
export const opensThroughHost = (link: string) => needsHostProxy(link, pageHost());

const direct = (link: string) => { window.open(link, '_blank', 'noopener,noreferrer'); };

export async function openLink(backend: Backend, link: string, mode: LinkMode = 'auto'): Promise<void> {
  const proxied = mode === 'proxy' || mode === 'trusted' || (mode === 'auto' && opensThroughHost(link));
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
