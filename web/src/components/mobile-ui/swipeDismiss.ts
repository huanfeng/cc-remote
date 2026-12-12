// 侧边抽屉的“向左滑动关闭”：只响应触屏/笔，方向锁定为横向后才接管，
// 竖向滚动列表不受影响（配合容器 touch-action: pan-y）。
import { useRef, type PointerEvent } from "react";
import { leftOffset, lockDirection, shouldDismiss } from "./sheetDrag.js";

interface Track { id: number; x: number; y: number; at: number; locked: boolean; offset: number }

export function useSwipeDismiss(close: () => void) {
  const track = useRef<Track | null>(null);
  const move = (el: HTMLElement, offset: number, animated: boolean) => {
    el.style.transition = animated ? "transform 150ms ease-out" : "none";
    el.style.transform = offset ? `translateX(${-offset}px)` : "";
  };
  const finish = (event: PointerEvent<HTMLElement>, cancelled: boolean) => {
    const t = track.current;
    if (!t || t.id !== event.pointerId) return;
    track.current = null;
    if (!t.locked) return;
    const el = event.currentTarget;
    if (!cancelled && shouldDismiss(t.offset, event.timeStamp - t.at)) {
      el.dataset.dragged = "true";
      move(el, el.offsetWidth, true);
      window.setTimeout(close, 150);
    } else {
      move(el, 0, true);
    }
  };
  return {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      if (event.pointerType === "mouse" || !event.isPrimary) return;
      track.current = { id: event.pointerId, x: event.clientX, y: event.clientY, at: event.timeStamp, locked: false, offset: 0 };
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const t = track.current;
      if (!t || t.id !== event.pointerId) return;
      if (!t.locked) {
        const lock = lockDirection(event.clientX - t.x, event.clientY - t.y);
        if (lock === null) return;
        if (!lock) { track.current = null; return; }
        t.locked = true;
        event.currentTarget.setPointerCapture(event.pointerId);
      }
      t.offset = leftOffset(t.x, event.clientX);
      move(event.currentTarget, t.offset, false);
    },
    onPointerUp: (event: PointerEvent<HTMLElement>) => finish(event, false),
    onPointerCancel: (event: PointerEvent<HTMLElement>) => finish(event, true),
  };
}
