// How the page is getting to its host: the steps running now (the address probes and the entry run side by
// side) and the log of what happened, kept across reloads. Shown while connecting and in the host settings.
import { useEffect, useRef, useState } from 'react';
import { ChevronRight, CircleX, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/components/lib/utils';
import { CopyButton } from '@/features/dialogs/common';
import { clearConnectionLog, logText, logTime, maskAddresses, useConnectionLog, type LogLevel } from '@/lib/connectionLog';
import { FRONTEND_VERSION } from '@/lib/hosts';
import { t } from '@/lib/i18n';
import { useHiddenAddresses } from './parts';

const tone: Record<LogLevel, string> = {
  info: 'text-foreground-subtle',
  ok: 'text-success',
  warn: 'text-warning',
  error: 'text-destructive',
};

const useMask = () => {
  const [hidden] = useHiddenAddresses();
  return (text: string) => (hidden ? maskAddresses(text, t('[address hidden]', '[地址已隐藏]')) : text);
};

/** Where connecting stands, in a box that keeps its height whatever happens inside it, so the buttons and the
 * address list under it stay where they are: the state on top ("connecting, try N" or the error, cut to three
 * lines, its whole text in the log), an optional hint, then the steps running now, scrolling inside the box. */
export function ConnectionStatus({ connecting, error, hint }: { connecting: boolean; error?: string; hint?: string }) {
  const steps = useConnectionLog(s => s.steps);
  const attempt = useConnectionLog(s => s.attempt);
  const mask = useMask();
  const [, tick] = useState(0);
  // The elapsed time of each step counts up while it runs.
  useEffect(() => {
    if (!steps.length) return;
    const id = window.setInterval(() => tick(n => n + 1), 500);
    return () => window.clearInterval(id);
  }, [steps.length]);
  return (
    <div role="status" data-testid="connection-status"
      className="flex h-[9.5rem] flex-col gap-1.5 overflow-hidden rounded-lg border border-border/70 bg-surface/40 px-3 py-2.5 text-ui-sm">
      {connecting ? (
        <p className="flex shrink-0 items-center gap-2 text-foreground-subtle">
          <Spinner className="size-3.5" />
          {attempt > 1 ? t(`Connecting… (try ${attempt})`, `正在连接…（第 ${attempt} 次尝试）`) : t('Connecting…', '正在连接…')}
        </p>
      ) : error ? (
        <p role="alert" title={mask(error)} className="flex shrink-0 items-start gap-2 leading-5 text-destructive">
          <CircleX className="mt-[3px] size-3.5 shrink-0" />
          <span className="line-clamp-3 min-w-0 [overflow-wrap:anywhere]">{mask(error)}</span>
        </p>
      ) : null}
      {hint && <p className="shrink-0 truncate text-ui-xs text-foreground-subtlest">{hint}</p>}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {steps.map(step => (
          <p key={step.id} className="flex items-start gap-2 text-ui-xs leading-5 text-foreground-subtle">
            <Spinner className="mt-1 size-3 shrink-0" />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{mask(step.text)}</span>
            <span className="shrink-0 tabular-nums text-foreground-subtlest">{((Date.now() - step.at) / 1000).toFixed(1)} s</span>
          </p>
        ))}
      </div>
    </div>
  );
}

/** The log, folded by default; copy puts it in a report. */
export function ConnectionLogPanel({ defaultOpen = false, className }: { defaultOpen?: boolean; className?: string }) {
  const entries = useConnectionLog(s => s.entries);
  const steps = useConnectionLog(s => s.steps);
  const [open, setOpen] = useState(defaultOpen);
  const mask = useMask();
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const el = list.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [open, entries.length]);
  const header = `CC Remote ${FRONTEND_VERSION} · ${navigator.userAgent}`;
  const running = steps.map(s => `${logTime(s.at)} … ${s.text}`).join('\n');
  const text = mask(logText(entries, header) + (running ? `\n# ${t('running', '进行中')}\n${running}` : ''));
  return (
    <div className={cn('flex flex-col gap-2', className)}>
      <div className="flex items-center gap-1">
        <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-1 text-left text-ui-sm font-medium text-foreground-subtle hover:text-foreground">
          <ChevronRight className={cn('size-3.5 shrink-0 transition-transform', open && 'rotate-90')} />
          {t('Connection log', '连接日志')}
          <span className="font-normal text-foreground-subtlest">({entries.length})</span>
        </button>
        {open && <>
          <CopyButton text={text} label={t('Copy log', '复制日志')} />
          <Button variant="ghost" size="icon-sm" aria-label={t('Clear log', '清空日志')} title={t('Clear log', '清空日志')} onClick={clearConnectionLog}><Trash2 /></Button>
        </>}
      </div>
      {open && (entries.length ? (
        <ol ref={list} className="max-h-72 overflow-auto rounded-lg border border-border/70 bg-surface px-2.5 py-2 font-mono text-[11px] leading-[1.55]">
          {entries.map((e, i) => (
            <li key={`${e.at}-${i}`} className="flex gap-2">
              <span className="shrink-0 tabular-nums text-foreground-subtlest">{logTime(e.at)}</span>
              <span className={cn('min-w-0 break-all', tone[e.level])}>{mask(e.text)}</span>
            </li>
          ))}
        </ol>
      ) : <p className="text-ui-xs text-foreground-subtlest">{t('Nothing logged yet.', '暂无记录。')}</p>)}
    </div>
  );
}
