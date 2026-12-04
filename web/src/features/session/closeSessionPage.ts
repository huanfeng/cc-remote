import { select, useApp } from '@/store/app';
import { releaseSessionCache } from '@/store/transcripts';

export function closeSessionPage(id: string, { returnToPrevious = false } = {}) {
  const { selection, sessions, recentSessionIds } = useApp.getState();
  const remaining = recentSessionIds.filter(recentId => recentId !== id);
  if (remaining.length !== recentSessionIds.length) useApp.setState({ recentSessionIds: remaining });
  if (selection?.kind === 'session' && selection.id === id) {
    const available = returnToPrevious ? new Set(sessions.filter(s => !s.archived).map(s => s.id)) : undefined;
    const previous = available && remaining.find(recentId => available.has(recentId));
    select(previous ? { kind: 'session', id: previous } : null);
  }
  releaseSessionCache(id);
}
