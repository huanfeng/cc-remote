import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowUpCircle, ChevronDown, Cpu, Monitor, RefreshCw, Sparkles, Terminal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/components/lib/utils';
import { t } from '@/lib/i18n';

export interface ComponentUpdate {
  id: string;
  name: string;
  current?: string | null;
  currentLabel?: string;
  latest?: string | null;
  message?: string;
  notes?: string | null;
  notesUrl?: string | null;
  busy?: boolean;
  spinning?: boolean;
  checkLabel?: string;
  check?(): void;
  install?: { label: string; run(): void };
}

export function displayVersion(version: string): string {
  return /^\d/.test(version) ? `v${version}` : version;
}

export function ReleaseNotesLink({ url }: { url?: string | null }) {
  if (!url) return null;
  try {
    const link = new URL(url);
    if (link.protocol === 'https:' && !link.username && !link.password) {
      return <a className="select-text text-ui-sm text-primary underline underline-offset-4" href={link.href} target="_blank" rel="noreferrer">{t('Release notes', '版本发布说明')}</a>;
    }
  } catch { /* Invalid upstream URL. */ }
  return null;
}

function VersionNotes({ version, name, notes, url }: { version: string; name: string; notes?: string | null; url?: string | null }) {
  const [preview, setPreview] = useState(false);
  const [pinned, setPinned] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancel = () => clearTimeout(timer.current);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => { if (pinned) content.current?.focus(); }, [pinned]);

  const schedule = (open: boolean) => {
    cancel();
    timer.current = setTimeout(() => setPreview(open), open ? 180 : 220);
  };
  const dismiss = () => {
    cancel();
    setPreview(false);
    setPinned(false);
  };
  const label = t(`${name} ${version} release notes`, `${name} ${version} 发布说明`);

  return <Popover open={pinned || preview} onOpenChange={open => { if (!open) dismiss(); }}>
    <PopoverTrigger asChild>
      <button ref={trigger} type="button" aria-label={label}
        className="inline-flex max-w-full items-center gap-0.5 rounded bg-primary/10 px-1.5 font-mono text-ui-sm leading-6 text-primary outline-offset-2 hover:underline focus-visible:outline-2"
        onPointerEnter={e => { if (e.pointerType === 'mouse' && !pinned) schedule(true); }}
        onPointerLeave={e => { if (e.pointerType === 'mouse' && !pinned) schedule(false); }}
        onClick={e => {
          e.preventDefault();
          cancel();
          setPreview(false);
          setPinned(!pinned);
        }}>
        <span className="min-w-0 break-all">{version}</span><ChevronDown aria-hidden className="size-3 shrink-0" />
      </button>
    </PopoverTrigger>
    <PopoverContent ref={content} align="end" sideOffset={6} collisionPadding={12} aria-label={label}
      className="w-[min(23rem,calc(100vw-1.5rem))] gap-2 p-3"
      onOpenAutoFocus={e => e.preventDefault()}
      onCloseAutoFocus={e => e.preventDefault()}
      onEscapeKeyDown={() => { if (pinned) trigger.current?.focus(); }}
      onPointerEnter={e => { if (e.pointerType === 'mouse') cancel(); }}
      onPointerLeave={e => { if (e.pointerType === 'mouse' && !pinned) schedule(false); }}>
      <div className="font-medium">{name} <span className="font-mono">{version}</span></div>
      {notes?.trim()
        ? <p tabIndex={0} className="max-h-[min(15rem,45vh)] select-text overflow-auto whitespace-pre-wrap break-words text-ui-sm text-muted-foreground">{notes}</p>
        : <p className="text-ui-sm text-muted-foreground">{t('No changelog provided.', '暂无更新说明。')}</p>}
      <ReleaseNotesLink url={url} />
    </PopoverContent>
  </Popover>;
}

export function ComponentUpdateRow({ component, installing }: { component: ComponentUpdate; installing?: boolean }) {
  const Icon = component.id === 'core' ? Cpu
    : component.id === 'desktop' ? Monitor
    : component.id === 'claude' ? Sparkles : Terminal;
  const checkLabel = component.checkLabel ?? t('Check for updates', '检查更新');
  let version: ReactNode = component.currentLabel ?? t('Not reported', '未报告');
  if (component.current) version = <span className="select-text font-mono tabular-nums text-foreground">{displayVersion(component.current)}</span>;

  return <div className="flex min-h-15 items-center gap-2 border-t border-border/60 px-2.5 py-2.5 first:border-t-0 sm:gap-3 sm:px-4">
    <span aria-hidden className={cn('grid size-8 shrink-0 place-items-center rounded-lg bg-surface text-foreground-subtle max-[360px]:hidden', component.id === 'claude' && 'text-warning')}>
      <Icon className="size-4" />
    </span>
    <div className="min-w-0 flex-1">
      <div className="break-words text-ui-base font-medium leading-snug">{component.name}</div>
      {component.message && <p className="mt-0.5 break-words text-ui-xs leading-snug text-foreground-subtle" role="status">{component.message}</p>}
    </div>
    <div className="flex max-w-[34%] shrink-0 flex-col items-end gap-0.5 text-right text-ui-sm text-foreground-subtle">
      <span className="max-w-full break-all">{version}</span>
      {component.latest && <VersionNotes key={component.latest} name={component.name} version={displayVersion(component.latest)} notes={component.notes} url={component.notesUrl} />}
    </div>
    {component.check && <div className="grid w-[6.75rem] shrink-0 grid-cols-[2.25rem_1fr] items-center gap-1 sm:w-[7.5rem] sm:gap-1.5">
      <Button type="button" size="icon-lg" variant="ghost" className="focus-visible:ring-2 focus-visible:ring-ring" title={checkLabel} aria-label={checkLabel} disabled={component.busy} onClick={component.check}>
        <RefreshCw aria-hidden className={cn('size-4', component.spinning && 'motion-safe:animate-spin')} />
      </Button>
      {component.install && <Button type="button" size="lg" variant="outline" className="gap-1 px-1.5 focus-visible:ring-2 focus-visible:ring-ring sm:px-2.5" title={component.install.label} disabled={component.busy || installing} onClick={component.install.run}>
        <ArrowUpCircle aria-hidden className="size-4" /><span>{t('Update', '更新')}</span><span className="sr-only"> {component.name}</span>
      </Button>}
    </div>}
  </div>;
}
