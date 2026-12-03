import { createContext, useContext, type ReactNode } from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { messageTime } from '@/domain/messageTime';
import { useNow } from '@/lib/hooks';
import { lang } from '@/lib/i18n';

const MessageClock = createContext<number | undefined>(undefined);

export function MessageClockProvider({ children }: { children: ReactNode }) {
  return <MessageClock.Provider value={useNow()}>{children}</MessageClock.Provider>;
}

export function MessageTimestamp({ at }: { at: number }) {
  const now = useContext(MessageClock);
  const { label, alternate } = messageTime(at, now ?? Date.now(), lang);
  return (
    <Tooltip disableHoverableContent>
      <TooltipTrigger asChild>
        <time dateTime={new Date(at).toISOString()} tabIndex={0}
          className="rounded-sm px-1 py-0.5 text-ui-xs text-foreground-subtlest tabular-nums">
          {label}
        </time>
      </TooltipTrigger>
      <TooltipContent sideOffset={4}>{alternate}</TooltipContent>
    </Tooltip>
  );
}
