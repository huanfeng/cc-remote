// Project groups of the session list, and which of their sessions fold away:
// one busy folder must not push every other project out of sight.
import type { Session } from '@/backend/types';

/** Sessions a group always shows, newest first. */
export const FOLD_KEEP = 5;
/** Sessions with a conversation this recent are always shown. */
export const FOLD_DAYS = 7;

export interface ProjectGroup {
  key: string;
  cwd: string;
  newest: Session;
  shown: Session[];
  /** Older sessions, behind a "N earlier" toggle. */
  folded: Session[];
}

export const projectKey = (cwd: string) => cwd.replace(/\\/g, '/').toLowerCase();

/** Pinned projects and sessions stay visible outside the regular page limit. */
export function projectSessionPage(ordered: Session[], limit: number, isPinned: (key: string) => boolean) {
  const pinned: Session[] = [];
  const regular: Session[] = [];
  for (const session of ordered) {
    (isPinned(projectKey(session.cwd)) ? pinned : regular).push(session);
  }
  const visible = [...pinned];
  let remaining = 0;
  for (const [index, session] of regular.entries()) {
    if (index < limit || session.pinned) visible.push(session);
    else remaining++;
  }
  return { visible, remaining };
}

export const busy = (s: Session) => s.status === 'running' || s.status === 'waiting' || (s.activeTasks ?? 0) > 0;

/** A virtual shortcut group; keep project membership and the caller's search/order.
 * Use the full eligible list before project pagination so older work stays visible.
 * Archived matches remain searchable in their original project, outside this group. */
export const inProgressSessions = (ordered: Session[]) => ordered.filter(s => !s.archived && busy(s));

/** Archive-by-age choices, in days; 0 means every idle session. */
export const ARCHIVE_AGES = [0, 1, 2, 7, 30] as const;

/** Sessions whose last conversation is at least `days` old (0: any age). */
export const olderThanDays = (sessions: Session[], days: number, now: number) =>
  days <= 0 ? sessions : sessions.filter(s => lastAt(s) <= now - days * 86_400_000);

/** The "Done" section: unread results, plus the session just opened, which is marked
 * read the moment it is viewed. It stays until another session is opened, so the list
 * does not jump away from the row that was clicked. */
export function doneSessions(ordered: Session[], pending: Session[], lingerId: string | null): Session[] {
  if (!lingerId || pending.some(s => s.id === lingerId)) return pending;
  const kept = ordered.find(s => s.id === lingerId && !s.archived && !busy(s));
  return kept ? ordered.filter(s => s === kept || pending.includes(s)) : pending;
}

/** Bulk archiving preserves open terminals, pinned work and unread results. */
export const idleSessions = (sessions: Session[], pending: (s: Session) => boolean) =>
  sessions.filter(s => !s.archived && !s.pinned && !busy(s) && !(s.mode === 'terminal' && s.online) && !pending(s));

const lastAt = (s: Session) => {
  const at = Date.parse(s.lastConversationAt || s.createdAt || '');
  return Number.isFinite(at) ? at : 0;
};

/**
 * Groups `ordered` (newest first) by folder, keeping its order. A group shows its
 * pinned sessions first, then keeps its first FOLD_KEEP sessions, those with a
 * conversation in the last FOLD_DAYS, active work and `keep` (the open one). `fold: false`
 * (a search) shows everything.
 */
export function projectGroups(ordered: Session[], now: number, keep: (s: Session) => boolean = () => false, fold = true): ProjectGroup[] {
  const groups = new Map<string, ProjectGroup>();
  const since = now - FOLD_DAYS * 86_400_000;
  for (const s of ordered) {
    const key = projectKey(s.cwd);
    let g = groups.get(key);
    if (!g) groups.set(key, g = { key, cwd: s.cwd, newest: s, shown: [], folded: [] });
    const show = !fold || s.pinned || g.shown.length + g.folded.length < FOLD_KEEP || lastAt(s) >= since || busy(s) || keep(s);
    (show ? g.shown : g.folded).push(s);
  }
  for (const g of groups.values()) {
    g.shown.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
  }
  return [...groups.values()];
}
