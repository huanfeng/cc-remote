import type { Session } from '../../backend/types.ts';
import { providerOf } from '../../domain/providers.ts';
import { olderThanDays } from '../sidebar/projectGroups.ts';

export interface ArchiveFilter {
  query: string;
  provider: 'all' | string;
  mode: 'all' | 'managed' | 'terminal';
  /** Only sessions whose last conversation is at least this many days old; 0 for any. */
  days: number;
}

export const EMPTY_ARCHIVE_FILTER: ArchiveFilter = { query: '', provider: 'all', mode: 'all', days: 0 };

/** Archived sessions matching the dialog's filters, in the order given. */
export function filterArchived(list: Session[], f: ArchiveFilter, now: number): Session[] {
  const words = f.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const kept = list.filter(s => {
    if (f.provider !== 'all' && providerOf(s) !== f.provider) return false;
    if (f.mode !== 'all' && (s.mode === 'terminal' ? 'terminal' : 'managed') !== f.mode) return false;
    const text = `${s.title} ${s.cwd}`.toLowerCase();
    return words.every(w => text.includes(w));
  });
  return olderThanDays(kept, f.days, now);
}
