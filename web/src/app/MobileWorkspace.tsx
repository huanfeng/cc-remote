import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, LogOut, Pencil, Plus, Settings } from 'lucide-react';
import { HostRowMenu } from '@/features/standalone/HostRowMenu';
import { forgetAllHosts, loadHosts, moveHost, removeHost, shownAddress, shownColor, shownIcon, shownName, switchHost, type HostEntry } from '@/lib/hosts';
import { residentHosts } from '@/domain/mobileWorkspace';
import { HostFormDialog } from '@/features/standalone/HostForm';
import { HideAddressesButton, useHiddenAddresses } from '@/features/standalone/parts';
import { ConfirmDialog } from '@/features/dialogs/common';
import { SurfaceShell } from '@/features/dialogs/SurfaceShell';
import { MobileAppSettings } from '@/features/settings/MobileAppSettings';
import { HostGlyph } from '@/features/settings/parts';
import { Button } from '@/components/ui/button';
import { MobileDownloads } from '@/features/files/MobileDownloads';
import { subscribeMobileDownloads } from '@/platform/mobileDownloads';
import { subscribeMobileUpdates, useMobileUpdate } from '@/platform/mobileUpdate';
import { dismissMobileNotification, subscribeMobileNotifications } from '@/platform/mobileNotifications';
import { parseHash, selectionHash } from '@/store/app';
import { t } from '@/lib/i18n';

/** What a host's page read when it opened: its page is reloaded when the user (or a moved address) changes any of it. */
const signatureOf = (h: HostEntry) => JSON.stringify([h.url, h.token, h.addrs, h.lan, h.alias, h.tint, h.emblem]);

export function MobileWorkspace() {
  const [list, setList] = useState(loadHosts);
  const [active, setActive] = useState(() => list.hosts.find(h => h.id === list.current)?.id || list.hosts[0]?.id || '');
  const [resident, setResident] = useState(() => active ? [active] : []);
  const [revisions, setRevisions] = useState<Record<string, number>>({});
  const [form, setForm] = useState<{ editing?: HostEntry }>();
  const [panel, setPanel] = useState<'servers' | 'settings' | 'downloads'>();
  const [removing, setRemoving] = useState<HostEntry | 'all'>();
  const [error, setError] = useState('');
  const frames = useRef(new Map<string, HTMLIFrameElement>());
  const pendingRoutes = useRef(new Map<string, string>());
  const visible = useRef({ active, panel, form, removing });
  const lastViewed = useRef<{ hostId: string; sessionId: string } | undefined>(undefined);
  const signatures = useRef(new Map(list.hosts.map(h => [h.id, signatureOf(h)])));
  const updateAvailable = useMobileUpdate(state => state.status?.phase === 'available' || state.status?.phase === 'ready');
  const [hidden, setHidden] = useHiddenAddresses();
  const viewedSession = useCallback(() => {
    const { active: hostId, panel, form, removing } = visible.current;
    if (document.hidden || !hostId || panel || form || removing) return;
    const hash = frames.current.get(hostId)?.contentWindow?.location.hash;
    const selection = hash && parseHash(hash);
    if (selection && selection.kind === 'session') return { hostId, sessionId: selection.id };
  }, []);
  const dismissViewedNotification = useCallback(() => {
    const target = viewedSession();
    const previous = lastViewed.current;
    lastViewed.current = target;
    if (target && (target.hostId !== previous?.hostId || target.sessionId !== previous?.sessionId)) dismissMobileNotification(target);
  }, [viewedSession]);
  useEffect(() => {
    visible.current = { active, panel, form, removing };
    dismissViewedNotification();
  }, [active, panel, form, removing, dismissViewedNotification]);
  useEffect(() => subscribeMobileUpdates(), []);
  useEffect(() => subscribeMobileDownloads(), []);
  useEffect(() => {
    const sync = () => {
      const next = loadHosts();
      for (const host of next.hosts) {
        const signature = signatureOf(host);
        if (signatures.current.has(host.id) && signatures.current.get(host.id) !== signature) {
          frames.current.get(host.id)?.contentWindow?.__CC_MOBILE_FLUSH__?.();
          setRevisions(r => ({ ...r, [host.id]: (r[host.id] || 0) + 1 }));
        }
        signatures.current.set(host.id, signature);
      }
      setList(next);
      setResident(r => r.filter(id => next.hosts.some(h => h.id === id)));
      setActive(id => next.hosts.some(h => h.id === id) ? id : next.current || next.hosts[0]?.id || '');
    };
    const select = (event: Event) => {
      const { id, reload, hash } = (event as CustomEvent<{ id: string; reload: boolean; hash: string }>).detail;
      if (id && !loadHosts().hosts.some(h => h.id === id)) return;
      for (const frame of frames.current.values()) frame.contentWindow?.__CC_MOBILE_FLUSH__?.();
      if (reload) setRevisions(r => ({ ...r, [id]: (r[id] || 0) + 1 }));
      if (hash) {
        const open = frames.current.get(id)?.contentWindow?.__CC_MOBILE_OPEN_ROUTE__;
        if (open && !reload) open(hash);
        else pendingRoutes.current.set(id, hash);
      }
      setActive(id); setForm(undefined); setPanel(undefined); sync();
    };
    // A page asks for this by itself (its host's address changed), also from the background: what is on screen stays.
    const reload = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      const frame = frames.current.get(id);
      if (!frame) return;
      frame.contentWindow?.__CC_MOBILE_FLUSH__?.();
      setRevisions(r => ({ ...r, [id]: (r[id] || 0) + 1 }));
    };
    const failure = (event: Event) => setError(String((event as CustomEvent).detail));
    const openServers = () => setPanel('servers');
    const openAppSettings = () => setPanel('settings');
    const openDownloads = () => setPanel('downloads');
    const openPendingRoute = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      const hash = pendingRoutes.current.get(id);
      const open = frames.current.get(id)?.contentWindow?.__CC_MOBILE_OPEN_ROUTE__;
      if (hash && open) {
        pendingRoutes.current.delete(id);
        open(hash);
      }
      dismissViewedNotification();
    };
    window.addEventListener('mobile-hosts', sync);
    window.addEventListener('mobile-select', select);
    window.addEventListener('mobile-reload', reload);
    window.addEventListener('mobile-error', failure);
    window.addEventListener('mobile-open-servers', openServers);
    window.addEventListener('mobile-open-app-settings', openAppSettings);
    window.addEventListener('mobile-open-downloads', openDownloads);
    window.addEventListener('mobile-host-ready', openPendingRoute);
    return () => {
      window.removeEventListener('mobile-hosts', sync);
      window.removeEventListener('mobile-select', select);
      window.removeEventListener('mobile-reload', reload);
      window.removeEventListener('mobile-error', failure);
      window.removeEventListener('mobile-open-servers', openServers);
      window.removeEventListener('mobile-open-app-settings', openAppSettings);
      window.removeEventListener('mobile-open-downloads', openDownloads);
      window.removeEventListener('mobile-host-ready', openPendingRoute);
    };
  }, [dismissViewedNotification]);
  useEffect(() => {
    const unsubscribe = subscribeMobileNotifications(
      ({ hostId, sessionId }) => switchHost(hostId, selectionHash({ kind: 'session', id: sessionId })),
      ({ hostId, sessionId }) => {
        const target = viewedSession();
        return target?.hostId === hostId && target.sessionId === sessionId;
      },
    );
    window.addEventListener('mobile-host-route', dismissViewedNotification);
    document.addEventListener('visibilitychange', dismissViewedNotification);
    return () => {
      unsubscribe();
      window.removeEventListener('mobile-host-route', dismissViewedNotification);
      document.removeEventListener('visibilitychange', dismissViewedNotification);
    };
  }, [dismissViewedNotification, viewedSession]);
  useEffect(() => {
    setResident(previous => {
      const next = residentHosts(previous, active, new Set(list.hosts.map(h => h.id)));
      for (const id of previous) if (!next.includes(id)) frames.current.get(id)?.contentWindow?.__CC_MOBILE_FLUSH__?.();
      return next;
    });
    for (const [id, frame] of frames.current) if (frame.contentWindow) {
      frame.contentWindow.__CC_MOBILE_ACTIVE__ = id === active && !document.hidden;
      frame.contentDocument?.dispatchEvent(new Event('visibilitychange'));
    }
  }, [active, list]);
  useEffect(() => {
    const visibility = () => {
      for (const [id, frame] of frames.current) if (frame.contentWindow) {
        frame.contentWindow.__CC_MOBILE_FLUSH__?.();
        frame.contentWindow.__CC_MOBILE_ACTIVE__ = id === active && !document.hidden;
        frame.contentDocument?.dispatchEvent(new Event('visibilitychange'));
      }
    };
    document.addEventListener('visibilitychange', visibility);
    return () => document.removeEventListener('visibilitychange', visibility);
  }, [active]);
  useEffect(() => {
    window.__CC_MOBILE_BACK__ = () => {
      if (removing) { setRemoving(undefined); return true; }
      if (form) { setForm(undefined); return true; }
      if (panel) { setPanel(undefined); return true; }
      return frames.current.get(active)?.contentWindow?.__CC_MOBILE_BACK__?.() || false;
    };
    return () => { delete window.__CC_MOBILE_BACK__; };
  }, [active, removing, form, panel]);

  const openForm = (editing?: HostEntry) => { setPanel(undefined); setForm({ editing }); };
  const confirmRemoval = (host: HostEntry | 'all') => { setPanel(undefined); setRemoving(host); };
  const closePanel = (open: boolean) => { if (!open) setPanel(undefined); };
  const settingsButton = (
    <Button variant="ghost" size="lg" onClick={() => setPanel('settings')}>
      <Settings className="size-4" />{t('App settings', '应用设置')}
      {updateAvailable && <span aria-label={t('Update available', '有更新')} className="size-2 rounded-full bg-primary" />}
    </Button>
  );
  return <div className="flex h-full min-h-0 flex-col bg-background text-foreground pt-safe pb-safe">
    {error && <p role="alert" className="p-2 text-destructive" onClick={() => setError('')}>{error}</p>}
    <SurfaceShell open={panel === 'servers'} onOpenChange={closePanel} mobile mobileVariant="sheet"
      title={t('Manage hosts', '宿主管理')} bodyClassName="space-y-3"
      actions={<HideAddressesButton hidden={hidden} set={setHidden} />}
      footer={<>{settingsButton}<Button onClick={() => openForm()}><Plus className="size-4" />{t('Add host', '添加宿主')}</Button></>}>
      <ul className="space-y-1">
        {list.hosts.map((host, index) => {
          const name = shownName(host);
          const selected = host.id === active;
          return (
            <li key={host.id} className="flex items-center rounded-lg bg-surface px-1">
              <Button variant="ghost" size="lg" aria-current={selected || undefined} className="h-auto min-w-0 flex-1 justify-start gap-2 py-2 text-left"
                onClick={() => { if (selected) setPanel(undefined); else switchHost(host.id); }}>
                <HostGlyph icon={shownIcon(host) || 'logo'} color={shownColor(host)} className="size-8 rounded-md [&_svg]:size-4" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{name}</span>
                  <span className="block truncate text-ui-xs text-foreground-subtle">{shownAddress(host.url, hidden)}</span>
                </span>
                {selected && <Check className="size-4" aria-label={t('Current', '当前')} />}
              </Button>
              <Button variant="ghost" size="icon-lg" aria-label={t(`Edit ${name}`, `编辑 ${name}`)} onClick={() => openForm(host)}><Pencil className="size-4" /></Button>
              <HostRowMenu name={name} size="icon-lg" first={index === 0} last={index === list.hosts.length - 1}
                onMove={delta => moveHost(host.id, delta)} onRemove={() => confirmRemoval(host)} />
            </li>
          );
        })}
      </ul>
      <Button variant="ghost" size="lg" className="text-destructive" onClick={() => confirmRemoval('all')}>
        <LogOut className="size-4" />{t('Sign out of all hosts…', '退出并清除所有宿主…')}
      </Button>
    </SurfaceShell>
    {panel === 'settings' && <MobileAppSettings open onOpenChange={closePanel} onOpenDownloads={() => setPanel('downloads')} hosts={list.hosts} />}
    {panel === 'downloads' && <MobileDownloads open onOpenChange={closePanel} />}
    <main className="relative min-h-0 flex-1">
      {!active && <div className="space-y-4 p-8 text-center">
        <p>{t('Connect your first host to start.', '添加宿主后即可开始。')}</p>
        <div className="flex flex-wrap justify-center gap-2">
          <Button size="lg" onClick={() => openForm()}>{t('Add host', '添加宿主')}</Button>{settingsButton}
        </div>
      </div>}
      {list.hosts.filter(host => resident.includes(host.id)).map(({ id }) => <iframe key={`${id}:${revisions[id] || 0}`} ref={element => { if (element) frames.current.set(id, element); else frames.current.delete(id); }}
        title={shownName(list.hosts.find(h => h.id === id) || { id, url: id, token: '' })}
        sandbox="allow-scripts allow-same-origin allow-forms allow-downloads" allow="microphone"
        src={`./index.html?mobile-host=1&host=${encodeURIComponent(id)}${import.meta.env.DEV && new URLSearchParams(location.search).has('mock') ? '&mock=1' : ''}`} className="absolute inset-0 h-full w-full border-0" style={{ display: id === active ? 'block' : 'none' }}
        onLoad={event => {
          const frame = event.currentTarget;
          if (frame.contentWindow) frame.contentWindow.__CC_MOBILE_ACTIVE__ = id === active && !document.hidden;
          frame.contentDocument?.dispatchEvent(new Event('visibilitychange'));
        }} />)}
    </main>
    <HostFormDialog open={!!form} onOpenChange={open => { if (!open) setForm(undefined); }} editing={form?.editing} mobile />
    <ConfirmDialog open={!!removing} onOpenChange={open => { if (!open) setRemoving(undefined); }}
      title={removing === 'all' ? t('Sign out of all hosts?', '退出全部宿主？') : t('Remove this host?', '移除此宿主？')}
      description={t('Saved tokens and drafts will be deleted from this device.', '此设备上保存的令牌和草稿将被删除。')}
      confirmLabel={t('Remove', '移除')} destructive
      onConfirm={() => {
        if (removing === 'all') forgetAllHosts();
        else if (removing) removeHost(removing.id);
        setRemoving(undefined);
      }} />
  </div>;
}
