import { invoke } from '@tauri-apps/api/core';
import { create } from 'zustand';
import { poll } from '@/backend/http/poll';
import type { Session } from '@/backend/types';
import { isCompletionPending } from '@/domain/completionRead';
import { sessionChanges, type NotifyEvent } from '@/domain/notify';
import { followHostEntries, hostUrls, loadHosts, tokenAllowed } from '@/lib/hosts';
import { lang, t } from '@/lib/i18n';
import { mobileBridge } from './mobileBridge';

type Preferences = { enabled: boolean; events: Record<NotifyEvent, boolean>; mutedHosts: string[] };
type Target = { hostId: string; sessionId: string };
const KEY = 'cc-mobile-notifications';
const defaults: Preferences = { enabled: false, events: { waiting: true, done: true, failed: true }, mutedHosts: [] };

function read(): Preferences {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || '{}');
    return {
      enabled: saved.enabled === true,
      events: { ...defaults.events, ...saved.events },
      mutedHosts: Array.isArray(saved.mutedHosts) ? saved.mutedHosts.filter((id: unknown) => typeof id === 'string') : [],
    };
  } catch { return defaults; }
}

export const useMobileNotifications = create<{ preferences: Preferences; allowed?: boolean }>(() => ({ preferences: read() }));
export function setMobileNotifications(patch: Partial<Preferences>) {
  const preferences = { ...useMobileNotifications.getState().preferences, ...patch };
  useMobileNotifications.setState({ preferences });
  try { localStorage.setItem(KEY, JSON.stringify(preferences)); } catch { /* retain this run's preferences */ }
}

let permissionRevision = 0;
export async function mobileNotificationPermission(request = false) {
  const revision = ++permissionRevision;
  let allowed = false;
  try {
    ({ allowed } = await invoke<{ allowed: boolean }>(`plugin:mobile|notification_${request ? 'request' : 'status'}`));
  } catch { /* The native bridge could not confirm permission. */ }
  if (revision === permissionRevision) useMobileNotifications.setState({ allowed: allowed === true });
}

export function openMobileNotificationSettings() {
  return invoke('plugin:mobile|notification_settings');
}

// Keep posting and dismissing in order across the asynchronous native bridge.
let notificationMutation = Promise.resolve<unknown>(undefined);
function mutateNotification(command: 'show' | 'dismiss', args: Record<string, unknown>) {
  notificationMutation = notificationMutation.then(() => invoke(`plugin:mobile|notification_${command}`, args)).catch(() => {});
}

export function dismissMobileNotification(target: Target) {
  mutateNotification('dismiss', target);
}

export function mobileNotificationLabel(event: NotifyEvent) {
  switch (event) {
    case 'waiting': return t('Needs your answer', '需要你操作');
    case 'done': return t('Finished', '已完成');
    case 'failed': return t('Failed or exited', '执行失败或已退出');
  }
}

export function subscribeMobileNotifications(open: (target: Target) => void, isViewing: (target: Target) => boolean) {
  const observations = new Map<string, { address: string; token: string; seen: Parameters<typeof sessionChanges>[0] }>();
  const abort = new AbortController();
  let baseline = 0;
  const watcher = poll(async () => {
    const bridge = mobileBridge();
    const { allowed, preferences } = useMobileNotifications.getState();
    if (!bridge || !allowed || !preferences.enabled) return;
    const generation = baseline;
    const hosts = loadHosts().hosts.filter(host => host.token && !preferences.mutedHosts.includes(host.id));
    const ids = new Set(hosts.map(host => host.id));
    for (const id of observations.keys()) if (!ids.has(id)) observations.delete(id);
    await Promise.all(hosts.map(async host => {
      let observation = observations.get(host.id);
      if (!observation || observation.address !== host.url || observation.token !== host.token) {
        observation = { address: host.url, token: host.token, seen: new Map() };
        observations.set(host.id, observation);
      }
      const current = () => {
        const state = useMobileNotifications.getState();
        return !abort.signal.aborted && baseline === generation && observations.get(host.id) === observation
          && state.allowed && state.preferences.enabled && !state.preferences.mutedHosts.includes(host.id);
      };
      try {
        let response: Response | undefined;
        for (const url of hostUrls(host)) {
          if (!current()) return;
          if (!(await tokenAllowed(url, host.token))) continue;
          response = await bridge.fetch(`${url}/api/sessions`, {
            headers: { Authorization: `Bearer ${host.token}`, 'X-CC-Lang': lang },
            cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(5_000),
          }, 'notifications').catch(() => undefined);
          if (response?.ok) break;
        }
        // None answered: a host found through an entry may have moved. The next poll uses what it says.
        if (!response?.ok) { if (!response && current()) void followHostEntries(host); return; }
        const sessions: Session[] = await response.json();
        if (!Array.isArray(sessions) || !current()) return;
        for (const change of sessionChanges(observation.seen, sessions.filter(session => !session.archived))) {
          const target = { hostId: host.id, sessionId: change.id };
          if (!current() || !useMobileNotifications.getState().preferences.events[change.event] || isViewing(target)) continue;
          if (change.event === 'done') {
            const session = sessions.find(item => item.id === change.id);
            if (session?.completedAt && typeof session.completionReadAt === 'string' && !isCompletionPending(session)) continue;
          }
          const publicTitle = mobileNotificationLabel(change.event);
          const title = `${change.title || t('Untitled session', '未命名会话')} · ${publicTitle}`;
          const body = host.alias || host.name || t('Saved server', '已保存的服务器');
          mutateNotification('show', { notification: { ...target, event: change.event, title, body, publicTitle } });
        }
      } catch { /* Reconnect on the next poll without discarding the last successful snapshot. */ }
    }));
  }, 12_000);
  const unsubscribe = useMobileNotifications.subscribe((next, previous) => {
    if (next.allowed !== previous.allowed || next.preferences.enabled !== previous.preferences.enabled) {
      baseline++;
      observations.clear();
      watcher.now();
    } else if (next.preferences.mutedHosts !== previous.preferences.mutedHosts) {
      for (const id of next.preferences.mutedHosts) observations.delete(id);
      watcher.now();
    }
  });
  const syncHosts = () => {
    const hosts = new Map(loadHosts().hosts.map(host => [host.id, host]));
    for (const [id, observation] of observations) {
      const host = hosts.get(id);
      if (host?.url !== observation.address || host.token !== observation.token) observations.delete(id);
    }
    watcher.now();
  };
  const takeTarget = () => {
    void invoke<Partial<Target>>('plugin:mobile|notification_take_target').then(target => {
      if (!abort.signal.aborted && target.hostId && target.sessionId) open({ hostId: target.hostId, sessionId: target.sessionId });
    }).catch(() => {});
  };
  const resume = () => {
    if (document.hidden) return;
    void mobileNotificationPermission();
    takeTarget();
  };
  window.addEventListener('mobile-hosts', syncHosts);
  window.addEventListener('mobile-notification-click', takeTarget);
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('focus', resume);
  const initial = window.setTimeout(resume, 0);
  return () => {
    window.clearTimeout(initial);
    abort.abort();
    mobileBridge()?.release('notifications');
    watcher.stop();
    unsubscribe();
    window.removeEventListener('mobile-hosts', syncHosts);
    window.removeEventListener('mobile-notification-click', takeTarget);
    document.removeEventListener('visibilitychange', resume);
    window.removeEventListener('focus', resume);
  };
}
