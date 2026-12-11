import { createContext, useContext, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { messageTime } from '@/domain/messageTime';
import { useIsMobile, useNow } from '@/lib/hooks';
import { lang } from '@/lib/i18n';

const MessageClock = createContext<number | undefined>(undefined);

export function MessageClockProvider({ children }: { children: ReactNode }) {
  return <MessageClock.Provider value={useNow()}>{children}</MessageClock.Provider>;
}

// Tap (or Enter) swaps the relative and absolute forms: a touch screen has no hover
// to reveal the other one. Pointer devices still get it in a tooltip.
export function MessageTimestamp({ at }: { at: number }) {
  const now = useContext(MessageClock);
  const mobile = useIsMobile();
  const [swapped, setSwapped] = useState(false);
  const { label, alternate } = messageTime(at, now ?? Date.now(), lang);
  const [shown, other] = swapped ? [alternate, label] : [label, alternate];
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    setSwapped(value => !value);
  };
  return (
    <Tooltip disableHoverableContent open={mobile ? false : undefined}>
      <TooltipTrigger asChild>
        <time dateTime={new Date(at).toISOString()} tabIndex={0} role="button"
          onClick={() => setSwapped(value => !value)} onKeyDown={onKeyDown}
          className="cursor-pointer select-none rounded-sm px-1 py-0.5 text-ui-xs text-foreground-subtlest tabular-nums">
          {shown}
        </time>
      </TooltipTrigger>
      <TooltipContent sideOffset={4}>{other}</TooltipContent>
    </Tooltip>
  );
}
