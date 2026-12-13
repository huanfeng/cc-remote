import { useState, type ComponentProps, type ReactNode } from 'react';
import { Copy, GitBranch, MoreHorizontal, Pencil, Quote } from 'lucide-react';
import { useBackend } from '@/backend/backend';
import { Button } from '@/components/ui/button';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/components/ui/context-menu';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import type { TranscriptEvent } from '@/domain/toolGroups';
import { t } from '@/lib/i18n';
import { useConversation } from './context';
import { useHistoryEdit } from './HistoryComposer';
import { MessageTimestamp } from './MessageTimestamp';
import { useForkConversation } from './useForkConversation';
import { copyMenuText, getMenuTarget, TranscriptTargetItems, type MenuTarget } from './TranscriptContextMenu';

/** One action set for the transcript toolbar and the message context menu. */
export function MessageActions({ event, nested, streaming, children, ...props }: Omit<ComponentProps<'div'>, 'children'> & {
  event: TranscriptEvent;
  nested?: boolean;
  streaming?: boolean;
  children: ReactNode;
}) {
  const backend = useBackend();
  const { session, native, mobile, quote, referenceFile, liveFromSeq } = useConversation();
  const editor = useHistoryEdit();
  const { enabled, unavailable: sessionBusy, busy, fork } = useForkConversation(session, native);
  const [loading, setLoading] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [target, setTarget] = useState<MenuTarget>({});
  const actionable = !nested && !streaming && !!event.branchAnchor;
  const canFork = actionable && enabled && event.branchable;
  const canRevert = !native && !!backend.previewHistoryEdit && !!backend.resendHistoryEdit;
  const canEditHere = actionable && canRevert && !!event.editableInPlace;
  const canEdit = event.kind === 'user' && !!editor && (canEditHere || canFork && !!event.editableInBranch);
  const editLabel = canEditHere ? t('Edit message', '编辑消息') : t('Edit in a new branch', '编辑后在新分支发送');
  const canCopy = !!event.text;
  const at = Date.parse(event.createdAt);
  const hasTime = Number.isFinite(at);
  const showActions = !nested && !streaming && (canCopy || canFork || canEdit);
  const activeQuote = !editor?.draft ? quote : undefined;
  const activeReference = !editor?.draft ? referenceFile : undefined;
  const seq = event.actionSeq ?? event.seq;
  // 分支只要求这条消息所在的轮次已经结束；就地编辑仍需整个会话空闲。
  const inFlight = sessionBusy && (liveFromSeq === undefined || seq >= liveFromSeq);
  const editDisabled = (canEditHere ? sessionBusy : inFlight) || busy || loading || editor?.busy;
  const branchDisabled = inFlight || busy || editor?.busy;
  const busyReason = loading ? t('Reading the message…', '正在读取消息…') : busy ? t('Creating the branch…', '正在创建分支…') : editor?.busy ? t('Another edit is in progress', '正在处理另一项编辑') : canEditHere && !branchDisabled ? t('Wait until the session is idle (no running turn, queued messages or background tasks)', '会话空闲后才可用（需无运行中的回合、排队消息和后台任务）') : t('This message belongs to the running turn; branch from an earlier message or wait until it finishes', '这条消息属于仍在运行的轮次；请等它结束，或从更早的消息分支');

  async function perform(action: 'copy' | 'edit' | 'quote') {
    if (loading) return;
    setLoading(true);
    try {
      const full = event.truncated ? await backend.fullEvent(session.id, seq, { native }) : event;
      if (action === 'copy') {
        if (full.text) await copyMenuText(full.text, t('Message copied.', '已复制消息。'));
      } else if (action === 'quote') {
        if (full.text) activeQuote?.(full.text);
      } else if (canEdit && !editor?.busy) {
        const inPlace = canRevert && !!full.editableInPlace;
        const inBranch = enabled && !!full.branchable && !!full.editableInBranch;
        if (!full.branchAnchor || full.branchAnchor !== event.branchAnchor || (!inPlace && !inBranch)) {
          throw new Error(t('This message changed. Reload it and try again.', '这条消息已变化，请重新加载后再试。'));
        }
        const attachments = Array.isArray(full.payload?.attachments) ? full.payload.attachments : [];
        editor?.edit({ seq, token: full.branchAnchor, text: full.text ?? '', attachments, inPlace, inBranch });
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), { variant: 'warning' });
    } finally {
      setLoading(false);
    }
  }

  const size = mobile ? 'icon-md' : 'icon-sm';
  const shortcut = (label: string, icon: ReactNode, action: () => void, disabled = false) => (
    <Tooltip>
      <TooltipTrigger asChild><Button type="button" variant="ghost" size={size} className="text-foreground-subtle"
        aria-label={label} disabled={disabled} onClick={action}>{icon}</Button></TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );

  const toolbar = (hasTime || showActions) && (
    <div data-open={menuOpen || undefined} className="flex items-center gap-0.5 transition-opacity [@media(hover:hover)]:opacity-0 group-focus-within/message:opacity-100 group-hover/message:opacity-100 data-[open=true]:opacity-100">
      {hasTime && <MessageTimestamp at={at} />}
      {showActions && canCopy && shortcut(t('Copy message', '复制消息'), <Copy className="size-3.5" />, () => void perform('copy'), loading)}
      {showActions && canEdit && shortcut(editLabel, <Pencil className="size-3.5" />,
        () => void perform('edit'), editDisabled)}
      {showActions && (canFork || canCopy && activeQuote) && (
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="ghost" size={size} className="text-foreground-subtle"
              aria-label={t('More message actions', '更多消息操作')}>
              {busy ? <Spinner className="size-4" /> : <MoreHorizontal className="size-4" />}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align={event.kind === 'user' ? 'end' : 'start'}>
            {canCopy && activeQuote && <DropdownMenuItem disabled={loading} disabledReason={busyReason} onSelect={() => void perform('quote')}>
              <Quote />{t('Quote message in prompt', '在输入框中引用消息')}
            </DropdownMenuItem>}
            {canFork && <DropdownMenuItem disabled={branchDisabled} disabledReason={busyReason} onSelect={() => void fork(seq, event.branchAnchor)}>
              <GitBranch />{t('Branch from here', '从这里分支')}
            </DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );

  if (mobile || !canCopy && !canFork && !canEdit) return <div {...props}>{children}{toolbar}</div>;

  return <ContextMenu modal={false}>
    <ContextMenuTrigger asChild>
      <div {...props}
        onContextMenu={event => { if (!event.defaultPrevented) setTarget(getMenuTarget(event)); }}
        onPointerDown={event => { if (event.pointerType !== 'mouse') setTarget(getMenuTarget(event)); }}>
        {children}{toolbar}
      </div>
    </ContextMenuTrigger>
    <ContextMenuContent className="max-h-(--radix-context-menu-content-available-height) overflow-y-auto">
      <TranscriptTargetItems target={target} quote={activeQuote} referenceFile={activeReference} />
      {canCopy && <ContextMenuItem disabled={loading} disabledReason={busyReason} onSelect={() => void perform('copy')}><Copy />{t('Copy message', '复制消息')}</ContextMenuItem>}
      {canCopy && activeQuote && !target.selection && <ContextMenuItem disabled={loading} disabledReason={busyReason} onSelect={() => void perform('quote')}><Quote />{t('Quote message in prompt', '在输入框中引用消息')}</ContextMenuItem>}
      {canEdit && <ContextMenuItem disabled={editDisabled} disabledReason={busyReason} onSelect={() => void perform('edit')}><Pencil />{editLabel}</ContextMenuItem>}
      {canFork && <ContextMenuItem disabled={branchDisabled} disabledReason={busyReason} onSelect={() => void fork(seq, event.branchAnchor)}><GitBranch />{t('Branch from here', '从这里分支')}</ContextMenuItem>}
    </ContextMenuContent>
  </ContextMenu>;
}
