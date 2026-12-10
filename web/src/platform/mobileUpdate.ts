import { invoke } from '@tauri-apps/api/core';
import { create } from 'zustand';

export interface MobileUpdateStatus {
  phase: 'idle' | 'available' | 'downloading' | 'ready' | 'installer' | 'error';
  currentVersion: string;
  versionName?: string;
  downloaded: number;
  total: number;
  installAllowed: boolean;
  fileName?: string;
  error?: string;
}
const autoCheckKey = 'cc-mobile-auto-check-updates';
const lastCheckKey = 'cc-mobile-update-check';

function autoCheckEnabled() {
  try { return localStorage.getItem(autoCheckKey) !== '0'; } catch { return true; }
}

export const useMobileUpdate = create<{ status?: MobileUpdateStatus; busy: boolean; error: string; autoCheck: boolean }>(() => ({
  busy: false, error: '', autoCheck: autoCheckEnabled(),
}));

export function setMobileAutoUpdateCheck(autoCheck: boolean) {
  useMobileUpdate.setState({ autoCheck });
  try { localStorage.setItem(autoCheckKey, autoCheck ? '1' : '0'); } catch { /* still applies this run */ }
}

let active = false;
let installAfterDownload = false;
// 用户被带去系统授权页后，回到前台且已授权时自动继续安装。
let installAfterAuthorize = false;
export async function mobileUpdateAction(action: 'status' | 'check' | 'download' | 'install' | 'authorize' | 'downloads') {
  if (active) return;
  active = true;
  useMobileUpdate.setState({ busy: true, error: '' });
  try {
    const status = await invoke<MobileUpdateStatus>(`plugin:mobile|${action}`);
    useMobileUpdate.setState({ status });
    if (action === 'check' && (status.phase === 'idle' || status.phase === 'available')) {
      try { localStorage.setItem(lastCheckKey, String(Date.now())); } catch { /* no storage */ }
    }
    if (action === 'install' || action === 'authorize') installAfterAuthorize = !status.installAllowed;
    if (action === 'download' && status.phase === 'downloading') installAfterDownload = true;
    if (action === 'status' && status.phase === 'error') installAfterDownload = false;
  }
  catch (error) { useMobileUpdate.setState({ error: String(error) }); }
  finally { active = false; useMobileUpdate.setState({ busy: false }); }
  if (installAfterDownload && !document.hidden && useMobileUpdate.getState().status?.phase === 'ready') {
    installAfterDownload = false;
    await mobileUpdateAction('install');
  }
}

export function subscribeMobileUpdates() {
  let disposed = false;
  let lastAttempt = 0;
  const check = async () => {
    if (document.hidden || Date.now() - lastAttempt < 60_000) return;
    lastAttempt = Date.now();
    await mobileUpdateAction('status');
    if (installAfterAuthorize) {
      const current = useMobileUpdate.getState().status;
      if (current?.installAllowed && (current.phase === 'ready' || current.phase === 'installer')) {
        installAfterAuthorize = false;
        await mobileUpdateAction('install');
        return;
      }
    }
    let last = 0;
    try { last = Number(localStorage.getItem(lastCheckKey)); } catch { /* no storage */ }
    const { autoCheck, busy, status } = useMobileUpdate.getState();
    if (!disposed && !document.hidden && autoCheck && !busy && !['downloading', 'ready', 'installer'].includes(status?.phase || '') && Date.now() - last > 24 * 60 * 60_000) {
      await mobileUpdateAction('check');
    }
  };
  const resume = () => { lastAttempt = 0; void check(); };
  const initial = window.setTimeout(check, 0);
  const timer = window.setInterval(() => {
    if (!document.hidden && useMobileUpdate.getState().status?.phase === 'downloading') void mobileUpdateAction('status');
  }, 1500);
  document.addEventListener('visibilitychange', resume);
  return () => { disposed = true; clearTimeout(initial); clearInterval(timer); document.removeEventListener('visibilitychange', resume); };
}
