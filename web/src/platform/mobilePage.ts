import { parseHash, select, useApp, type Surface } from '@/store/app';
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
  const settings = ['claude', 'codex', 'agy', 'suppliers', 'defaults', 'oauth', 'host', 'browser', 'computer', 'about'];
  if (saved.surface?.type === 'settings' && saved.surface.section && !settings.includes(saved.surface.section)) saved.surface = null;
  useApp.setState({ sidebarTab: saved.sidebarTab, historyProvider: saved.historyProvider, surface: saved.surface as Surface });
  window.dispatchEvent(new HashChangeEvent('hashchange'));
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
  window.addEventListener('hashchange', () => window.parent.dispatchEvent(new Event('mobile-host-route')));
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', flush);
  const scrollKey = (element: Element) => {
    if (element.hasAttribute('data-mobile-scroll')) return `${location.hash}:${useApp.getState().surface?.type || ''}:${element.getAttribute('data-mobile-scroll')}`;
    return '';
  };
  const pendingScroll = new Map(Object.entries(saved.scroll));
  document.addEventListener('touchmove', event => {
    if (event.target instanceof Element) {
      const scroller = event.target.closest('[data-mobile-scroll]');
      if (scroller) pendingScroll.delete(scrollKey(scroller));
    }
  }, { capture: true, passive: true });
  document.addEventListener('scroll', event => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const id = scrollKey(target);
    if (id && !pendingScroll.has(id)) {
      delete saved.scroll[id];
      saved.scroll[id] = target.scrollTop;
      changed();
    }
  }, true);
  // Restore after asynchronous transcript/status content arrives, without fighting user scroll.
  const restoreScroll = () => {
    for (const element of document.querySelectorAll<HTMLElement>('[data-mobile-scroll]')) {
      const id = scrollKey(element);
      const value = pendingScroll.get(id);
      if (value !== undefined && element.clientHeight > 0 && element.scrollHeight - element.clientHeight >= value) {
        pendingScroll.delete(id);
        element.scrollTop = value;
      }
    }
  };
  const observer = new MutationObserver(restoreScroll);
  observer.observe(document.body, { subtree: true, childList: true });
  document.addEventListener('visibilitychange', restoreScroll);
  window.__CC_MOBILE_FLUSH__ = flush;
  window.__CC_MOBILE_OPEN_ROUTE__ = hash => {
    const selection = parseHash(hash);
    if (selection) select(selection);
  };
  window.parent.dispatchEvent(new CustomEvent('mobile-host-ready', { detail: currentHost?.id }));
  window.__CC_MOBILE_BACK__ = () => {
    if (overlayHistory().dismiss()) return true;
    if (useApp.getState().drawerOpen) { useApp.getState().set({ drawerOpen: false }); return true; }
    flush();
    return false;
  };
}
