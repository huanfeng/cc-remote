// App-wide state: the host, its sessions, what is selected and which
// top-level surface (dialog, sheet, palette) is open. Selection lives in the
// URL hash (#/s/<id>, #/native/<id>, #/native-codex/<id>, #/native-agy/<id>) so reloads, links
// and the phone's back button all work; this store mirrors it.
import { create } from 'zustand';
import { overlayHistory } from '@/lib/overlayHistory';
import { nativeRoute } from '../domain/providers.ts';
import type { HostInfo, Provider, Session } from '@/backend/types';

export type Selection =
  | { kind: 'session'; id: string }
  | { kind: 'native'; id: string; provider: Provider }
  | null;

export type Surface =
  // `cwd` (and `provider`) pre-fill the form, e.g. from a project's menu in the sidebar.
  | { type: 'new-session'; resume?: { id: string; provider: Provider; cwd: string; profileId?: string }; cwd?: string; provider?: Provider }
  | { type: 'settings'; section?: SettingsSection }
  | { type: 'status' }
  | { type: 'running-terminals' }
  | { type: 'archive' }
  | { type: 'session-details'; id: string }
  | { type: 'rename-session'; id: string }
  | { type: 'convert-session'; id: string }
  | { type: 'delete-session'; id: string }
  | { type: 'tasks'; id: string }
  | { type: 'file'; sessionId: string; path: string; base?: string[]; locate?: boolean }
  | { type: 'project-file-search'; id: string }
  | { type: 'palette' }
  | { type: 'session-search'; id: string; native?: Provider }
  | null;

export type SettingsSection = 'claude' | 'codex' | 'agy' | 'suppliers' | 'defaults' | 'oauth' | 'host' | 'hostConfig' | 'browser' | 'computer' | 'about';
export type SidebarTab = 'sessions' | 'history';

interface AppState {
  info?: HostInfo;
  sessions: Session[];
  sessionsLoaded: boolean;
  selection: Selection;
  recentSessionIds: string[];
  surface: Surface;
  sidebarTab: SidebarTab;
  historyProvider: Provider;
  /** Phone: the session drawer is open over the conversation. */
  drawerOpen: boolean;
  setInfo(info: HostInfo): void;
  setSessions(s: Session[]): void;
  open(surface: Surface): void;
  close(): void;
  set(patch: Partial<Pick<AppState, 'sidebarTab' | 'historyProvider' | 'drawerOpen'>>): void;
}

const initialSelection = parseHash(location.hash);

export const useApp = create<AppState>()(set => ({
  sessions: [],
  sessionsLoaded: false,
  selection: initialSelection,
  recentSessionIds: initialSelection?.kind === 'session' ? [initialSelection.id] : [],
  surface: null,
  sidebarTab: 'sessions',
  historyProvider: 'claude',
  drawerOpen: false,
  setInfo: info => set({ info }),
  setSessions: sessions => set({ sessions, sessionsLoaded: true }),
  open: surface => set({ surface }),
  close: () => set({ surface: null }),
  set: patch => set(patch),
}));

export function parseHash(hash: string): Selection {
  const m = hash.match(/^#\/(s|native|native-codex|native-agy)\/([^/?#]+)/);
  if (!m) return null;
  const id = decodeURIComponent(m[2]);
  if (m[1] === 's') return { kind: 'session', id };
  return { kind: 'native', id, provider: m[1] === 'native-codex' ? 'codex' : m[1] === 'native-agy' ? 'agy' : 'claude' };
}

export function selectionHash(s: Selection): string {
  if (!s) return '#/';
  if (s.kind === 'session') return `#/s/${encodeURIComponent(s.id)}`;
  return `#/${nativeRoute(s.provider)}/${encodeURIComponent(s.id)}`;
}

export const selectionKey = (s: Selection) =>
  !s ? '' : s.kind === 'session' ? `session:${s.id}` : `${nativeRoute(s.provider)}:${s.id}`;

function selectionUpdate(selection: Selection, current: AppState) {
  const ids = current.recentSessionIds;
  return {
    selection,
    recentSessionIds: selection?.kind === 'session' && ids[0] !== selection.id
      ? [selection.id, ...ids.filter(id => id !== selection.id)]
      : ids,
  };
}

/** Navigates by changing the hash and updating the store. */
export function select(s: Selection) {
  overlayHistory().afterClose(() => {
    const hash = selectionHash(s);
    if (location.hash !== hash) location.hash = hash;
    useApp.setState(current => ({ ...selectionUpdate(s, current), drawerOpen: false }));
  });
}

/** Sessions deleted from this page, so their leaving the list is not announced as news. */
export const deletedHere = new Set<string>();

/** Back to the session list in place of what is selected, without leaving the gone session behind in the history
 * (the phone's back button would only bring it back). */
export function leaveSelection() {
  overlayHistory().afterClose(() => {
    if (location.hash !== '#/' && location.hash !== '') history.replaceState(history.state, '', location.pathname + location.search + '#/');
    useApp.setState(current => ({ ...selectionUpdate(null, current), drawerOpen: false }));
    // Listeners keeping the route (the phone's saved page, desktop tabs) hear of it as of any other move.
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
}

if (typeof window !== 'undefined') {
  window.addEventListener('hashchange', () => useApp.setState(current => selectionUpdate(parseHash(location.hash), current)));
}

export const useSelectedSession = () =>
  useApp(s => (s.selection?.kind === 'session' ? s.sessions.find(x => x.id === s.selection!.id) : undefined));

export function openFork(session: Session) {
  useApp.setState(s => ({
    sidebarTab: 'sessions',
    sessions: s.sessions.some(x => x.id === session.id) ? s.sessions : [session, ...s.sessions],
  }));
  select({ kind: 'session', id: session.id });
}

export const hasFeature = (info: HostInfo | undefined, f: NonNullable<HostInfo['features']>[number]) =>
  !!info?.features?.includes(f);
