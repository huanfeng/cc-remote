// Saving host files through one-time links: the browser (or, in the app, the system browser) downloads
// them without the access token, whatever their size or type.
import type { Backend } from '@/backend/backend';
import type { FileScope } from '@/backend/types';
import { basename } from '@/domain/filePaths';

export async function downloadFile(backend: Backend, sessionId: string, path: string, base?: string[], scope?: FileScope) {
  const link = await backend.fileLink(sessionId, path, base, scope);
  saveUrl(link.url, link.name || basename(path));
}

/** Lets the browser save a URL as a download. */
export function saveUrl(url: string, name: string) {
  const a = document.createElement('a');
  a.href = url; a.download = name; a.rel = 'noopener';
  document.body.append(a); a.click(); a.remove();
}
