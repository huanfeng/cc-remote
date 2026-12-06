import { useApp, select, type Surface } from '@/store/app';
import { currentHost, hostKey, loadHosts } from '@/lib/hosts';
import { readMobileSnapshot } from '@/domain/mobileWorkspace';
import { overlayHistory, installLocalOverlayHistory } from '@/lib/overlayHistory';
import { MOBILE_HOST } from './runtime';

export function installMobilePage() {
  if (!MOBILE_HOST) return;
  installLocalOverlayHistory();
  const key = hostKey('cc-mobile-page');
  let lastWritten = localStorage.getItem(key);
  let saved = readMobileSnapshot(lastWritten);
  if (!location.hash && saved.hash) history.replaceState(null, '', location.pathname + location.search + saved.hash);
  const settings = ['claude', 'codex', 'suppliers', 'defaults', 'oauth', 'host', 'browser', 'computer', 'about'];
  if (saved.surface?.type === 'settings' && saved.surface.section && !settings.includes(saved.surface.section)) saved.surface = null;
  useApp.setState({ sidebarTab: saved.sidebarTab, historyProvider: saved.historyProvider, surface: saved.surface as Surface });
  window.dispatchEvent(new HashChangeEvent('hashchange'));
  const routes = [location.hash || '#/'];
  window.addEventListener('hashchange', () => { if (routes.at(-1) !== location.hash) routes.push(location.hash); });
  let timer = 0;
  const flush = () => {
    clearTimeout(timer);
    const hostId = currentHost?.id;
    if (!hostId || !loadHosts().hosts.some(host => host.id === hostId)) return;
    const state = useApp.getState();
    saved = readMobileSnapshot(JSON.stringify({ ...saved, hash: location.hash, surface: state.surface, sidebarTab: state.sidebarTab, historyProvider: state.historyProvider }));
    const value = JSON.stringify(saved);
    if (value === lastWritten) return;
    try { localStorage.setItem(key, value); lastWritten = value; } catch { /* A full store must not break navigation. */ }
  };
  const changed = () => { clearTimeout(timer); timer = window.setTimeout(flush, 150); };
  useApp.subscribe((state, previous) => {
    if (state.surface !== previous.surface || state.sidebarTab !== previous.sidebarTab || state.historyProvider !== previous.historyProvider) changed();
  });
  window.addEventListener('hashchange', changed);
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', flush);
  const scrollKey = (element: Element) => {
    if (element.hasAttribute('data-mobile-scroll')) return `${location.hash}:${useApp.getState().surface?.type || ''}:${element.getAttribute('data-mobile-scroll')}`;
    return '';
  };
  document.addEventListener('scroll', event => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const id = scrollKey(target);
    if (id) { saved.scroll[id] = target.scrollTop; changed(); }
  }, true);
  // Restore after asynchronous transcript/status content arrives, without fighting user scroll.
  const restored = new WeakSet<Element>();
  const originalScroll = { ...saved.scroll };
  const observer = new MutationObserver(() => {
    for (const element of document.querySelectorAll<HTMLElement>('[data-mobile-scroll]')) {
      const value = originalScroll[scrollKey(element)];
      if (!restored.has(element) && value !== undefined && element.scrollHeight - element.clientHeight >= value) { element.scrollTop = value; restored.add(element); }
    }
  });
  observer.observe(document.body, { subtree: true, childList: true });
  window.__CC_MOBILE_FLUSH__ = flush;
  window.__CC_MOBILE_BACK__ = () => {
    if (overlayHistory().dismiss()) return true;
    if (useApp.getState().drawerOpen) { useApp.getState().set({ drawerOpen: false }); return true; }
    if (routes.length > 1) {
      routes.pop(); history.replaceState(null, '', location.pathname + location.search + routes.at(-1));
      window.dispatchEvent(new HashChangeEvent('hashchange')); return true;
    }
    if (useApp.getState().selection) { select(null); return true; }
    return false;
  };
}
