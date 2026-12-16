// Transcript marks between messages: the /clear and compaction dividers and
// the "model: sonnet → opus" line. What they read is in domain/contextMarks.ts.
import { ArrowRightIcon, ShieldIcon } from 'lucide-react';
import { contextMark, settingChange, type SettingChange } from '@/domain/contextMarks';
import { formatTokens } from '@/domain/contextReading';
import { compactSummary, type TranscriptEvent } from '@/domain/toolGroups';
import { dangerousPermission, providerOf } from '@/domain/providers';
import { permissionLabel } from '@/features/pickers/options';
import { CommandIcon, toneTextClass } from '@/features/commands/CommandVisual';
import { formatClock } from '@/domain/goal';
import { cn } from '@/components/lib/utils';
import { t } from '@/lib/i18n';
import { useConversation } from './context';

const clockOf = (at?: string) => {
  const d = new Date(at || '');
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
};

const duration = (seconds: number) => seconds < 60 ? t(`${seconds}s`, `${seconds} 秒`) : formatClock(seconds * 1000);

const Rule = ({ dashed }: { dashed?: boolean }) => <span className={cn('h-0 flex-1 border-t', dashed ? 'border-dashed border-destructive-surface-foreground/35' : 'border-border/70')} />;

/** Where the context was cleared (/clear) or compacted: a rule across the transcript with what changed. */
export function ContextDivider({ event }: { event: TranscriptEvent }) {
  const mark = contextMark(event.payload);
  const time = clockOf(event.createdAt);
  if (mark.kind === 'clear') {
    return (
      <div role="separator" aria-label={compactSummary(event.payload)} className="flex flex-col gap-0.5 py-1.5">
        <div className="flex items-center gap-2.5 text-ui-sm">
          <Rule dashed />
          <span className={cn('flex shrink-0 items-center gap-1.5 font-medium', toneTextClass('reset'))}>
            <CommandIcon icon="clear" />{t('New context', '新上下文')}
          </span>
          {time && <span className="shrink-0 text-foreground-subtlest tabular-nums">{time}</span>}
          <Rule dashed />
        </div>
        <p className="text-center text-ui-xs text-foreground-subtlest">{t('Claude no longer sees the messages above; they stay here for reference', 'Claude 已看不到以上消息，仅保留在这里供查看')}</p>
      </div>
    );
  }
  const seconds = typeof event.payload?.requestedSeconds === 'number' ? event.payload.requestedSeconds : undefined;
  const sizes = mark.pre !== undefined && mark.post !== undefined;
  return (
    <div role="separator" aria-label={compactSummary(event.payload)} className="flex items-center gap-2.5 py-1.5 text-ui-sm">
      <Rule />
      <span className="flex min-w-0 flex-wrap items-center justify-center gap-x-2 gap-y-0.5">
        <span className={cn('flex shrink-0 items-center gap-1.5 font-medium', toneTextClass('context'))}>
          <CommandIcon icon="compact" />{t('Context compacted', '上下文已压缩')}
        </span>
        {mark.trigger && (
          <span className="shrink-0 rounded bg-icon-purple/10 px-1 text-ui-xs text-icon-purple">
            {mark.trigger === 'manual' ? t('manual', '手动') : t('auto', '自动')}
          </span>
        )}
        {sizes && (
          <span className="flex shrink-0 items-center gap-1.5 text-foreground-subtle tabular-nums" title={`${mark.pre!.toLocaleString()} → ${mark.post!.toLocaleString()} tokens`}>
            {formatTokens(mark.pre!)}
            <ArrowRightIcon className="size-3 text-foreground-subtlest" />
            {formatTokens(mark.post!)}
            {mark.saved !== undefined && (
              <>
                <span className="relative h-1 w-12 overflow-hidden rounded-full bg-icon-purple/15" aria-hidden>
                  <span className="absolute inset-y-0 left-0 rounded-full bg-icon-purple/70" style={{ width: `${100 - mark.saved}%` }} />
                </span>
                <span className="text-success-surface-foreground">−{mark.saved}%</span>
              </>
            )}
          </span>
        )}
        {!sizes && mark.pre !== undefined && <span className="shrink-0 text-foreground-subtle tabular-nums">{t(`from ${formatTokens(mark.pre)}`, `原 ${formatTokens(mark.pre)}`)}</span>}
        {seconds !== undefined && <span className="shrink-0 text-foreground-subtlest">{t(`took ${duration(seconds)}`, `用时 ${duration(seconds)}`)}</span>}
        {time && <span className="shrink-0 text-foreground-subtlest tabular-nums">{time}</span>}
      </span>
      <Rule />
    </div>
  );
}

const SETTING_LABEL: Record<SettingChange['name'], () => string> = {
  model: () => t('Model', '模型'),
  effort: () => t('Effort', '推理强度'),
  'permission-mode': () => t('Permissions', '权限模式'),
};

/** "Model  sonnet → opus": the session's model, effort or permission mode changed here. */
export function SettingNotice({ event }: { event: TranscriptEvent }) {
  const { session } = useConversation();
  const change = settingChange(event.payload);
  if (!change) return null;
  const provider = providerOf(session);
  const show = (value: string) => change.name === 'permission-mode' ? permissionLabel(value, provider) : value || t('Default', '默认');
  const danger = change.name === 'permission-mode' && !!change.to && dangerousPermission(change.to, provider);
  const time = clockOf(event.createdAt);
  return (
    <div className="flex items-center justify-center gap-1.5 py-0.5 text-ui-sm text-foreground-subtlest">
      {change.name === 'permission-mode'
        ? <ShieldIcon className={cn('size-3.5', danger ? 'text-destructive' : toneTextClass('model'))} />
        : <CommandIcon icon={change.name} className={toneTextClass('model')} />}
      <span>{SETTING_LABEL[change.name]()}</span>
      <span className="text-foreground-subtle">{show(change.from)}</span>
      <ArrowRightIcon className="size-3" />
      <span className={cn('font-medium', danger ? 'text-destructive' : 'text-foreground')}>{show(change.to)}</span>
      {time && <span className="ml-1 tabular-nums">{time}</span>}
    </div>
  );
}
