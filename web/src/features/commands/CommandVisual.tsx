// How a slash command looks: its icon and colour, in the composer's menu and
// on the transcript's command cards. The rules are in domain/commands.ts.
import { Cpu, Eraser, FoldVertical, Gauge, ListChecks, Puzzle, ScanSearch, Sparkles, Target } from 'lucide-react';
import { cn } from '@/components/lib/utils';
import { commandStyle, type CommandIcon as IconKey, type CommandSource, type CommandTone } from '@/domain/commands';

const TONE: Record<CommandTone, string> = {
  goal: 'bg-warning-surface text-warning-surface-foreground',
  context: 'bg-icon-purple/12 text-icon-purple',
  reset: 'bg-destructive-surface text-destructive-surface-foreground',
  model: 'bg-icon-blue/12 text-icon-blue',
  review: 'bg-success-surface text-success-surface-foreground',
  default: 'bg-background/70 text-icon-blue',
};

/** Icon colour only, for places without the chip background (the menu). */
const TONE_TEXT: Record<CommandTone, string> = {
  goal: 'text-warning-surface-foreground',
  context: 'text-icon-purple',
  reset: 'text-destructive-surface-foreground',
  model: 'text-icon-blue',
  review: 'text-success-surface-foreground',
  default: 'text-foreground-subtle',
};

export const toneClass = (tone: CommandTone) => TONE[tone];
export const toneTextClass = (tone: CommandTone) => TONE_TEXT[tone];

export function CommandIcon({ icon, className }: { icon: IconKey; className?: string }) {
  const cls = cn('size-3.5', className);
  switch (icon) {
    case 'goal': return <Target className={cls} />;
    case 'compact': return <FoldVertical className={cls} />;
    case 'clear': return <Eraser className={cls} />;
    case 'model': return <Cpu className={cls} />;
    case 'effort': return <Gauge className={cls} />;
    case 'review': return <ScanSearch className={cls} />;
    case 'plan': return <ListChecks className={cls} />;
    case 'skill': return <Sparkles className={cls} />;
    case 'plugin': return <Puzzle className={cls} />;
    default: return <span aria-hidden className={cn('flex items-center justify-center leading-none', className)}>/</span>;
  }
}

/** The command name as a coloured chip: icon + "/name". */
export function CommandChip({ name, source, className }: { name: string; source?: CommandSource; className?: string }) {
  const style = commandStyle(name, source);
  return (
    <span className={cn('inline-flex max-w-full items-center gap-1 rounded-md px-1.5 py-px font-mono text-[12.5px]', toneClass(style.tone), className)}>
      {style.icon !== 'slash' && <CommandIcon icon={style.icon} className="size-3 shrink-0" />}
      <span className="truncate">/{name}</span>
    </span>
  );
}
