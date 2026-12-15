// /goal in the web: the state on the /goal command's card, the bar above the
// composer while a goal is open, and the check / pause notices in between.
// The state comes from the transcript (domain/goal.ts).
import { memo, useMemo, useState, type ReactNode } from 'react';
import { ChevronDownIcon, CircleCheckIcon, CirclePauseIcon, CircleXIcon, PauseIcon, PlayIcon, Target, XIcon } from 'lucide-react';
import { cn } from '@/components/lib/utils';
import { Button } from '@/components/ui/button';
import { deriveGoals, effectiveGoal, formatClock, goalElapsed, type Goal, type GoalNoticeView, type GoalStatus } from '@/domain/goal';
export { goalNotice } from '@/domain/goal';
import { useNow } from '@/lib/hooks';
import { locale, t } from '@/lib/i18n';

type Events = readonly { seq: number; kind: string; text?: string; payload?: any; createdAt: string }[];

export function useGoals(events: Events | undefined): Goal[] {
  return useMemo(() => deriveGoals(events ?? []), [events]);
}

export const idleNote = () => t('Claude stopped; send a message or Continue to resume.', 'Claude 已停下，发送消息或点“继续”即可恢复。');

const open = (status: GoalStatus) => status === 'active' || status === 'paused';

function statusLabel(status: GoalStatus): string {
  switch (status) {
    case 'active': return t('In progress', '进行中');
    case 'paused': return t('Paused', '已暂停');
    case 'met': return t('Met', '已达成');
    case 'cleared': return t('Cleared', '已清除');
    case 'failed': return t('Not set', '未生效');
  }
}

const STATUS_TONE: Record<GoalStatus, string> = {
  active: 'bg-warning-surface text-warning-surface-foreground',
  paused: 'bg-progress-surface text-progress-surface-foreground',
  met: 'bg-success-surface text-success-surface-foreground',
  cleared: 'bg-hover text-foreground-subtle',
  failed: 'bg-destructive-surface text-destructive-surface-foreground',
};

export function GoalStatusBadge({ status }: { status: GoalStatus }) {
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px text-ui-xs font-medium', STATUS_TONE[status])}>
      {status === 'active' && (
        <span className="relative flex size-1.5">
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-current opacity-50 motion-reduce:hidden" />
          <span className="relative inline-flex size-1.5 rounded-full bg-current" />
        </span>
      )}
      {status === 'paused' && <CirclePauseIcon className="size-3" />}
      {status === 'met' && <CircleCheckIcon className="size-3" />}
      {(status === 'cleared' || status === 'failed') && <CircleXIcon className="size-3" />}
      {statusLabel(status)}
    </span>
  );
}

const timeOnly = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const dateTime = new Intl.DateTimeFormat(locale, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const full = new Intl.DateTimeFormat(locale, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });

/** 14:03:12 today, 12-15 09:30 otherwise. */
function clockTime(iso: string | undefined, now: number): string {
  const at = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(at)) return '';
  return new Date(at).toDateString() === new Date(now).toDateString() ? timeOnly.format(at) : dateTime.format(at);
}
const fullTime = (iso: string | undefined) => {
  const at = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(at) ? full.format(at) : '';
};

/** Ticks every second while the goal is open, else stays put. */
function useGoalClock(goal: Goal): number {
  const ticking = useNow(open(goal.status) ? 1000 : 3_600_000);
  return ticking;
}

function Fact({ label, children, title }: { label: string; children: ReactNode; title?: string }) {
  return (
    <span className="inline-flex items-baseline gap-1" title={title}>
      <span className="text-foreground-subtlest">{label}</span>
      <span className="tabular-nums text-foreground-subtle">{children}</span>
    </span>
  );
}

/** Start, end, elapsed and checks: the time facts of a goal. */
function GoalFacts({ goal, now }: { goal: Goal; now: number }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-ui-xs">
      <Fact label={t('Started', '开始')} title={fullTime(goal.startedAt)}>{clockTime(goal.startedAt, now)}</Fact>
      {goal.endedAt && <Fact label={goal.status === 'met' ? t('Met', '达成') : t('Ended', '结束')} title={fullTime(goal.endedAt)}>{clockTime(goal.endedAt, now)}</Fact>}
      {goal.status === 'paused' && goal.pausedAt && <Fact label={t('Paused', '暂停')} title={fullTime(goal.pausedAt)}>{clockTime(goal.pausedAt, now)}</Fact>}
      <Fact label={open(goal.status) ? t('Running', '已运行') : t('Took', '用时')}>{formatClock(goalElapsed(goal, now))}</Fact>
      {goal.checks > 0 && <Fact label={t('Checks', '检查')}>{t(`${goal.checks}`, `${goal.checks} 次`)}</Fact>}
    </div>
  );
}

/** The goal's state on its /goal command card. */
export const GoalCardState = memo(function GoalCardState({ goal }: { goal: Goal }) {
  const now = useGoalClock(goal);
  return (
    <div className="mt-1.5 flex flex-col gap-1 border-t border-border/50 pt-1.5">
      <div className="flex min-w-0 items-center gap-2">
        <GoalStatusBadge status={goal.status} />
        <GoalFacts goal={goal} now={now} />
      </div>
      {goal.note && <p className="text-ui-xs text-foreground-subtle break-words">{goal.note}</p>}
      {goal.lastReason && open(goal.status) && (
        <p className="text-ui-xs text-foreground-subtle break-words">
          <span className="text-foreground-subtlest">{t('Last check: ', '上次检查：')}</span>{goal.lastReason}
        </p>
      )}
    </div>
  );
});

/**
 * The bar above the composer while a goal is open: what it is, how long it
 * has run, and what can be done. Claude Code has no command to pause a goal:
 * its stop check sends Claude back to work after every turn, unless the goal
 * is paused, and then only the next message resumes it. So pausing stops the
 * running turn, and an open goal in an idle session is waiting for a message:
 * it shows as paused, and Continue sends one.
 */
export const GoalBar = memo(function GoalBar({ goal: raw, running, busy, mobile, onClear, onPause, onContinue }: {
  goal: Goal; running: boolean; busy?: boolean; mobile?: boolean; onClear(): void; onPause(): void; onContinue(): void;
}) {
  const goal = useMemo(() => effectiveGoal(raw, running, idleNote()), [raw, running]);
  const now = useGoalClock(goal);
  const [expanded, setExpanded] = useState(false);
  const detail = goal.status === 'paused' ? goal.note : goal.lastReason;
  return (
    <div className={cn('mb-2 rounded-xl border border-border/70 bg-surface px-3 py-2 text-ui-sm', mobile && 'mx-2')} role="status" aria-live="polite">
      <div className="flex min-w-0 items-center gap-2">
        <Target className="size-4 shrink-0 text-warning-surface-foreground" />
        <span className="shrink-0 font-medium">{t('Goal', '目标')}</span>
        <span className="min-w-0 flex-1 truncate text-foreground-subtle" title={goal.objective}>{goal.objective}</span>
        <GoalStatusBadge status={goal.status} />
        <span className="shrink-0 font-mono text-ui-xs tabular-nums text-foreground-subtle" title={t('Time since the goal was set', '设定目标以来的时长')}>{formatClock(goalElapsed(goal, now))}</span>
      </div>
      <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <GoalFacts goal={goal} now={now} />
        <span className="flex-1" />
        {detail && (
          <button type="button" onClick={() => setExpanded(v => !v)} aria-expanded={expanded}
            className="inline-flex items-center gap-0.5 rounded-md px-1 text-ui-xs text-foreground-subtle hover:bg-hover hover:text-foreground">
            {goal.status === 'paused' ? t('Why paused', '暂停原因') : t('Last check', '上次检查')}
            <ChevronDownIcon className={cn('size-3 transition-transform', expanded && 'rotate-180')} />
          </button>
        )}
        {goal.status === 'active' && running && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={onPause} className="h-6 gap-1 px-2 text-ui-xs text-foreground-subtle"
            title={t('Stop the running turn; the goal waits until you send a message', '中断当前轮次，目标会等到你发消息再继续')}>
            <PauseIcon className="size-3" />{t('Pause', '暂停')}
          </Button>
        )}
        {goal.status === 'paused' && (
          <Button size="sm" variant="secondary" disabled={busy || running} onClick={onContinue} className="h-6 gap-1 px-2 text-ui-xs">
            <PlayIcon className="size-3" />{t('Continue', '继续')}
          </Button>
        )}
        <Button size="sm" variant="ghost" disabled={busy} onClick={onClear} className="h-6 gap-1 px-2 text-ui-xs text-foreground-subtle hover:text-destructive"
          title={t('Send /goal clear', '发送 /goal clear')}>
          <XIcon className="size-3" />{t('Clear goal', '清除目标')}
        </Button>
      </div>
      {expanded && detail && <p className="mt-1 whitespace-pre-wrap break-words text-ui-xs text-foreground-subtle">{detail}</p>}
    </div>
  );
});

export function GoalNotice({ notice }: { notice: GoalNoticeView }) {
  return (
    <div className={cn('flex min-w-0 items-start gap-1.5 px-1.5 text-ui-sm',
      notice.tone === 'warn' ? 'text-warning-surface-foreground' : notice.tone === 'done' ? 'text-success-surface-foreground' : 'text-foreground-subtlest')}>
      <Target className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0 break-words">{notice.text}</span>
    </div>
  );
}
