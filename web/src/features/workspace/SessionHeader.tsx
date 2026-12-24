// Conversation header. Desktop: controls wrap below the title in narrow panes.
// Phone: server switcher or back, sessions, title + status, and the usage orb.
import { useState } from 'react';
import {
  ChevronLeft, FolderOpen, GitBranch, ListTree, LogOut, Menu, MessageSquare, MoreHorizontal, Repeat, PanelLeftOpen, PanelRightClose, PanelRightOpen, Search, Square, SquareTerminal,
} from 'lucide-react';
import { useStore } from 'zustand';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/components/lib/utils';
import { useBackend } from '@/backend/backend';
import type { Session } from '@/backend/types';
import { hasFeature, select, useApp } from '@/store/app';
import { setTerminalView, usePrefs } from '@/lib/prefs';
import { t } from '@/lib/i18n';
import { shortPath, sessionStatusLabel, statusTone, tonePill } from '@/features/session/status';
import { exitSession } from '@/features/session/exitSession';
import { switchSessionMode } from '@/features/session/switchMode';
import { SessionStatusPopover } from '@/features/header/SessionStatusPopover';
import { Chip, ModelChips } from '@/features/header/ModelChips';
import { UsageMeter } from '@/features/header/UsageMeter';
import { PathMenu } from '@/features/files/PathMenu';
import { fileDockStore } from '@/features/files/fileDockState';
import { useCompletionRead } from '@/store/completionRead';
import { displaySession } from '@/domain/completionRead';
import { engineSupports } from '@/domain/providers';
import { hostKey } from '@/lib/hosts';
import { DESKTOP } from '@/platform/desktop';
import { useProjectShellWorkspace } from '@/features/projectShell/ProjectShellWorkspace';
import { projectShellShortcutLabel } from '@/features/projectShell/projectShellKeys';
import { projectShellCounts } from '@/features/projectShell/projectShellStatus';
import { useForkConversation } from '@/features/conversation/useForkConversation';
import { ConfirmDialog } from '@/features/dialogs/common';
import { MobileServerManagerButton } from '@/features/standalone/MobileServerManagerButton';
import { MOBILE_HOST } from '@/platform/runtime';

export function SessionHeader({ session, dockKey, mobile, terminalView, native, onToggleCodexHistory }: { session: Session; dockKey: string; mobile: boolean; terminalView?: boolean; native?: boolean; onToggleCodexHistory?: () => void }) {
  const backend = useBackend();
  const files = fileDockStore(backend);
  const filesOpen = useStore(files, s => s.docks.get(dockKey)?.collapsed === false);
  const filePanelLabel = filesOpen ? t('Close file panel', '关闭文件栏') : t('Open file panel', '打开文件栏');
  const open = useApp(s => s.open);
  const canSearch = useApp(s => hasFeature(s.info, 'message-search'));
  const canExit = useApp(s => hasFeature(s.info, 'queueControls'));
  const codexToManaged = useApp(s => hasFeature(s.info, 'codex-terminal-managed'));
  const info = useApp(s => s.info);
  const [exiting, setExiting] = useState(false);
  const [confirmBranch, setConfirmBranch] = useState(false);
  const setApp = useApp(s => s.set);
  const sidebarCollapsed = usePrefs(s => s.sidebarCollapsed);
  const toolsExpanded = usePrefs(s => s.toolsExpanded);
  const shellShortcut = usePrefs(s => s.projectShellShortcut);
  const shell = useProjectShellWorkspace();
  const shellCounts = projectShellCounts(shell.shells, session.cwd ?? '');
  const shellLabel = shellCounts.total
    ? t(`Project terminals (${shellCounts.total}, ${shellCounts.running} running)`, `项目终端（${shellCounts.total} 个，${shellCounts.running} 个运行中）`)
    : t('Project terminal', '项目终端');
  const setPrefs = usePrefs(s => s.set);
  const record = useCompletionRead(s => s.records[hostKey(session.id)]);
  const display = native ? session : displaySession(session, record);
  const tone = statusTone(display);
  const running = session.status === 'running';
  const tasks = session.activeTasks ?? 0;
  const isTerminal = session.mode === 'terminal';
  const codexTerminal = isTerminal && session.provider === 'codex';
  const canToggleView = isTerminal && (!codexTerminal || !!onToggleCodexHistory);
  const chatLabel = t('Chat', '对话');
  const branch = useForkConversation(session, native ? session.provider ?? 'claude' : undefined);

  const toggleView = onToggleCodexHistory ?? (() => setTerminalView(session.id, !terminalView));
  const exit = async () => {
    setExiting(true);
    try {
      await exitSession(backend, session.id);
    } finally {
      setExiting(false);
    }
  };

  const status = (
    <span className={cn('inline-flex h-5 min-w-0 items-center rounded-full px-2 text-ui-xs font-medium', tonePill[tone])}>
      <span className="truncate">{sessionStatusLabel(display)}</span>
    </span>
  );

  return (
    <header
      className={cn('@container/session-header flex shrink-0 items-center gap-1 border-b border-border/60 bg-background', mobile ? 'h-12 px-1 pt-safe' : 'min-h-12 flex-wrap px-3 py-1')}
    >
      {mobile ? (
        <>
          {MOBILE_HOST ? <MobileServerManagerButton /> : <Button variant="ghost" size="icon-lg" aria-label={t('Back', '返回')} onClick={() => select(null)}>
            <ChevronLeft className="size-5" />
          </Button>}
          <Button variant="ghost" size="icon-lg" aria-label={t('Sessions', '会话')} onClick={() => setApp({ drawerOpen: true })} className="-ml-1">
            <Menu className="size-4" />
          </Button>
        </>
      ) : sidebarCollapsed ? (
        <Button variant="ghost" size="icon-sm" aria-label={t('Expand sidebar', '展开侧栏')} onClick={() => setPrefs({ sidebarCollapsed: false })}>
          <PanelLeftOpen className="size-4" />
        </Button>
      ) : null}

      <div className={cn('flex min-w-0 flex-1 items-center gap-2', !mobile && 'basis-60')}>
        <div className={mobile ? 'min-w-0' : 'contents'}>
          <h1 className="min-w-0 truncate text-ui-lg font-medium" title={session.title}>{session.title}</h1>
          {mobile && !native && (
            <SessionStatusPopover session={session}>
              <span className={cn('truncate text-ui-xs', tone === 'retrying' ? 'text-warning' : 'text-foreground-subtle')}>{sessionStatusLabel(display)}</span>
            </SessionStatusPopover>
          )}
        </div>
        {!mobile && !native && (
          <div className="flex max-w-1/4 shrink-0 items-center">
            <SessionStatusPopover session={session}>{status}</SessionStatusPopover>
          </div>
        )}
        {!mobile && !native && !codexTerminal && <ModelChips session={session} />}
        {!mobile && codexTerminal && session.live?.model && (
          <span className="flex max-w-[45%] shrink-0 items-center gap-1.5 px-1.5 text-ui-sm text-foreground-subtle" title={t('Reported by the Codex terminal; change it in the terminal.', '来自 Codex 终端；如需切换请在终端中操作。')}>
            <span className="truncate">{session.live.model}</span>
            {session.live.effort && <span className="shrink-0">{session.live.effort}</span>}
          </span>
        )}
        {!mobile && session.cwd && <PathChip cwd={session.cwd} />}
      </div>

      <div className={mobile ? 'contents' : 'ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1'}>
        {!native && !codexTerminal && <UsageMeter session={session} mobile={mobile} />}

        {canSearch && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size={mobile ? 'icon-lg' : 'icon-md'}
                aria-label={t('Search this conversation', '搜索此会话')}
                onClick={() => open({ type: 'session-search', id: session.id, native: native ? session.provider ?? 'claude' : undefined })}>
                <Search className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t('Search this conversation', '搜索此会话')}{!mobile && ' · Ctrl F'}</TooltipContent>
          </Tooltip>
        )}

        {!native && shell.enabled && !!session.cwd && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size={mobile ? 'icon-lg' : 'icon-md'} data-project-shell-trigger className="relative"
                aria-label={shellLabel} aria-expanded={shell.isOpen(session.cwd)}
                onClick={() => shell.toggle({ cwd: session.cwd })}>
                <SquareTerminal className="size-4" />
                {shellCounts.total > 0 && <span aria-hidden className={cn(
                  'pointer-events-none absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full px-0.5 text-ui-2xs font-semibold tabular-nums ring-1 ring-background',
                  shellCounts.running ? 'bg-success-surface text-success-surface-foreground' : 'bg-surface text-foreground-subtle',
                )}>{shellCounts.total > 99 ? '99+' : shellCounts.total}</span>}
              </Button>
            </TooltipTrigger>
            <TooltipContent>{[shellLabel, projectShellShortcutLabel(shellShortcut, DESKTOP)].filter(Boolean).join(' · ')}</TooltipContent>
          </Tooltip>
        )}

        {!native && running && (
          <Tooltip>
            {/* The composer's own stop button gives way to Send once something is typed. */}
            <TooltipTrigger asChild>
              <Button variant="outline" size={mobile ? 'icon-lg' : 'icon-md'} className="group-has-[[data-composer-stop]]/session:hidden" onClick={() => void backend.stop(session.id)} aria-label={t('Stop', '停止')}>
                <Square className="size-3 fill-current" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t('Stop the running turn (Esc)', '停止当前任务（Esc）')}</TooltipContent>
          </Tooltip>
        )}

        {!native && canToggleView && !mobile && (
          <div role="tablist" className="flex h-7 items-center rounded-lg bg-surface p-0.5">
            <ViewTab active={!terminalView} onClick={toggleView} icon={<MessageSquare className="size-3.5" />} label={chatLabel} />
            <ViewTab active={!!terminalView} onClick={toggleView} icon={<SquareTerminal className="size-3.5" />} label={t('Terminal', '终端')} />
          </div>
        )}

        {!native && !mobile && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-md" aria-label={t('Tasks', '任务')} onClick={() => open({ type: 'tasks', id: session.id })} className="relative">
                <ListTree className="size-4" />
                {tasks > 0 && <span className="absolute right-0.5 top-0.5 flex size-3.5 items-center justify-center rounded-full bg-icon-blue text-ui-2xs font-semibold text-foreground-inverse">{tasks}</span>}
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t('Subagents and background tasks', '子代理与后台任务')}</TooltipContent>
          </Tooltip>
        )}

        <div className="flex shrink-0 items-center gap-1">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button type="button" variant="ghost" size={mobile ? 'icon-lg' : 'icon-md'} aria-label={filePanelLabel} aria-expanded={filesOpen}
                onClick={() => files.getState().collapse(dockKey, filesOpen)}>
                {filesOpen ? <PanelRightClose className="size-4" /> : <PanelRightOpen className="size-4" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent>{filePanelLabel}</TooltipContent>
          </Tooltip>

          {(!native || branch.enabled) && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size={mobile ? 'icon-lg' : 'icon-md'} aria-label={t('More', '更多')}>
                  {branch.busy || exiting ? <Spinner className="size-4" /> : <MoreHorizontal className="size-4" />}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                {branch.enabled && <DropdownMenuItem disabled={branch.busy || branch.unavailable} disabledReason={branch.busy ? t('Creating the branch…', '正在创建分支…') : t('Wait until the session is idle (no running turn, queued messages or background tasks) before branching', '会话空闲后才能分支（需无运行中的回合、排队消息和后台任务）')} onSelect={() => setConfirmBranch(true)}>
                  <GitBranch /> {t('Branch conversation', '分支会话')}
                </DropdownMenuItem>}
                {!native && (
                  <>
                    {mobile && canToggleView && (
                      <DropdownMenuItem onSelect={toggleView}>
                        {terminalView ? <MessageSquare /> : <SquareTerminal />} {terminalView ? chatLabel : t('Show terminal', '显示终端')}
                      </DropdownMenuItem>
                    )}
                    {mobile && <DropdownMenuItem onSelect={() => open({ type: 'tasks', id: session.id })}><ListTree /> {t('Tasks', '任务')}</DropdownMenuItem>}
                    <DropdownMenuItem onSelect={() => open({ type: 'session-details', id: session.id })}>{t('Session details', '会话详情')}</DropdownMenuItem>
                    {canExit && <DropdownMenuItem disabled={exiting} disabledReason={t('Exiting…', '正在退出…')} onSelect={() => void exit()}>
                      <LogOut /> {t('Exit session', '退出会话')}
                    </DropdownMenuItem>}
                    <DropdownMenuItem disabled={codexTerminal} disabledReason={t('Codex terminal sessions cannot be converted', 'Codex 终端会话暂不支持转换类型')} onSelect={() => open({ type: 'convert-session', id: session.id })}>
                      <Repeat /> {t('Convert session type…', '转换会话类型…')}
                    </DropdownMenuItem>
                    {(engineSupports(info, session.provider, 'modeSwitch') || codexTerminal && codexToManaged) && <DropdownMenuItem disabled={running || tasks > 0}
                      disabledReason={running ? t('The session is running. Switch mode after the current turn finishes or stop it', '会话正在运行，请等当前回合结束或先停止后再切换模式') : t('Background tasks are still running. Switch mode after they finish or stop them', '仍有后台任务在运行，请等任务结束或先停止后再切换模式')}
                      onSelect={() => void switchSessionMode(backend, session.id, isTerminal ? 'managed' : 'terminal')}>
                      {isTerminal ? <MessageSquare /> : <SquareTerminal />} {isTerminal ? t('Switch to managed mode', '切换为托管模式') : t('Switch to terminal mode', '切换为终端模式')}
                    </DropdownMenuItem>}
                    <DropdownMenuSeparator />
                    <DropdownMenuCheckboxItem checked={toolsExpanded} onCheckedChange={v => setPrefs({ toolsExpanded: !!v })}>
                      {t('Expand tool calls', '展开工具调用')}
                    </DropdownMenuCheckboxItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>
      <ConfirmDialog
        open={confirmBranch}
        onOpenChange={setConfirmBranch}
        title={t('Branch this conversation?', '为当前会话创建分支？')}
        description={t('Create a separate conversation from the current history.', '基于当前对话记录创建一个独立会话。')}
        confirmLabel={t('Create branch', '创建分支')}
        confirmDisabled={!branch.enabled || branch.unavailable || branch.busy}
        onConfirm={() => { setConfirmBranch(false); void branch.fork(); }}
      />
    </header>
  );
}

function ViewTab({ active, onClick, icon, label }: { active: boolean; onClick: () => void; icon: React.ReactNode; label: string }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={active ? undefined : onClick}
      className={cn(
        'flex h-6 items-center gap-1 rounded-md px-2 text-ui-sm transition-colors',
        active ? 'bg-background text-foreground shadow-xs' : 'text-foreground-subtle hover:text-foreground',
      )}
    >
      {icon}{label}
    </button>
  );
}

/** Working folder, with copy and native path actions; only its icon where the title needs the room. */
function PathChip({ cwd }: { cwd: string }) {
  return (
    <Tooltip>
      <PathMenu path={cwd} kind="directory">
        <TooltipTrigger asChild>
          <Chip icon={<FolderOpen />} className="hidden max-w-56 shrink lg:inline-flex [&>span]:hidden @6xl/session-header:[&>span]:inline" aria-label={t(`Folder actions: ${cwd}`, `目录操作：${cwd}`)}>
            {shortPath(cwd)}
          </Chip>
        </TooltipTrigger>
      </PathMenu>
      <TooltipContent className="max-w-[32rem] break-all">
        <div className="font-mono">{cwd}</div>
        <div className="opacity-60">{t('Click for path actions', '点击打开路径菜单')}</div>
      </TooltipContent>
    </Tooltip>
  );
}
