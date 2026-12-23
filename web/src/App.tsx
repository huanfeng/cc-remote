// Picks the backend and gates the app on being signed in. `?mock` (dev server,
// or a build with VITE_MOCK=1) runs the in-memory demo host. Otherwise the page
// talks to a real host: the one that served it (same origin), or the current
// host of the standalone page / desktop app. The token comes from storage;
// a 401 at any time signs the page out (connection.ts).
import { useEffect, useState } from 'react';
import { MOBILE, MOBILE_HOST, NATIVE } from '@/platform/runtime';
import { MobileSocket } from '@/platform/mobileBridge';
import { MobileWorkspace } from '@/app/MobileWorkspace';
import { Tooltip as TooltipPrimitive } from 'radix-ui';
import { WifiOff } from 'lucide-react';
import { BackendContext, type Backend } from '@/backend/backend';
import { BackendError } from '@/backend/errors';
import { HttpBackend } from '@/backend/http/httpBackend';
import { deletedHere, leaveSelection, useApp } from '@/store/app';
import { missingSelection } from '@/domain/missingSelection';
import { useCompletionRead } from '@/store/completionRead';
import { releaseMissing, releaseSessionCache, releaseTranscriptWatches } from '@/store/transcripts';
import { ProofError, STANDALONE, apiBase, connectError, currentHost, hostAddresses, hostFetch, hostKey, relocateHost, useHosts } from '@/lib/hosts';
import { isLocalNetworkHost } from '@/domain/localNetwork';
import { ensureLocalNetwork, recheckLocalNetwork } from '@/platform/mobileLocalNetwork';
import { applyIdentity } from '@/lib/identity';
import { useApplyTheme } from '@/lib/theme';
import { useIsMobile } from '@/lib/hooks';
import { lang, t } from '@/lib/i18n';
import { connLog, connStep, nextAttempt } from '@/lib/connectionLog';
import { trackVisualViewport } from '@/domain/viewport';
import { toast } from '@/components/ui/toast';
import { DesktopShell } from '@/app/DesktopShell';
import { MobileShell } from '@/app/MobileShell';
import { VoiceRoot } from '@/features/voice/VoiceRoot';
import { Surfaces } from '@/features/dialogs/Surfaces';
import { ProjectShellWorkspace } from '@/features/projectShell/ProjectShellWorkspace';
import { useGlobalShortcuts } from '@/app/shortcuts';
import { useDrafts } from '@/features/composer/drafts';
import { useRequestDrafts } from '@/features/requests/drafts';
import { syncDraftStore } from '@/lib/draftSync';
import { useConnection } from '@/features/auth/connection';
import { ConnectingScreen, LoginScreen } from '@/features/auth/LoginScreen';
import { PlainHttpBanner } from '@/features/auth/PlainHttpBanner';
import { StandaloneHome } from '@/features/standalone/StandaloneHome';
import { DESKTOP, DESKTOP_TAB, DesktopSocket } from '@/platform/desktop';
import { installDesktopTabNavigation } from '@/platform/desktopTabs';
import { DesktopWorkspace } from '@/app/DesktopWorkspace';
import { installUsageHistoryNavigation } from '@/platform/usageHistory';
import { isUsageHistory } from '@/domain/usageHistoryRoute';
import { DesktopAboutDialog, DesktopUpdateNotice } from '@/features/settings/DesktopUpdate';

const env = import.meta.env;
const mockMode = (env.DEV || env.VITE_MOCK === '1') && typeof location !== 'undefined' && new URLSearchParams(location.search).has('mock');

const RETRY_MS = 10_000;
/** How long the first check may take before the host is assumed to have moved and its addresses are asked. */
const SLOW_INFO_MS = 4_000;

export function App() {
  useApplyTheme();
  useEffect(() => trackVisualViewport(), []);
  useEffect(() => (DESKTOP && !DESKTOP_TAB) || (MOBILE && !MOBILE_HOST) ? undefined : scopeDraftsToHost(), []);
  useEffect(() => { installUsageHistoryNavigation(); }, []);
  useEffect(() => installDesktopTabNavigation(), []);
  if (MOBILE && !MOBILE_HOST) return <MobileWorkspace />;
  if (DESKTOP && !DESKTOP_TAB) return <DesktopWorkspace />;
  return <><DesktopUpdateNotice /><DesktopAboutDialog />{mockMode ? <MockApp /> : <HostApp />}</>;
}

/** The demo: MockBackend and its saved-host list, loaded on demand so builds without the flag leave them out. */
function MockApp() {
  const [backend, setBackend] = useState<Backend>();
  useEffect(() => {
    let live = true;
    void Promise.all([import('@/backend/mock/mockBackend'), import('@/backend/mock/fixtures')]).then(([m, f]) => {
      if (!live) return;
      useHosts.getState().set({ hosts: f.demoHosts, currentId: f.demoHosts[0].id });
      setBackend(new m.MockBackend());
    });
    return () => { live = false; };
  }, []);
  return backend ? <Connected backend={backend} /> : null;
}

function HostApp() {
  const token = useConnection(s => s.token);
  const phase = useConnection(s => s.phase);
  const error = useConnection(s => s.error);
  const attempt = useConnection(s => s.attempt);
  const [backend, setBackend] = useState<HttpBackend>();

  // One backend per token: a new sign-in starts from nothing cached.
  useEffect(() => {
    if (!token) { setBackend(undefined); return; }
    const b = new HttpBackend({
      baseUrl: apiBase, token, lang, onUnauthorized: () => useConnection.getState().unauthorized(),
      // Over plain http away from this machine, the host proves it holds the token before the token is sent.
      // Uploads go through that fetch too: an XMLHttpRequest would not be held back.
      ...(hostFetch ? { fetch: hostFetch, XMLHttpRequest: null } : {}),
      // Native clients reach hosts through Rust for HTTP, terminal sockets and uploads.
      ...(NATIVE ? { WebSocket: MOBILE ? MobileSocket : DesktopSocket, XMLHttpRequest: null } : {}),
    });
    setBackend(b);
    return () => b.dispose();
  }, [token]);

  // Android 17 keeps the app off the local network until allowed: a LAN address of this host asks for it as the
  // page opens, and coming back (from the app's settings) checks again. Allowed just now: connect at once.
  useEffect(() => {
    if (!MOBILE_HOST || !currentHost) return;
    const lan = hostAddresses(currentHost).map(a => a.url).find(isLocalNetworkHost);
    if (!lan) return;
    const allowed = (now: boolean) => { if (now) useConnection.getState().retry(); };
    void ensureLocalNetwork(lan).then(allowed);
    const back = () => { if (!document.hidden) void recheckLocalNetwork().then(allowed); };
    document.addEventListener('visibilitychange', back);
    return () => document.removeEventListener('visibilitychange', back);
  }, []);

  // Checks the token with /api/info. A host that does not answer (restarting, a
  // tunnel moving) is tried again every 10 s; a refused token is not.
  useEffect(() => {
    if (!backend) return;
    let live = true;
    let timer = 0;
    // A host that is slow to answer may have moved (a tunnel's port changed): the addresses and entries are asked
    // alongside, rather than after the 15 s the check may take. What an entry refused is shown if the check fails.
    let refusedEarly = '';
    const tryNo = nextAttempt();
    const started = Date.now();
    const checked = connStep(t(`Try ${tryNo}: ask ${apiBase || 'this host'} for /api/info`, `第 ${tryNo} 次连接：向 ${apiBase || '本页宿主'} 请求 /api/info`));
    const slow = STANDALONE ? window.setTimeout(() => {
      connLog(t(`No answer after ${SLOW_INFO_MS / 1000} s: looking for a working address alongside`, `${SLOW_INFO_MS / 1000} 秒无应答，同时开始查找可用地址`), 'warn');
      void relocateHost().then(moved => { if (typeof moved === 'string') refusedEarly = moved; });
    }, SLOW_INFO_MS) : 0;
    backend.info().then(info => {
      window.clearTimeout(slow);
      checked(t(`connected, ${Date.now() - started} ms`, `已连接，${Date.now() - started} ms`), 'ok');
      if (!live) return;
      useApp.getState().setInfo(info);
      useConnection.getState().connected();
    }, (e: unknown) => {
      window.clearTimeout(slow);
      const status = e instanceof BackendError ? e.status : 0;
      const reason = e instanceof Error ? e.message : String(e);
      checked(t(`failed after ${Date.now() - started} ms: ${reason}`, `${Date.now() - started} ms 后失败：${reason}`), 'error');
      if (!live) return;
      if (status === 401) { useConnection.getState().unauthorized(); return; }
      // No answer, or a proxy in front of the host saying it is down: both pass, so try again.
      const unreachable = !status || status === 502 || status === 503 || status === 504;
      const show = (message: string) => useConnection.getState().failed(message, unreachable);
      show(e instanceof ProofError ? e.message : unreachable && !NATIVE ? connectError() : e instanceof Error ? e.message : connectError(status || undefined, e));
      if (!unreachable) return;
      // A host found through an entry may have moved (a tunnel's port changed), or the LAN address
      // may have stopped answering: ask again; the page reopens there when it moved.
      if (STANDALONE) void relocateHost().then(moved => { const refused = typeof moved === 'string' ? moved : refusedEarly; if (live && refused) show(refused); });
      connLog(t(`Trying again in ${RETRY_MS / 1000} s`, `${RETRY_MS / 1000} 秒后重试`));
      timer = window.setTimeout(() => useConnection.getState().retry(), RETRY_MS);
    });
    const retryOnResume = () => {
      if (timer && !document.hidden && window.__CC_MOBILE_ACTIVE__ !== false) {
        window.clearTimeout(timer);
        timer = 0;
        connLog(t('Back in view or online again: trying now', '回到前台或网络恢复，立即重试'));
        useConnection.getState().retry();
      }
    };
    if (MOBILE_HOST) {
      window.addEventListener('online', retryOnResume);
      document.addEventListener('visibilitychange', retryOnResume);
    }
    return () => {
      live = false;
      window.clearTimeout(timer);
      window.clearTimeout(slow);
      if (MOBILE_HOST) {
        window.removeEventListener('online', retryOnResume);
        document.removeEventListener('visibilitychange', retryOnResume);
      }
    };
  }, [backend, attempt]);

  if (phase === 'ready' && backend) return <Connected backend={backend} />;
  if (STANDALONE) return <StandaloneHome />;
  if (phase === 'connecting' && !error) return <ConnectingScreen />;
  return <LoginScreen />;
}

/** The app proper, against a backend that answered. */
function Connected({ backend }: { backend: Backend }) {
  const info = useApp(s => s.info);
  // The session list poll failed: shown until the next poll answers.
  const offline = useConnection(s => s.offline);

  useEffect(() => {
    const openHistory = () => { if (isUsageHistory(location.hash)) useApp.getState().open({ type: 'status' }); };
    openHistory();
    window.addEventListener('hashchange', openHistory);
    return () => window.removeEventListener('hashchange', openHistory);
  }, [backend]);

  useEffect(() => {
    let live = true;
    useConnection.setState({ offline: '' });
    if (!useApp.getState().info) {
      backend.info()
        .then(i => { if (live) useApp.getState().setInfo(i); })
        .catch(e => { if (live) toast(t(`Could not reach the host: ${e instanceof Error ? e.message : e}`, `无法连接宿主：${e instanceof Error ? e.message : e}`)); });
    }
    const stop = backend.watchSessions(s => {
      useCompletionRead.getState().observe(s);
      // Retry confirmed views saved before a disconnect or reload.
      if (backend.markCompletionRead) {
        const { records } = useCompletionRead.getState();
        for (const session of s) {
          if (typeof session.completionReadAt === 'string' && session.completedAt &&
              session.completionReadAt !== session.completedAt && records[hostKey(session.id)]?.confirmedAt === session.completedAt) {
            backend.markCompletionRead(session.id, session.completedAt);
          }
        }
      }
      const before = useApp.getState();
      const gone = missingSelection(before.selection, before.sessionsLoaded ? before.sessions : undefined, s);
      useApp.getState().setSessions(s);
      // The session on screen is gone: back to the list, where everything can be reached (a phone has no other way out).
      if (gone) {
        leaveSelection();
        // Deleted from its own dialog here: that was the point, nothing to tell.
        if (!(before.selection?.kind === 'session' && deletedHere.has(before.selection.id))) toast(gone === 'stale'
          ? t('The session open last time no longer exists. Back to the session list.', '上次打开的会话已不存在，已返回会话列表。')
          : t('This session was deleted. Back to the session list.', '当前会话已被删除，已返回会话列表。'));
      }
      if (useConnection.getState().offline) connLog(t('The session list answers again', '会话列表恢复'), 'ok');
      useConnection.setState({ offline: '' });
      // Sessions gone from the host (deleted here or elsewhere) release their cache and draft.
      releaseMissing(new Set(s.map(x => x.id)));
      const selection = useApp.getState().selection;
      for (const session of s) {
        if (session.archived && (selection?.kind !== 'session' || selection.id !== session.id)) {
          releaseSessionCache(session.id);
        }
      }
    }, e => {
      if (!live) return;
      if (!useConnection.getState().offline) connLog(t(`The session list stopped answering: ${e.message}`, `会话列表请求失败：${e.message}`), 'error');
      useConnection.setState({ offline: e.status || NATIVE ? e.message : connectError() });
      // The list stopped answering: on the standalone page the host may have moved (LAN, tunnel port).
      if (!STANDALONE || e.status) return;
      void relocateHost().then(moved => { if (live && typeof moved === 'string') toast(moved); });
    });
    const stopSelection = useApp.subscribe(({ selection, sessions }, previous) => {
      const last = previous.selection;
      if (last?.kind === 'session' && (selection?.kind !== 'session' || selection.id !== last.id) &&
          sessions.some(session => session.id === last.id && session.archived)) {
        releaseSessionCache(last.id);
      }
    });
    return () => { live = false; stop(); stopSelection(); releaseTranscriptWatches(backend); };
  }, [backend]);

  // The host's name, colour and icon: tab title, favicon, --host-color.
  useEffect(() => {
    if (info?.name && info.color) applyIdentity({ name: info.name, color: info.color, icon: info.icon || '' });
  }, [info?.name, info?.color, info?.icon]);

  return (
    <BackendContext.Provider value={backend}>
      <TooltipPrimitive.Provider delayDuration={400} skipDelayDuration={200}>
        <div className="flex h-full min-h-0 flex-col">
          <PlainHttpBanner />
          {offline && (
            <div role="status" className="flex shrink-0 items-center gap-2 border-b border-border/60 bg-destructive-surface px-3 py-1.5 text-ui-sm text-destructive-surface-foreground">
              <WifiOff className="size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate" title={offline}>{offline}</span>
              <span className="shrink-0 text-ui-xs opacity-80">{t('Retrying…', '正在重试…')}</span>
            </div>
          )}
          <div className="min-h-0 flex-1"><Shell /></div>
        </div>
      </TooltipPrimitive.Provider>
    </BackendContext.Provider>
  );
}

function Shell() {
  const mobile = useIsMobile();
  useGlobalShortcuts();
  return (
    <ProjectShellWorkspace mobile={mobile}>
      {mobile ? <MobileShell /> : <DesktopShell />}
      <Surfaces />
      <VoiceRoot mobile={mobile} />
    </ProjectShellWorkspace>
  );
}

/**
 * Composer and request-card drafts per host (a standalone page's hosts never see
 * each other's), kept in step with the page's other tabs, removals included.
 */
function scopeDraftsToHost() {
  const stops = [syncDraftStore(useDrafts, hostKey('ccn-drafts')), syncDraftStore(useRequestDrafts, hostKey('ccn-request-drafts'))];
  return () => { for (const stop of stops) stop(); };
}
