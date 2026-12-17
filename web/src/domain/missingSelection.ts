// Whether the session on screen has gone from the host's list. Only two cases count, so that a session just
// created (selected before the list has caught up with it) is left alone:
// - 'stale': the first list after opening the page has no such session. The selection came from the address or,
//   on a phone, from where the page was left last time, and points at a session deleted since.
// - 'deleted': the session was in the list a moment ago and is not any more (deleted here or elsewhere).

interface Selected { kind: string; id: string }

export type MissingSelection = 'stale' | 'deleted' | null;

/** `before` is the list as it was, or undefined while none had come yet. */
export function missingSelection(selection: Selected | null, before: readonly { id: string }[] | undefined, after: readonly { id: string }[]): MissingSelection {
  if (selection?.kind !== 'session') return null;
  const id = selection.id;
  if (after.some(s => s.id === id)) return null;
  if (!before) return 'stale';
  return before.some(s => s.id === id) ? 'deleted' : null;
}
