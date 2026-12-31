// Saving host files through one-time links: the browser downloads them without the access token, whatever
// their size or type. The Android app saves them itself (platform/mobileDownloads.ts).
import type { Backend } from '@/backend/backend';
import type { FileScope } from '@/backend/types';
import { basename } from '@/domain/filePaths';
import { currentHost } from '@/lib/hosts';
import { mobileBridge } from '@/platform/mobileBridge';

export async function downloadFile(backend: Backend, sessionId: string, path: string, base?: string[], scope?: FileScope) {
  const link = await backend.fileLink(sessionId, path, base, scope);
  const name = link.name || basename(path);
  const bridge = mobileBridge();
  if (bridge && currentHost) bridge.download({ url: link.url, name, hostId: currentHost.id, request: link.request ?? '' });
  else saveUrl(link.url, name);
}

/** Lets the browser save a URL as a download. */
export function saveUrl(url: string, name: string) {
  const a = document.createElement('a');
  a.href = url; a.download = name; a.rel = 'noopener';
  document.body.append(a); a.click(); a.remove();
}
