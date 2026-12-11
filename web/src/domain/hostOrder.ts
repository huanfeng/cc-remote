// The saved hosts' order is the order of the list, kept by hand on each device.

/** The list with the item `id` moved `delta` places (-1 up, 1 down), stopping at the ends.
 * Returns the same array when nothing moves. */
export function moveItem<T extends { id: string }>(items: T[], id: string, delta: number): T[] {
  const from = items.findIndex(item => item.id === id);
  if (from === -1) return items;
  const to = Math.max(0, Math.min(items.length - 1, from + delta));
  if (to === from) return items;
  const next = items.slice();
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}
