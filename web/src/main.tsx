// First: lib/hosts.ts reads the desktop bridge when it loads.
import { NATIVE, MOBILE, MOBILE_HOST } from './platform/runtime';
import { installMobileBridge } from './platform/mobileBridge';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/index.css';
import { reloadWhenIdle } from './lib/reloadPrompt';
import { t } from './lib/i18n';


// Another site must not frame the page to have its buttons (approvals) clicked.
// The host's CSP says so too, but a static site serving the standalone build may
// send no headers.
const framed = (() => { try { return window.top !== window.self; } catch { return true; } })();

async function boot() {
  // Only app-created, same-origin local workspace documents may be framed.
  const workspace = MOBILE_HOST && window.parent !== window && (() => {
    try { return window.parent.location.origin === location.origin && !!window.parent.__CC_MOBILE__ && window.frameElement?.tagName === 'IFRAME'; } catch { return false; }
  })();
  if (framed && !workspace) { document.body.textContent = 'CC Remote cannot run inside a frame.'; return; }
  await installMobileBridge();
  if (MOBILE && !MOBILE_HOST) { const { installLocalOverlayHistory } = await import('./lib/overlayHistory'); installLocalOverlayHistory(); }
  const { App } = await import('./App');
  if (workspace) { const { installMobilePage } = await import('./platform/mobilePage'); installMobilePage(); }
  createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
}
void boot().catch(error => { document.body.textContent = `启动失败，请重试：${String(error)}`; });

// After the host is updated, a page opened earlier still references the old
// build's lazy chunks, which are gone (404). Reload once to pick up the new
// build; the flag stops a reload loop if the chunk is missing for another reason.
window.addEventListener('vite:preloadError', event => {
  try {
    const last = Number(sessionStorage.getItem('ccn-chunk-reload') || 0);
    if (Date.now() - last < 30_000) return;
    sessionStorage.setItem('ccn-chunk-reload', String(Date.now()));
  } catch {
    // Storage is blocked (a sandboxed page, say): nothing would remember the reload, so a chunk
    // that keeps failing would reload the page forever. Leave the failure to show.
    return;
  }
  event.preventDefault();
  // Not while something typed is still unsent: a toast offers the refresh instead.
  reloadWhenIdle(() => location.reload(), t('A new version is available.\nRefresh to update.', '有新版本。\n刷新后更新。'));
});

// The service worker caches the app's own assets and shows notifications on
// Android (no Notification constructor there). Relative to the page: the
// standalone build may live under a sub-path.
// The desktop app has its files on disk already.
if (!framed && !NATIVE && import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => { /* unsupported or blocked */ });
}
