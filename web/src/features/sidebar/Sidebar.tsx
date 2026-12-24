// The session navigator. On desktop it is the left column; on phones the same
// component is the home page (and the drawer over a conversation).
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, Archive, ArchiveRestore, ChevronDown, ChevronRight, Copy, Eraser, ExternalLink, Hash, History, Info, Link, LogOut, MessageSquare, MoreHorizontal, Palette, PanelLeftClose, Pencil, Pin, PinOff, Plus, Search, Settings, SquareTerminal, Trash2, X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/components/lib/utils';
import { useBackend, type Backend } from '@/backend/backend';
import type { NativeSession, Provider, Session } from '@/backend/types';
import { hasFeature, select, selectionKey, useApp, type Selection, type Surface } from '@/store/app';
import { releaseSession, useTranscripts } from '@/store/transcripts';
import { usePrefs } from '@/lib/prefs';
import { hostKey } from '@/lib/hosts';
import { browserSessionUrl } from '@/lib/sessionLinks';
import { toast } from '@/components/ui/toast';
import { t, lang } from '@/lib/i18n';
import { useNow } from '@/lib/hooks';
import { conversationOrder, conversationTime } from '@/domain/conversationTime';
import { copyText } from '@/domain/clipboard';
import { engineSupports, providerName, providerOf, shownProviders } from '@/domain/providers';
import { ProviderIcon } from '@/features/session/ProviderIcon';
import { folderName, sessionMeta, shortPath, sessionStatusLabel, statusTone, toneDot } from '@/features/session/status';
import { closeSessionPage } from '@/features/session/closeSessionPage';
import { exitSession } from '@/features/session/exitSession';
import { HostSwitcher } from './HostSwitcher';
import { useNativeSessions } from './useNativeSessions';
import { ARCHIVE_AGES, busy, doneSessions, idleSessions, olderThanDays, inProgressSessions, projectGroups, projectSessionPage, type ProjectGroup } from './projectGroups';
import { useCompletionRead } from '@/store/completionRead';
import { displaySession, isCompletionPending } from '@/domain/completionRead';
import { useProjectShellWorkspace } from '@/features/projectShell/ProjectShellWorkspace';
import { isOpenProjectShell, matchesShellPath } from '@/features/projectShell/projectShellStatus';
import { AppearanceMenu } from '@/features/settings/AppearanceMenu';
import { DESKTOP } from '@/platform/desktop';

const PAGE = 200;

export function Sidebar({ variant = 'desktop', onClose }: { variant?: 'desktop' | 'mobile'; onClose?: () => void }) {
  const tab = useApp(s => s.sidebarTab);
  const set = useApp(s => s.set);
  const open = useApp(s => s.open);
  const setPrefs = usePrefs(s => s.set);
  const cached = useTranscripts(s => Object.keys(s.byKey).length);
  const canArchive = useApp(s => hasFeature(s.info, 'archive'));
  const [query, setQuery] = useState('');
  const mobile = variant === 'mobile';

  return (
    <div data-sidebar className="flex h-full min-h-0 flex-col bg-background-win-alt text-foreground">
      {/* Brand / host row; the desktop workspace owns the window title bar. */}
      <div className={cn('flex shrink-0 items-center gap-1 px-2', mobile ? 'h-14 pt-safe' : 'h-12')}>
        <HostSwitcher />
        <div className="flex-1" />
        {!mobile && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-sm" aria-label={t('Collapse sidebar', '收起侧栏')} onClick={() => setPrefs({ sidebarCollapsed: true })}>
                <PanelLeftClose className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t('Collapse sidebar', '收起侧栏')} · Ctrl B</TooltipContent>
          </Tooltip>
        )}
        {onClose && (
          <Button variant="ghost" size="icon-lg" aria-label={t('Close', '关闭')} onClick={onClose} className="size-10">
            <X className="size-4" />
          </Button>
        )}
      </div>

      <div className="flex shrink-0 flex-col gap-0.5 px-2 pb-2">
        <NavButton mobile={mobile} icon={<Plus className="size-4" />} label={t('New session', '新建会话')} shortcut="Ctrl N" onClick={() => open({ type: 'new-session' })} />
        <NavButton mobile={mobile} icon={<Search className="size-4" />} label={t('Search', '搜索')} shortcut="Ctrl K" onClick={() => open({ type: 'palette' })} />
        <NavButton mobile={mobile} icon={<SquareTerminal className="size-4" />} label={t('Running terminals', '运行中的终端')} onClick={() => open({ type: 'running-terminals' })} />
      </div>

      <div role="tablist" className="mx-2 flex shrink-0 items-center gap-1 border-t border-border/60 pt-2">
        <TabButton mobile={mobile} active={tab === 'sessions'} onClick={() => set({ sidebarTab: 'sessions' })}>{t('Sessions', '会话')}</TabButton>
        <TabButton mobile={mobile} active={tab === 'history'} onClick={() => set({ sidebarTab: 'history' })}>{t('Native history', '原生历史')}</TabButton>
        <div className="flex-1" />
        {canArchive && <GlobalMenu mobile={mobile} />}
        {cached > 0 && (
          <span className="px-1 text-ui-xs text-foreground-subtlest" title={t('Conversations kept in memory for instant switching', '保存在内存中、可即时切换的会话')}>
            {t(`${cached} cached`, `已缓存 ${cached}`)}
          </span>
        )}
      </div>

      <div className="px-2 pt-1.5 pb-1">
        <label className={cn('flex items-center gap-1.5 rounded-md bg-surface px-2 text-foreground-subtle focus-within:bg-input-focused focus-within:ring-1 focus-within:ring-border', mobile ? 'h-10' : 'h-7')}>
          <Search className="size-3.5 shrink-0" />
          <input
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => { if (e.key === 'Escape' && query) { e.preventDefault(); setQuery(''); } }}
            placeholder={t('Filter by title or path', '按标题或路径筛选')}
            aria-label={t('Filter sessions', '筛选会话')}
            className={cn('min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-foreground-subtlest', mobile ? 'text-mobile-input-safe' : 'text-ui-sm')}
          />
        </label>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {tab === 'sessions' ? <SessionList query={query} mobile={mobile} /> : <HistoryList query={query} mobile={mobile} />}
      </div>

      <div className="flex shrink-0 items-center gap-0.5 border-t border-border/60 px-2 pt-1.5 pb-[max(0.375rem,env(safe-area-inset-bottom))]">
        <FooterButton mobile={mobile} icon={<Settings className="size-4" />} label={t('Settings', '设置')} onClick={() => open({ type: 'settings' })} />
        <FooterButton mobile={mobile} icon={<Activity className="size-4" />} label={t('Status', '状态')} onClick={() => open({ type: 'status' })} />
        <AppearanceMenu mobile={mobile} trigger={<FooterButton mobile={mobile} icon={<Palette className="size-4" />} label={t('Theme', '主题')} />} />
      </div>
    </div>
  );
}

/** Archive idle sessions, all or only those untouched for a number of days. */
function ArchiveIdleMenu({ idle }: { idle: Session[] }) {
  const backend = useBackend();
  const now = useNow(60_000);
  const label = (days: number) => days === 0 ? t('All idle sessions', '全部空闲会话') : t(`Idle for ${days}+ days`, `${days} 天前的空闲会话`);
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger disabled={!idle.length}>
        <Archive className="size-3.5" /> {t('Archive idle sessions', '归档空闲会话')}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        {ARCHIVE_AGES.map(days => {
          const list = olderThanDays(idle, days, now);
          return (
            <DropdownMenuItem key={days} disabled={!list.length} disabledReason={t('No matching idle sessions', '没有符合条件的空闲会话')}
              onSelect={() => void archiveSessions(backend, list, true, true)}>
              {label(days)}（{list.length}）
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** Host-wide archive actions, next to the tabs. */
function GlobalMenu({ mobile }: { mobile: boolean }) {
  const sessions = useApp(s => s.sessions);
  const records = useCompletionRead(s => s.records);
  const idle = useMemo(() => idleSessions(sessions, s => isCompletionPending(s, records[hostKey(s.id)])), [sessions, records]);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size={mobile ? 'icon-lg' : 'icon-xs'} aria-label={t('All sessions actions', '全部会话操作')} className="text-foreground-subtlest">
          <MoreHorizontal className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <ArchiveIdleMenu idle={idle} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function NavButton({ icon, label, shortcut, onClick, mobile }: { icon: React.ReactNode; label: string; shortcut?: string; onClick: () => void; mobile?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn('group flex items-center gap-2 rounded-lg px-2 text-left text-ui-base text-foreground hover:bg-surface-hover', mobile ? 'h-10' : 'h-8')}
    >
      <span className="text-foreground-subtle group-hover:text-foreground">{icon}</span>
      <span className="flex-1 truncate">{label}</span>
      {shortcut && !mobile && <span className="text-ui-xs text-foreground-subtlest">{shortcut}</span>}
    </button>
  );
}

function TabButton({ active, children, onClick, mobile }: { active: boolean; children: React.ReactNode; onClick: () => void; mobile?: boolean }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        'rounded-md px-2 text-ui-sm font-medium transition-colors',
        mobile ? 'h-9 px-3' : 'h-6',
        active ? 'bg-selected text-foreground' : 'text-foreground-subtle hover:text-foreground',
      )}
    >
      {children}
    </button>
  );
}

function FooterButton({ icon, label, mobile, className, ...props }: React.ComponentProps<'button'> & { icon: React.ReactNode; label: string; mobile?: boolean }) {
  return (
    <button type="button" {...props} className={cn(
      'flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-lg px-1 text-ui-sm text-foreground-subtle hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-surface-hover aria-expanded:text-foreground [&_svg]:shrink-0',
      mobile ? 'h-10' : 'h-8', className,
    )}>
      {icon}
      <span className="truncate">{label}</span>
    </button>
  );
}

function matches(q: string, ...fields: (string | undefined)[]) {
  if (!q) return true;
  const needle = q.toLowerCase();
  return fields.some(f => f?.toLowerCase().includes(needle));
}

/** Sessions grouped by project folder, like Codex/ZCode's project sections. */
function SessionList({ query, mobile }: { query: string; mobile: boolean }) {
  const terminal = useProjectShellWorkspace();
  const sessions = useApp(s => s.sessions);
  const records = useCompletionRead(s => s.records);
  const loaded = useApp(s => s.sessionsLoaded);
  const selection = useApp(s => s.selection);
  const canArchive = useApp(s => hasFeature(s.info, 'archive'));
  const openSurface = useApp(s => s.open);
  const collapsed = usePrefs(s => s.collapsedProjects);
  const pinned = usePrefs(s => s.pinnedProjects);
  const setPrefs = usePrefs(s => s.set);
  const clocks = useRef(new Map<string, number>());
  const [limit, setLimit] = useState(PAGE);
  // Groups whose older sessions are unfolded; per visit, like Codex's "show more".
  const [unfolded, setUnfolded] = useState<Record<string, boolean>>({});
  // A virtual section has no project path and must not write project preferences.
  const [progressCollapsed, setProgressCollapsed] = useState(false);
  const [doneCollapsed, setDoneCollapsed] = useState(false);
  const now = useNow(30_000);
  const currentKey = selectionKey(selection);

  const matched = useMemo(() => sessions.filter(s => matches(query, s.title, s.cwd)), [sessions, query]);
  // A search also finds archived sessions; otherwise they wait in their own section.
  const ordered = useMemo(
    () => conversationOrder(query ? matched : matched.filter(s => !s.archived), clocks.current),
    [matched, query],
  );
  const archived = useMemo(() => (query ? [] : conversationOrder(matched.filter(s => s.archived))), [matched, query]);
  const inProgress = useMemo(() => inProgressSessions(ordered), [ordered]);
  const pendingDone = useMemo(() => ordered.filter(s => !s.archived && isCompletionPending(s, records[hostKey(s.id)])), [ordered, records]);
  // Opening a finished session from the "Done" section marks it read and would drop it
  // from there at once, jumping the list. It stays, still highlighted, until another
  // session is opened. Opening it from its project list drops it from "Done" right away.
  const [lingerId, setLingerId] = useState<string | null>(null);
  const selectedId = currentKey.startsWith('session:') ? currentKey.slice('session:'.length) : null;
  useEffect(() => { setLingerId(prev => (prev && prev === selectedId ? prev : null)); }, [selectedId]);
  const done = useMemo(() => doneSessions(ordered, pendingDone, lingerId), [ordered, pendingDone, lingerId]);
  const isProgressCollapsed = !query && progressCollapsed;
  const hostScope = hostKey('');
  const page = useMemo(
    () => projectSessionPage(ordered, limit, key => !!key && pinned[key + hostScope] === true),
    [ordered, limit, pinned, hostScope],
  );
  const groups = useMemo(
    () => projectGroups(page.visible, now, s => currentKey === `session:${s.id}`, !query),
    [page, now, currentKey, query],
  );
  const shellOnlyProjects = new Map<string, string>();
  if (terminal.enabled) {
    for (const shell of terminal.shells) {
      if (isOpenProjectShell(shell) && matches(query, shell.cwd) && !groups.some(g => matchesShellPath(shell, g.cwd))) {
        shellOnlyProjects.set(shell.projectKey, shell.cwd);
      }
    }
  }

  if (!loaded) return <ListSkeleton />;
  if (!ordered.length && !archived.length && !shellOnlyProjects.size) {
    return <p className="px-2 py-6 text-center text-ui-sm text-foreground-subtlest">{query ? t('No matching sessions', '没有匹配的会话') : t('No sessions yet', '还没有会话')}</p>;
  }
  // A session listed in a section above shows up again under its project; there it is marked less.
  const above = new Set([...(isProgressCollapsed ? [] : inProgress), ...(!query && doneCollapsed ? [] : done)].map(s => s.id));
  const row = (s: Session, showFolder?: boolean, onChosen?: () => void) => (
    <SessionRow key={s.id} session={s} active={currentKey === `session:${s.id}`} repeated={!showFolder && above.has(s.id)} mobile={mobile} showFolder={showFolder} now={now} onChosen={onChosen} />
  );
  const toggleGroup = (key: string, on: boolean) => {
    const next = { ...collapsed };
    if (on) next[key] = true; else delete next[key];
    setPrefs({ collapsedProjects: next });
  };
  const togglePin = (key: string) => {
    const prefs = usePrefs.getState();
    const next = { ...prefs.pinnedProjects };
    if (next[key]) delete next[key]; else next[key] = true;
    prefs.set({ pinnedProjects: next });
  };
  return (
    <div className="flex flex-col gap-2">
      {inProgress.length > 0 && (
        <section aria-label={t('In progress', '进行中')}>
          <button
            type="button"
            onClick={() => setProgressCollapsed(o => !o)}
            aria-expanded={!isProgressCollapsed}
            title={t('Running, waiting for input, or working in the background', '正在运行、等待输入或有后台任务的会话')}
            className={cn('flex w-full items-center gap-1 rounded-md px-2 text-left text-ui-sm font-semibold text-foreground-subtle hover:text-foreground', mobile ? 'h-8' : 'h-7')}
          >
            <ChevronDown className={cn('size-3.5 shrink-0 transition-transform', isProgressCollapsed && '-rotate-90')} />
            <span>{t('In progress', '进行中')}</span>
            <span className="ml-auto text-ui-xs font-normal text-foreground-subtlest">{inProgress.length}</span>
          </button>
          {!isProgressCollapsed && <div className="flex flex-col gap-px">{inProgress.map(s => row(s, true))}</div>}
        </section>
      )}
      {done.length > 0 && (
        <section aria-label={t('Done — unread', '已完成·待查看')}>
          <button type="button" onClick={() => setDoneCollapsed(o => !o)} aria-expanded={!!query || !doneCollapsed}
            className={cn('flex w-full items-center gap-1 rounded-md px-2 text-left text-ui-sm font-semibold text-success hover:text-foreground', mobile ? 'h-8' : 'h-7')}>
            <ChevronDown className={cn('size-3.5 shrink-0 transition-transform', !query && doneCollapsed && '-rotate-90')} />
            <span>{t('Done', '已完成')} <span className="font-normal">· {t('Unread', '待查看')}</span></span>
            <span className="ml-auto text-ui-xs font-normal">{done.length}</span>
          </button>
          {(!!query || !doneCollapsed) && <div className="flex flex-col gap-px">{done.map(s => row(s, true, () => setLingerId(s.id)))}</div>}
        </section>
      )}
      {groups.map(g => {
        // Collapsed state is kept per host; a search opens every group.
        const stored = hostKey(g.key);
        const isCollapsed = !query && !!collapsed[stored];
        const isPinned = !!g.key && pinned[stored] === true;
        const idle = idleSessions([...g.shown, ...g.folded], s => isCompletionPending(s, records[hostKey(s.id)]));
        const open = !!unfolded[g.key];
        return (
          <section key={g.key}>
            <div className="group/head relative flex items-center">
              <button
                type="button"
                onClick={() => toggleGroup(stored, !isCollapsed)}
                title={g.cwd}
                aria-expanded={!isCollapsed}
                className={cn('flex min-w-0 flex-1 items-center gap-1 rounded-md px-2 text-left text-ui-sm font-semibold text-foreground-subtle hover:text-foreground', mobile ? 'h-8' : 'h-7', 'pr-12')}
              >
                <ChevronDown className={cn('size-3.5 shrink-0 transition-transform', isCollapsed && '-rotate-90')} />
                {isPinned && <Pin className="size-3 shrink-0 text-foreground-subtlest" role="img" aria-label={t('Pinned project', '已置顶项目')} />}
                <span className="truncate">{folderName(g.cwd)}</span>
                <span className={cn('ml-auto', !mobile && 'opacity-0 group-hover/head:opacity-100')}>{g.shown.length + g.folded.length}</span>
              </button>
              {/* The newest session of the project decides the engine the new one starts with. */}
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t('New session in this project', '在此项目新建会话')}
                    onClick={() => newSessionIn(openSurface, g)}
                    className={cn('absolute right-6 text-foreground-subtlest', !mobile && 'opacity-0 focus-visible:opacity-100 group-hover/head:opacity-100')}
                  >
                    <Plus className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('New session in this project', '在此项目新建会话')}</TooltipContent>
              </Tooltip>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t('Project actions', '项目操作')}
                    className={cn('absolute right-0.5 text-foreground-subtlest', !mobile && 'opacity-0 focus-visible:opacity-100 group-hover/head:opacity-100 data-[state=open]:opacity-100')}
                  >
                    <MoreHorizontal className="size-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {!!g.key && (
                    <DropdownMenuItem onSelect={() => togglePin(stored)}>
                      {isPinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
                      {isPinned ? t('Unpin project', '取消置顶') : t('Pin project', '置顶项目')}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem onSelect={() => newSessionIn(openSurface, g)}>
                    <Plus className="size-3.5" /> {t('New session in this project', '在此项目新建会话')}
                  </DropdownMenuItem>
                  {terminal.enabled && !!g.cwd && <DropdownMenuItem onSelect={() => terminal.open({ cwd: g.cwd })}>
                    <SquareTerminal className="size-3.5" /> {t('Open project terminal', '打开项目终端')}
                  </DropdownMenuItem>}
                  {canArchive && (
                    <>
                      <DropdownMenuSeparator />
                      <ArchiveIdleMenu idle={idle} />
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            {!isCollapsed && (
              <div className="flex flex-col gap-px">
                {g.shown.map(s => row(s))}
                {open && g.folded.map(s => row(s))}
                {g.folded.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setUnfolded(u => ({ ...u, [g.key]: !open }))}
                    aria-expanded={open}
                    className={cn('flex items-center rounded-lg pl-[26px] pr-2 text-left text-ui-xs text-foreground-subtlest hover:bg-surface-hover hover:text-foreground-subtle', mobile ? 'h-9' : 'h-7')}
                  >
                    {open ? t('Show fewer', '收起较早的会话') : t(`${g.folded.length} earlier`, `更早的 ${g.folded.length} 条`)}
                  </button>
                )}
              </div>
            )}
          </section>
        );
      })}
      {[...shellOnlyProjects].map(([projectKey, cwd]) => (
        <button type="button" key={projectKey} title={cwd}
          className={cn('flex min-w-0 items-center gap-2 rounded-md px-2 text-left text-ui-sm text-foreground-subtle hover:bg-surface-hover hover:text-foreground', mobile ? 'h-9' : 'h-7')}
          onClick={() => terminal.open({ cwd })}>
          <SquareTerminal className="size-3.5 shrink-0" />
          <span className="truncate">{folderName(cwd)}</span>
          <span className="ml-auto shrink-0 text-ui-xs text-foreground-subtlest">{t('Terminal', '终端')}</span>
        </button>
      ))}
      {page.remaining > 0 && (
        <Button variant="ghost" size="sm" className="self-center" onClick={() => setLimit(l => l + PAGE)}>
          {t(`Show more (${page.remaining})`, `显示更多（${page.remaining}）`)}
        </Button>
      )}
      {archived.length > 0 && (
        <section className={cn(ordered.length > 0 && 'border-t border-border pt-2')}>
          <button
            type="button"
            onClick={() => openSurface({ type: 'archive' })}
            className={cn('flex w-full items-center gap-1.5 rounded-md px-2 text-left text-ui-xs font-medium text-foreground-subtlest hover:text-foreground-subtle', mobile ? 'h-8' : 'h-6')}
          >
            <Archive className="size-3 shrink-0" />
            <span>{t(`Archived (${archived.length})`, `已归档（${archived.length}）`)}</span>
            <ChevronRight className="ml-auto size-3 shrink-0" />
          </button>
        </section>
      )}
    </div>
  );
}

/** Opens the new-session form with this project's folder (and its newest session's engine) filled in. */
function newSessionIn(open: (s: Surface) => void, g: ProjectGroup) {
  open({ type: 'new-session', cwd: g.cwd, provider: g.newest.provider });
}

/** Archives (or brings back) sessions; archiving offers an undo. */
export async function archiveSessions(backend: Backend, list: Session[], on: boolean, skipRunningTerminal = false) {
  if (!list.length) return;
  const results = await Promise.allSettled(list.map(s => backend.patchSession(s.id, { archived: on, skipRunningTerminal })));
  const archived = on ? list.filter((_, index) => {
    const result = results[index];
    return result.status === 'fulfilled' && result.value.archived;
  }) : [];
  archived.forEach(s => closeSessionPage(s.id));
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  const reason = failed ? (failed.reason instanceof Error ? failed.reason.message : String(failed.reason))
    : on && archived.length !== list.length ? t('Some sessions are no longer eligible for archiving.', '部分会话已不符合归档条件。') : '';
  if (reason && !archived.length) {
    toast(t(`Could not ${on ? 'archive' : 'restore'}: ${reason}`, `${on ? '归档' : '取消归档'}失败：${reason}`), { variant: 'warning', position: 'bottom-center' });
    return;
  }
  if (!on) return;
  const count = archived.length;
  const message = reason
    ? t(`Archived ${count} of ${list.length} sessions. ${reason}`, `已归档 ${count} / ${list.length} 个会话。 ${reason}`)
    : count === 1 ? t('Session archived', '会话已归档') : t(`${count} sessions archived`, `已归档 ${count} 个会话`);
  toast(message, {
    variant: reason ? 'warning' : 'success',
    durationMs: 8000,
    position: 'bottom-center',
    actionLabel: t('Undo', '撤销'),
    onAction: () => void archiveSessions(backend, archived, false),
    dedupeKey: 'archive',
  });
}

async function copySessionValue(value: string) {
  try {
    await copyText(value);
    toast(t('Copied', '已复制'), { variant: 'success' });
  } catch {
    toast(t('Could not copy', '无法复制'), { variant: 'warning' });
  }
}

function SessionCopyItems({ item: Item, selection, title }: {
  item: typeof DropdownMenuItem | typeof ContextMenuItem;
  selection: NonNullable<Selection>;
  title: string;
}) {
  const sessionUrl = browserSessionUrl(selection);
  return <>
    {sessionUrl && <>
      {DESKTOP && <Item onSelect={() => window.open(sessionUrl, '_blank', 'noopener,noreferrer')}>
        <ExternalLink /> {t('Open session in browser', '在浏览器中打开会话')}
      </Item>}
      <Item onSelect={() => void copySessionValue(sessionUrl)}><Link /> {t('Copy session link', '复制会话链接')}</Item>
    </>}
    <Item onSelect={() => void copySessionValue(title)}><Copy /> {t('Copy session title', '复制会话标题')}</Item>
    <Item onSelect={() => void copySessionValue(selection.id)}><Hash /> {t('Copy session ID', '复制会话 ID')}</Item>
  </>;
}

function SessionRow({ session, active, repeated, mobile, showFolder, now, onChosen }: { session: Session; active: boolean; repeated?: boolean; mobile: boolean; showFolder?: boolean; now: number; onChosen?: () => void }) {
  const records = useCompletionRead(st => st.records);
  const s = displaySession(session, records[hostKey(session.id)]);
  const backend = useBackend();
  const info = useApp(st => st.info);
  const open = useApp(st => st.open);
  const key = selectionKey({ kind: 'session', id: s.id });
  const isCached = useTranscripts(st => key in st.byKey);
  const tone = statusTone(s);
  const status = sessionStatusLabel(s);
  const time = conversationTime(s, now, lang, 'relative');
  const canExit = hasFeature(info, 'queueControls') && (s.online || s.status === 'running');
  const canArchive = hasFeature(info, 'archive');
  const queued = s.queued?.filter(m => !m.sending).length ?? 0;
  const selection = { kind: 'session', id: s.id } as const;
  const choose = () => { onChosen?.(); select(selection); };
  const togglePin = async () => {
    try {
      await backend.patchSession(s.id, { pinned: !s.pinned });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      toast(t(`Could not update session pin: ${reason}`, `更改会话置顶状态失败：${reason}`), { variant: 'warning', position: 'bottom-center' });
    }
  };
  const items = (Item: typeof DropdownMenuItem | typeof ContextMenuItem, Separator: typeof DropdownMenuSeparator | typeof ContextMenuSeparator) => (
    <>
      {hasFeature(info, 'session-pin') && (
        <Item onSelect={() => void togglePin()}>
          {s.pinned ? <PinOff /> : <Pin />}
          {s.pinned ? t('Unpin session', '取消置顶') : t('Pin session', '置顶会话')}
        </Item>
      )}
      {hasFeature(info, 'session-rename') && (
        <Item onSelect={() => open({ type: 'rename-session', id: s.id })}>
          <Pencil /> {t('Rename session…', '重命名会话…')}
        </Item>
      )}
      <Item onSelect={() => open({ type: 'session-details', id: s.id })}>
        <Info /> {t('Session details', '会话详情')}
      </Item>
      <Separator />
      <Item disabled={!isCached || active} onSelect={() => releaseSession(s.id)}>
        <Eraser /> {t('Release page cache', '释放页面缓存')}
      </Item>
      {canExit && <Item onSelect={() => void exitSession(backend, s.id)}>
        <LogOut /> {t('Exit session', '退出会话')}
      </Item>}
      {canArchive && (s.archived ? (
        <Item onSelect={() => void archiveSessions(backend, [s], false)}>
          <ArchiveRestore /> {t('Restore', '取消归档')}
        </Item>
      ) : (
        <Item disabled={s.pinned || busy(s)} onSelect={() => void archiveSessions(backend, [s], true)}>
          <Archive /> {s.pinned ? t('Archive (unpin first)', '归档（请先取消置顶）') : busy(s) ? t('Archive (when done)', '归档（结束后可用）') : t('Archive', '归档')}
        </Item>
      ))}
      <Separator />
      <Item variant="destructive" onSelect={() => open({ type: 'delete-session', id: s.id })}>
        <Trash2 /> {t('Delete…', '删除…')}
      </Item>
    </>
  );
  const preserveDialogFocus = (event: Event) => {
    const surface = useApp.getState().surface;
    if ((surface?.type === 'rename-session' || surface?.type === 'session-details' || surface?.type === 'delete-session') && surface.id === s.id) {
      event.preventDefault();
    }
  };
  const row = (
    <div
      role="button"
      tabIndex={0}
      aria-current={active ? 'page' : undefined}
      onClick={choose}
      onKeyDown={e => {
        // Only the row itself: Enter on the menu button inside must not also select.
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(); }
      }}
      className={cn(
        'group/row relative flex cursor-pointer items-start gap-2 rounded-lg pl-2.5 transition-colors',
        mobile ? 'py-2.5 pr-1' : 'py-1.5 pr-7',
        active ? repeated ? 'bg-selected/40' : 'bg-selected' : 'hover:bg-surface-hover data-[state=open]:bg-surface-hover',
      )}
    >
      <span className="mt-[7px] flex size-2 shrink-0 items-center justify-center">
        <span className={cn('size-[7px] rounded-full', toneDot[tone])} role="img" aria-label={status} title={status} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          {s.pinned && <Pin className="size-3 shrink-0 text-foreground-subtlest" role="img" aria-label={t('Pinned session', '已置顶会话')} />}
          <span className={cn('min-w-0 flex-1 truncate text-ui-base', active ? 'font-medium text-foreground' : 'text-foreground')}>{s.title}</span>
          <span className="shrink-0 whitespace-nowrap text-ui-xs text-foreground-subtlest" title={time.title}>
            {time.iso ? <time dateTime={time.iso}>{time.label}</time> : time.label}
          </span>
        </div>
        <div className="flex items-center gap-1.5 text-ui-xs text-foreground-subtlest">
          {/* Engine and form as two marks of one size and stroke, so they read as a pair. */}
          <span className="flex shrink-0 items-center gap-1" title={sessionMeta(s)}>
            <ProviderIcon provider={providerOf(s)} className="size-3" />
            {s.mode === 'terminal'
              ? <SquareTerminal className="size-3" aria-label={t('Terminal', '终端')} />
              : <MessageSquare className="size-3" aria-label={t('Managed', '托管')} />}
          </span>
          {showFolder && <span className="truncate" title={s.cwd}>{folderName(s.cwd)}</span>}
          {s.archived && !showFolder && <span className="shrink-0">· {t('Archived', '已归档')}</span>}
          {(tone === 'waiting' || tone === 'retrying') && <span className="shrink-0 text-warning">· {status}</span>}
          {queued > 0 && <span className="shrink-0">· {t(`${queued} queued`, `${queued} 条排队`)}</span>}
        </div>
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size={mobile ? 'icon-lg' : 'icon-xs'}
            aria-label={t('Session actions', '会话操作')}
            onClick={e => e.stopPropagation()}
            className={cn(
              mobile ? '-my-1.5 size-9 shrink-0 text-foreground-subtlest' : 'absolute right-1 top-1.5 opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 data-[state=open]:opacity-100',
            )}
          >
            <MoreHorizontal className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" onClick={e => e.stopPropagation()} onCloseAutoFocus={preserveDialogFocus}>
          {items(DropdownMenuItem, DropdownMenuSeparator)}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
      <ContextMenuContent
        className="max-h-(--radix-context-menu-content-available-height) max-w-(--radix-context-menu-content-available-width) overflow-y-auto"
        onCloseAutoFocus={preserveDialogFocus}
      >
        {items(ContextMenuItem, ContextMenuSeparator)}
      </ContextMenuContent>
    </ContextMenu>
  );
}

function HistoryList({ query, mobile }: { query: string; mobile: boolean }) {
  const info = useApp(s => s.info);
  const saved = useApp(s => s.historyProvider);
  const providers = shownProviders(info).filter(p => engineSupports(info, p, 'nativeHistory'));
  const provider = providers.includes(saved) ? saved : providers[0] ?? saved;
  const set = useApp(s => s.set);
  const selection = useApp(s => s.selection);
  const { list, loading, error } = useNativeSessions(provider);
  const filtered = (list ?? []).filter(n => matches(query, n.title, n.cwd));
  const currentKey = selectionKey(selection);
  return (
    <div className="flex flex-col gap-px">
      {providers.length > 1 && (
        <div className="mb-1 flex gap-1 px-1">
          {providers.map(p => (
            <TabButton key={p} mobile={mobile} active={provider === p} onClick={() => set({ historyProvider: p })}>{providerName(p)}</TabButton>
          ))}
        </div>
      )}
      {error ? (
        <p role="alert" className="px-2 py-6 text-center text-ui-sm text-destructive">{t('Could not load native history.', '无法加载原生历史。')} {error}</p>
      ) : loading && !list ? <ListSkeleton /> : filtered.length === 0 ? (
        <p className="px-2 py-6 text-center text-ui-sm text-foreground-subtlest">{t('No native history', '没有原生历史')}</p>
      ) : filtered.map(n => (
        <HistoryRow key={n.id} item={n} provider={provider} mobile={mobile}
          active={currentKey === selectionKey({ kind: 'native', id: n.id, provider })} />
      ))}
    </div>
  );
}

function HistoryRow({ item, provider, active, mobile }: { item: NativeSession; provider: Provider; active: boolean; mobile: boolean }) {
  const time = conversationTime({ ...item, lastConversationAt: item.lastConversationAt ?? item.updatedAt }, Date.now(), lang);
  const selection = { kind: 'native', id: item.id, provider } as const;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <button
          type="button"
          onClick={() => select(selection)}
          className={cn('flex items-start gap-2 rounded-lg pl-2.5 pr-2 text-left', mobile ? 'py-2.5' : 'py-1.5', active ? 'bg-selected' : 'hover:bg-surface-hover data-[state=open]:bg-surface-hover')}
        >
          <History className="mt-0.5 size-3.5 shrink-0 text-foreground-subtlest" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="min-w-0 flex-1 truncate text-ui-base">{item.title}</span>
              <span className="shrink-0 text-ui-xs text-foreground-subtlest" title={time.title}>{time.label}</span>
            </div>
            <div className="truncate text-ui-xs text-foreground-subtlest">{shortPath(item.cwd)}</div>
          </div>
        </button>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <SessionCopyItems item={ContextMenuItem} selection={selection} title={item.title} />
      </ContextMenuContent>
    </ContextMenu>
  );
}

function ListSkeleton() {
  return (
    <div className="flex flex-col gap-1 px-1 pt-1" aria-hidden>
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className="flex h-11 flex-col justify-center gap-1.5 rounded-lg px-2">
          <div className="h-2.5 rounded bg-surface" style={{ width: `${70 - i * 6}%` }} />
          <div className="h-2 w-2/5 rounded bg-surface/70" />
        </div>
      ))}
    </div>
  );
}
