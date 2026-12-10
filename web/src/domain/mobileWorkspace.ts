export type SavedSurface = { type: 'status' } | { type: 'settings'; section?: string } | { type: 'file'; sessionId: string; path: string };
export interface MobileSnapshot {
  version: 1;
  hash: string;
  surface: SavedSurface | null;
  sidebarTab: 'sessions' | 'history';
  historyProvider: 'claude' | 'codex' | 'agy';
  scroll: Record<string, number>;
}

export function readMobileSnapshot(raw: string | null): MobileSnapshot {
  const empty: MobileSnapshot = { version: 1, hash: '', surface: null, sidebarTab: 'sessions', historyProvider: 'claude', scroll: {} };
  try {
    const data = JSON.parse(raw || 'null');
    if (!data || data.version !== 1) return empty;
    const surface = data.surface;
    if (surface?.type === 'status') empty.surface = { type: 'status' };
    else if (surface?.type === 'settings') empty.surface = { type: 'settings', section: typeof surface.section === 'string' ? surface.section : undefined };
    else if (surface?.type === 'file' && typeof surface.sessionId === 'string' && typeof surface.path === 'string') empty.surface = { type: 'file', sessionId: surface.sessionId, path: surface.path };
    if (typeof data.hash === 'string' && /^#\/(s|native|native-codex|native-agy|usage-history)(\/|\?|$)/.test(data.hash)) {
      decodeURIComponent(data.hash);
      empty.hash = data.hash;
    }
    if (data.sidebarTab === 'history') empty.sidebarTab = 'history';
    if (data.historyProvider === 'codex' || data.historyProvider === 'agy') empty.historyProvider = data.historyProvider;
    if (data.scroll && typeof data.scroll === 'object') for (const [key, value] of Object.entries(data.scroll).slice(-100)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) empty.scroll[key] = value;
    }
  } catch { /* Unknown/corrupt snapshots start at the host home. */ }
  return empty;
}

/** Resident documents own their stores and requests, even for equal session IDs. */
export function residentHosts(previous: string[], active: string, known: Set<string>, limit = 3): string[] {
  return [...previous.filter(id => known.has(id) && id !== active), ...(known.has(active) ? [active] : [])].slice(-limit);
}
