// The archive, opened from the sidebar instead of unfolding in the list:
// a searchable, filterable list of archived sessions to open or restore.
import { useMemo, useState } from 'react';
import { ArchiveRestore, MessageSquare, Search, SquareTerminal } from 'lucide-react';
import { useBackend } from '@/backend/backend';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/components/lib/utils';
import { conversationOrder, conversationTime } from '@/domain/conversationTime';
import { hostProviders, providerName, providerOf } from '@/domain/providers';
import { SurfaceShell } from '@/features/dialogs/SurfaceShell';
import { ProviderIcon } from '@/features/session/ProviderIcon';
import { folderName } from '@/features/session/status';
import { archiveSessions } from '@/features/sidebar/Sidebar';
import { useNow } from '@/lib/hooks';
import { lang, t } from '@/lib/i18n';
import { overlayHistory } from '@/lib/overlayHistory';
import { select, useApp } from '@/store/app';
import { EMPTY_ARCHIVE_FILTER, filterArchived, type ArchiveFilter } from './archiveFilter';

function Chips<T extends string | number>({ label, value, options, onChange }: {
  label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap items-center gap-1">
      <span className="mr-1 text-ui-xs text-foreground-subtlest">{label}</span>
      {options.map(o => (
        <button key={String(o.value)} type="button" aria-pressed={o.value === value} onClick={() => onChange(o.value)}
          className={cn('h-6 rounded-md px-2 text-ui-xs transition-colors',
            o.value === value ? 'bg-selected font-medium text-foreground' : 'text-foreground-subtle hover:bg-surface-hover hover:text-foreground')}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function ArchiveDialog({ open, onOpenChange, mobile }: { open: boolean; onOpenChange(open: boolean): void; mobile: boolean }) {
  const backend = useBackend();
  const sessions = useApp(s => s.sessions);
  const info = useApp(s => s.info);
  const now = useNow(60_000);
  const [filter, setFilter] = useState<ArchiveFilter>(EMPTY_ARCHIVE_FILTER);
  const archived = useMemo(() => conversationOrder(sessions.filter(s => s.archived)), [sessions]);
  const shown = useMemo(() => filterArchived(archived, filter, now), [archived, filter, now]);
  const providers = hostProviders(info);
  const patch = (p: Partial<ArchiveFilter>) => setFilter(f => ({ ...f, ...p }));
  const filtered = filter.query.trim() !== '' || filter.provider !== 'all' || filter.mode !== 'all' || filter.days > 0;

  const openSession = (id: string) => overlayHistory().afterClose(() => select({ kind: 'session', id }));
  const dismissAndOpen = (id: string) => { openSession(id); onOpenChange(false); };

  return (
    <SurfaceShell open={open} mobile={mobile} onOpenChange={onOpenChange} className="sm:max-w-xl"
      title={t(`Archived sessions (${archived.length})`, `已归档会话（${archived.length}）`)}
      description={filtered ? t(`${shown.length} match`, `符合条件 ${shown.length} 个`) : undefined}>
      <div className="flex flex-col gap-2 pb-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-foreground-subtlest" />
          <Input value={filter.query} onChange={e => patch({ query: e.target.value })} className="pl-8"
            placeholder={t('Search title or folder', '搜索标题或目录')} aria-label={t('Search archived sessions', '搜索已归档会话')} />
        </div>
        <Chips label={t('Engine', '引擎')} value={filter.provider}
          options={[{ value: 'all', label: t('All', '全部') }, ...providers.map(p => ({ value: p as string, label: providerName(p) }))]}
          onChange={provider => patch({ provider })} />
        <Chips label={t('Form', '形态')} value={filter.mode}
          options={[{ value: 'all', label: t('All', '全部') }, { value: 'managed', label: t('Managed', '托管') }, { value: 'terminal', label: t('Terminal', '终端') }]}
          onChange={mode => patch({ mode })} />
        <Chips label={t('Last active', '最近对话')} value={filter.days}
          options={[{ value: 0, label: t('Any', '不限') }, { value: 7, label: t('7+ days ago', '7 天前') }, { value: 30, label: t('30+ days ago', '30 天前') }, { value: 90, label: t('90+ days ago', '90 天前') }]}
          onChange={days => patch({ days })} />
      </div>
      {!archived.length && <p role="status" className="py-8 text-center text-ui-sm text-foreground-subtle">{t('No archived sessions', '没有已归档的会话')}</p>}
      {archived.length > 0 && !shown.length && (
        <p role="status" className="py-8 text-center text-ui-sm text-foreground-subtle">
          {t('No sessions match', '没有符合条件的会话')}{' '}
          <Button variant="link" size="sm" onClick={() => setFilter(EMPTY_ARCHIVE_FILTER)}>{t('Clear filters', '清除筛选')}</Button>
        </p>
      )}
      {shown.length > 0 && (
        <ul className="divide-y divide-border/60 overflow-hidden rounded-lg border border-border/60">
          {shown.map(s => {
            const time = conversationTime(s, now, lang);
            return (
              <li key={s.id} className="flex items-center gap-2 pr-1.5 hover:bg-surface-hover">
                <button type="button" onClick={() => dismissAndOpen(s.id)} className={cn('min-w-0 flex-1 px-3 text-left', mobile ? 'py-2.5' : 'py-2')}>
                  <span className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-ui-base">{s.title}</span>
                    <span className="shrink-0 whitespace-nowrap text-ui-xs text-foreground-subtlest" title={time.title}>{time.label}</span>
                  </span>
                  <span className="flex items-center gap-1.5 text-ui-xs text-foreground-subtlest">
                    <span className="flex shrink-0 items-center gap-1" title={`${providerName(providerOf(s))} · ${s.mode === 'terminal' ? t('Terminal', '终端') : t('Managed', '托管')}`}>
                      <ProviderIcon provider={providerOf(s)} className="size-3" />
                      {s.mode === 'terminal' ? <SquareTerminal className="size-3" /> : <MessageSquare className="size-3" />}
                    </span>
                    <span className="truncate" title={s.cwd}>{folderName(s.cwd)}</span>
                  </span>
                </button>
                <Button variant="ghost" size={mobile ? 'icon-lg' : 'icon-sm'} aria-label={t(`Restore ${s.title}`, `取消归档 ${s.title}`)} title={t('Restore', '取消归档')}
                  onClick={() => void archiveSessions(backend, [s], false)}>
                  <ArchiveRestore className="size-4" />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </SurfaceShell>
  );
}
