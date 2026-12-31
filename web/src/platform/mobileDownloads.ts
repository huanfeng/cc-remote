// Host files saved on the phone by the app itself (mobile/src-tauri/src/downloads.rs). The shell
// owns the list: host pages come and go, downloads go on. A page only hands over a link (mobileBridge).
import { invoke } from '@tauri-apps/api/core';
import { create } from 'zustand';
import { toast } from '@/components/ui/toast';
import { downloadFailure } from '@/domain/downloadFailure';
import { hostUrls, loadHosts, tokenAllowed } from '@/lib/hosts';
import { lang, t } from '@/lib/i18n';
import { mobileBridge, type MobileDownload } from './mobileBridge';

export interface DownloadItem {
  id: number; name: string; hostId: string; request: string;
  received: number; total: number; state: 'running' | 'done' | 'failed' | 'canceled'; error: string; started: number;
}
export interface DownloadFolder { custom: boolean; name: string; available: boolean }

export const useMobileDownloads = create<{ items: DownloadItem[]; folder?: DownloadFolder }>(() => ({ items: [] }));

const openPanel = () => window.dispatchEvent(new Event('mobile-open-downloads'));
const warn = (message: string) => toast(message, { variant: 'warning', durationMs: 6000, actionLabel: t('Downloads', '下载管理'), onAction: openPanel });

let timer = 0;
let revision = 0;
/** Reads the list, says what ended since the last look, and looks again while something runs. */
async function refresh() {
  const current = ++revision;
  window.clearTimeout(timer);
  const items = await invoke<DownloadItem[]>('downloads_list').catch(() => undefined);
  if (current !== revision || !items) return;
  const before = new Map(useMobileDownloads.getState().items.map(item => [item.id, item.state]));
  useMobileDownloads.setState({ items });
  for (const item of items) {
    if (before.get(item.id) !== 'running' || item.state === 'running' || item.state === 'canceled') continue;
    const dedupeKey = `download-${item.id}`;
    if (item.state === 'done') toast(t(`Saved ${item.name}`, `已保存 ${item.name}`), { variant: 'success', durationMs: 8000, dedupeKey, actionLabel: t('Open', '打开'), onAction: () => void openDownload(item.id) });
    else toast(`${item.name}: ${downloadFailure(item.error, t)}`, { variant: 'warning', durationMs: 8000, dedupeKey, actionLabel: t('Downloads', '下载管理'), onAction: openPanel });
  }
  if (items.some(item => item.state === 'running')) timer = window.setTimeout(() => void refresh(), 700);
}

async function start(file: MobileDownload, replaces?: number) {
  try {
    const item = await invoke<DownloadItem>('downloads_start', { start: { ...file, replaces } });
    // Known as running before the next look, so one that ends at once is still reported.
    useMobileDownloads.setState(({ items }) => ({ items: [item, ...items.filter(old => old.id !== replaces)] }));
    toast(t(`Downloading ${item.name}`, `正在下载 ${item.name}`), { variant: 'info', dedupeKey: `download-${item.id}`, actionLabel: t('Show', '查看'), onAction: openPanel });
    await refresh();
  } catch (error) {
    warn(String(error).includes('folder-unavailable')
      ? t('The download folder is not available any more. Choose another one.', '下载目录已不可用，请重新选择。')
      : t(`Could not save the file: ${String(error)}`, `无法保存文件：${String(error)}`));
    void downloadFolder();
  }
}

/** Asks the host for a new link to the same file and downloads it again. */
export async function retryDownload(item: DownloadItem) {
  const host = loadHosts().hosts.find(entry => entry.id === item.hostId);
  const bridge = mobileBridge();
  if (!host || !bridge) { warn(t('This host is no longer saved on this device.', '此设备上已没有这个宿主。')); return; }
  for (const url of hostUrls(host)) {
    try {
      if (!(await tokenAllowed(url, host.token))) continue;
      const response = await bridge.fetch(url + item.request, {
        method: 'POST', headers: { Authorization: `Bearer ${host.token}`, 'X-CC-Lang': lang }, cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(10_000),
      }, 'downloads');
      const reply = await response.json().catch(() => ({})) as { url?: string; name?: string; error?: string };
      if (!response.ok || !reply.url) { warn(reply.error || `HTTP ${response.status}`); return; }
      await start({ url: url + reply.url, name: reply.name || item.name, hostId: item.hostId, request: item.request }, item.id);
      return;
    } catch { /* the next address */ }
  }
  warn(t('Could not reach the host.', '无法连接宿主。'));
}

export async function openDownload(id: number, share = false) {
  try { await invoke('downloads_open', { id, share }); }
  catch (error) {
    const code = String(error);
    toast(code.includes('no-app') ? t('No app on this phone opens this kind of file. Try sharing it.', '手机上没有能打开此类文件的应用，可以试试分享。')
      : code.includes('missing') ? t('The file is gone: it was moved or deleted.', '文件已被移动或删除。')
      : t(`Could not open the file: ${code}`, `无法打开文件：${code}`), { variant: 'warning' });
  }
}

export async function cancelDownload(id: number) { await invoke('downloads_cancel', { id }); await refresh(); }
/** Takes one entry (or all that ended) off the list; the saved files stay. */
export async function forgetDownload(id?: number) { await invoke('downloads_forget', { id: id ?? null }); await refresh(); }

export async function downloadFolder(action?: 'pick' | 'reset') {
  try { useMobileDownloads.setState({ folder: await invoke<DownloadFolder>('downloads_folder', { action: action ?? null }) }); }
  catch (error) {
    if (action) toast(t(`Could not change the folder: ${String(error)}`, `无法更改目录：${String(error)}`), { variant: 'warning' });
  }
}

export function subscribeMobileDownloads() {
  const receive = (event: Event) => void start((event as CustomEvent<MobileDownload>).detail);
  window.addEventListener('mobile-download', receive);
  void refresh();
  return () => { window.removeEventListener('mobile-download', receive); window.clearTimeout(timer); revision++; };
}
