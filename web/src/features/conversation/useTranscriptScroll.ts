import { useCallback, useLayoutEffect, useRef } from 'react';

// A pixel or two of slack: scroll positions are fractional on scaled screens, so "at the end"
// can be a little short of scrollHeight - clientHeight.
const BOTTOM_TOLERANCE = 2;

/** Fired by the composer after the user sends: the conversation jumps to the end and follows it again. */
export const FOLLOW_LATEST_EVENT = 'cc-transcript-follow-latest';

export function useTranscriptScroll(onDistanceChange: (distance: number) => void) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const previousTop = useRef(0);
  const scrollToBottom = useCallback(() => {
    following.current = true;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    previousTop.current = el.scrollTop;
  }, []);
  const stopScroll = useCallback(() => { following.current = false; }, []);

  useLayoutEffect(() => {
    const el = scrollRef.current, content = contentRef.current;
    if (!el || !content) return;
    previousTop.current = el.scrollTop;

    const sync = () => {
      const bottom = Math.max(0, el.scrollHeight - el.clientHeight);
      const top = el.scrollTop;
      const distance = bottom - top;
      // When the composer shrinks, the browser may clamp scrollTop to the new
      // maximum. A clamp keeps the existing follow state.
      const clamped = previousTop.current > bottom && Math.abs(distance) <= BOTTOM_TOLERANCE;
      if (!clamped && top !== previousTop.current) {
        following.current = distance <= BOTTOM_TOLERANCE;
      }
      if (following.current && distance > BOTTOM_TOLERANCE) scrollToBottom();
      previousTop.current = el.scrollTop;
      onDistanceChange(bottom - previousTop.current);
    };

    const resize = new ResizeObserver(sync);
    resize.observe(el);
    resize.observe(content);
    el.addEventListener('scroll', sync, { passive: true });
    window.addEventListener(FOLLOW_LATEST_EVENT, scrollToBottom);
    sync();
    return () => {
      resize.disconnect();
      el.removeEventListener('scroll', sync);
      window.removeEventListener(FOLLOW_LATEST_EVENT, scrollToBottom);
    };
  }, [onDistanceChange, scrollToBottom]);

  return { scrollRef, contentRef, scrollToBottom, stopScroll };
}
