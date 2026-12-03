import { select, useApp } from '@/store/app';
import { releaseSessionCache } from '@/store/transcripts';

export function closeSessionPage(id: string) {
  const selection = useApp.getState().selection;
  if (selection?.kind === 'session' && selection.id === id) select(null);
  releaseSessionCache(id);
}
