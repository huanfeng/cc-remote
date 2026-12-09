// Subagents, background commands and teammates of one session. Desktop: a
// sheet from the right; phones: a bottom sheet. A task opens its own dialog.
import { useEffect, useRef, useState } from 'react';
import { Dialog as DialogPrimitive } from 'radix-ui';
import { Dialog, DialogContent, DialogFooter, DialogTitle } from '@/components/ui/dialog';
import { Activity, Bot, ChevronRight, SquareTerminal, Users, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { BottomSheet, BottomSheetContent, BottomSheetTitle } from '@/components/mobile-ui/bottom-sheet';
import { cn } from '@/components/lib/utils';
import { useBackend } from '@/backend/backend';
import type { TaskInfo } from '@/backend/types';
import { useApp } from '@/store/app';
import { useNow } from '@/lib/hooks';
import { locale, t } from '@/lib/i18n';
import { compactNumber, durationText } from './usageMath';
import { ErrorText, errorMessage } from '@/features/dialogs/common';
import { TOUCH } from '@/features/dialogs/SurfaceShell';
import { taskGroups, taskKind as kindOf, taskRunning as running } from '@/domain/taskGroups';

const KINDS = {
  running: { label: () => t('Running', '运行中'), icon: Activity },
  agent: { label: () => t('Subagents', '子代理'), icon: Bot },
  command: { label: () => t('Background commands', '后台命令'), icon: SquareTerminal },
  teammate: { label: () => t('Teammates', '队友'), icon: Users },
};

function taskTitle(task: TaskInfo) {
  const description = task.description?.trim();
  if (description) return description;
  switch (kindOf(task)) {
    case 'command': return t('Background command', '后台命令');
    case 'teammate': return t('Teammate', '队友');
    case 'agent': return t('Subagent', '子代理');
  }
}

function statusText(s: string) {
  switch (s) {
    case 'running': case 'in_progress': return t('Running', '运行中');
    case 'pending': return t('Pending', '等待中');
    case 'completed': return t('Done', '已完成');
    case 'failed': case 'error': return t('Failed', '失败');
    case 'killed': case 'stopped': case 'cancelled': return t('Stopped', '已停止');
    case 'interrupted': return t('Interrupted', '已中断');
    case 'idle': return t('Idle', '空闲');
    default: return s;
  }
}

const statusDot = (s: string) =>
  running(s) ? 'bg-icon-blue animate-pulse' : s === 'completed' ? 'bg-success' : s === 'failed' || s === 'error' ? 'bg-destructive' : 'bg-foreground-subtlest';

export function TaskPanel({ open, onOpenChange, mobile, id }: { open: boolean; onOpenChange: (o: boolean) => void; mobile: boolean; id: string }) {
  const backend = useBackend();
  const session = useApp(s => s.sessions.find(x => x.id === id));
  const [tasks, setTasks] = useState<TaskInfo[]>();
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<TaskInfo>();
  const taskButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let live = true;
    const load = () => backend.tasks(id).then(l => { if (live) { setTasks(l); setError(''); } }, e => { if (live) setError(errorMessage(e)); });
    void load();
    const timer = window.setInterval(load, 3000);
    return () => { live = false; window.clearInterval(timer); };
  }, [backend, id]);

  const closePanel = (next: boolean) => {
    if (!next) {
      taskButton.current = null;
      setSelected(undefined);
    }
    onOpenChange(next);
  };

  const locate = (toolUseId: string) => {
    closePanel(false);
    // After the panel has closed, so focus returns to the conversation first.
    window.setTimeout(() => window.dispatchEvent(new CustomEvent('cc-locate-call', { detail: { toolUseId } })), 60);
  };

  const count = tasks?.filter(x => running(x.status)).length ?? 0;
  const title = t('Tasks', '任务');
  const task = tasks?.find(candidate => candidate.id === selected?.id) ?? selected;
  const body = <>
    <TaskList tasks={tasks} error={error} onPick={(item, button) => {
      taskButton.current = button;
      setSelected(item);
    }} mobile={mobile} />
    <TaskDetails
      task={task}
      open={open && !!task}
      onClose={() => setSelected(undefined)}
      onRestoreFocus={() => taskButton.current?.focus()}
      onLocate={locate}
      mobile={mobile}
    />
  </>;

  if (mobile) {
    return (
      <BottomSheet open={open} onOpenChange={closePanel}>
        <BottomSheetContent aria-describedby={undefined} className="max-w-none">
          <div className="flex items-center gap-2 px-4 pb-2 pt-3">
            <BottomSheetTitle>{title}</BottomSheetTitle>
            {count > 0 && <span className="rounded-full bg-progress-surface px-2 text-ui-xs font-medium text-progress-surface-foreground">{t(`${count} running`, `${count} 个运行中`)}</span>}
          </div>
          <div className={cn('min-h-0 flex-1 overflow-y-auto px-3 pb-2', TOUCH)}>{body}</div>
        </BottomSheetContent>
      </BottomSheet>
    );
  }

  return (
    <Dialog open={open} onOpenChange={closePanel}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/20 duration-150 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          className="fixed inset-y-2 right-2 z-50 flex w-[400px] max-w-[calc(100vw-1rem)] flex-col overflow-hidden rounded-2xl border border-popover-border bg-popover text-foreground shadow-2xl outline-none duration-200 data-open:animate-in data-open:slide-in-from-right-8 data-open:fade-in-0 data-closed:animate-out data-closed:slide-out-to-right-8 data-closed:fade-out-0 [app-region:no-drag]"
        >
          <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border/60 pl-4 pr-2">
            <DialogPrimitive.Title className="text-ui-lg font-semibold">{title}</DialogPrimitive.Title>
            {count > 0 && <span className="rounded-full bg-progress-surface px-2 text-ui-xs font-medium text-progress-surface-foreground">{t(`${count} running`, `${count} 个运行中`)}</span>}
            <span className="min-w-0 flex-1 truncate text-right text-ui-sm text-foreground-subtlest">{session?.title}</span>
            <DialogPrimitive.Close asChild>
              <Button variant="ghost" size="icon-sm" aria-label={t('Close', '关闭')}><X className="size-4" /></Button>
            </DialogPrimitive.Close>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-2">{body}</div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </Dialog>
  );
}

type PickTask = (task: TaskInfo, button: HTMLButtonElement) => void;

function TaskDetails({ task, open, onClose, onRestoreFocus, onLocate, mobile }: {
  task?: TaskInfo;
  open: boolean;
  onClose: () => void;
  onRestoreFocus: () => void;
  onLocate: (toolUseId: string) => void;
  mobile: boolean;
}) {
  if (!task) return null;
  const timestamp = (value?: string) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString(locale) : undefined;
  const fields = [
    [t('Status', '状态'), statusText(task.status)],
    [t('Task ID', '任务 ID'), task.id],
    [t('Subagent type', '子代理类型'), task.subagentType],
    [t('Started', '开始时间'), timestamp(task.startedAt)],
    [t('Ended', '结束时间'), timestamp(task.endedAt)],
    [t('Duration', '耗时'), task.durationMs == null ? undefined : durationText(task.durationMs / 1000)],
    [t('Tool calls', '工具调用次数'), task.toolUses?.toLocaleString(locale)],
    [t('Tokens', 'Token 数'), task.tokens?.toLocaleString(locale)],
    [t('Last tool', '最近工具'), task.lastTool],
    [t('Progress', '进度'), task.progress],
    [t('Summary', '摘要'), task.summary],
  ];
  const toolUseId = task.toolUseId;
  const isCommand = kindOf(task) === 'command';
  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
      <DialogContent
        aria-describedby={undefined}
        onCloseAutoFocus={event => {
          event.preventDefault();
          onRestoreFocus();
        }}
        className={cn('flex max-h-[85dvh] flex-col overflow-hidden sm:max-w-lg', mobile && TOUCH)}
      >
        {/* A command line is not a name: keep it out of the bold title, in a bounded code block. */}
        <DialogTitle className="break-words pr-10 text-ui-lg font-semibold">{isCommand ? t('Background command', '后台命令') : taskTitle(task)}</DialogTitle>
        {isCommand && task.description?.trim() && (
          <pre className="max-h-32 shrink-0 overflow-auto whitespace-pre-wrap break-all rounded-md bg-surface px-2.5 py-2 font-mono text-ui-xs text-foreground-subtle">{task.description.trim()}</pre>
        )}
        <dl className="min-h-0 space-y-3 overflow-y-auto overscroll-contain">
          {fields.map(([label, value]) => value && (
            <div key={label} className="grid gap-1">
              <dt className="text-ui-xs font-medium text-foreground-subtle">{label}</dt>
              <dd className="whitespace-pre-wrap break-words text-ui-sm">{value}</dd>
            </div>
          ))}
        </dl>
        {toolUseId && (
          <DialogFooter>
            <Button variant="outline" onClick={() => onLocate(toolUseId)}>{t('Locate in conversation', '定位到会话')}</Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function TaskList({ tasks, error, onPick, mobile }: { tasks?: TaskInfo[]; error: string; onPick: PickTask; mobile: boolean }) {
  useNow(1000);
  if (error && !tasks) return <div className="p-2"><ErrorText>{error}</ErrorText></div>;
  if (!tasks) return <div className="flex h-32 items-center justify-center"><Spinner className="size-5 text-foreground-subtle" /></div>;
  if (!tasks.length) {
    return (
      <div className="flex flex-col items-center gap-1 px-6 py-12 text-center">
        <Bot className="size-5 text-foreground-subtlest" />
        <p className="text-ui-base text-foreground-subtle">{t('No tasks in this session', '此会话没有任务')}</p>
        <p className="text-ui-sm text-foreground-subtlest">{t('Subagents, background commands and teammates show up here.', '子代理、后台命令和队友会显示在这里。')}</p>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {taskGroups(tasks).map(({ kind, tasks: list }) => {
        const { label, icon: Icon } = KINDS[kind];
        return (
          <section key={kind}>
            <h3 className="flex items-center gap-1.5 px-2 pb-1 pt-1 text-ui-xs font-medium text-foreground-subtlest">
              <Icon className="size-3.5" /> {label()} <span className="tabular-nums">{list.length}</span>
            </h3>
            <div className="flex flex-col gap-px">
              {list.map(task => <TaskRow key={task.id} task={task} onPick={onPick} mobile={mobile} showKind={kind === 'running'} />)}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function TaskRow({ task, onPick, mobile, showKind }: { task: TaskInfo; onPick: PickTask; mobile: boolean; showKind: boolean }) {
  const live = running(task.status);
  const started = Date.parse(task.startedAt);
  const elapsed = task.durationMs ?? (Number.isFinite(started) ? (task.endedAt ? Date.parse(task.endedAt) : Date.now()) - started : NaN);
  const meta = [
    showKind ? KINDS[kindOf(task)].label() : '',
    task.subagentType,
    task.background ? t('background', '后台') : kindOf(task) === 'agent' ? t('foreground', '前台') : '',
    Number.isFinite(elapsed) ? durationText(elapsed / 1000) : '',
    task.toolUses ? t(`${task.toolUses} tools`, `${task.toolUses} 次工具`) : '',
    task.tokens ? `${compactNumber(task.tokens)} tokens` : '',
  ].filter(Boolean);
  const detail = live ? task.progress || task.lastTool : task.summary || task.progress;
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      onClick={event => onPick(task, event.currentTarget)}
      className={cn(
        'flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left transition-colors hover:bg-surface-hover',
        mobile && 'min-h-12 py-2.5',
      )}
    >
      <span className="mt-[7px] flex size-2 shrink-0 items-center justify-center"><span className={cn('size-[7px] rounded-full', statusDot(task.status))} /></span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-ui-base text-foreground">{taskTitle(task)}</span>
          <span className={cn('shrink-0 text-ui-xs', live ? 'text-icon-blue' : 'text-foreground-subtlest')}>{statusText(task.status)}</span>
        </span>
        {meta.length > 0 && <span className="block truncate text-ui-xs text-foreground-subtlest">{meta.join(' · ')}</span>}
        {detail && (
          <span className={cn('mt-1 block truncate rounded-md bg-surface px-2 py-1 text-ui-xs text-foreground-subtle', kindOf(task) === 'command' && 'font-mono')}>{detail}</span>
        )}
      </span>
      <ChevronRight className="mt-1 size-3.5 shrink-0 text-foreground-subtlest" />
    </button>
  );
}
