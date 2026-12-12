// 底部弹层顶部指示条的下拉关闭判定（纯函数，便于单测）。
export const DISMISS_DISTANCE = 80;
export const DISMISS_VELOCITY = 0.5; // px/ms
const MIN_FLICK_DISTANCE = 24;

/** 只允许向下拖，向上拖不位移。 */
export function dragOffset(startY: number, currentY: number): number {
  return Math.max(0, currentY - startY);
}

/** 松手时是否关闭：拖得够远，或是一次足够快的下划。 */
export function shouldDismiss(offset: number, elapsedMs: number): boolean {
  if (offset >= DISMISS_DISTANCE) return true;
  return offset >= MIN_FLICK_DISTANCE && elapsedMs > 0 && offset / elapsedMs >= DISMISS_VELOCITY;
}
