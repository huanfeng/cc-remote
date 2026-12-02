import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowUp, GitBranch, Pencil, X } from 'lucide-react';
import { nanoid } from 'nanoid';
import { BackendError, useBackend } from '@/backend/backend';
import type { Attachment, HistoryEditPreview, HistoryEditRequest, Provider, Session } from '@/backend/types';
import { cn } from '@/components/lib/utils';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import { AttachmentStrip } from '@/features/composer/parts';
import { isSendKey, sendContent } from '@/features/composer/composerLogic';
import { useDrafts } from '@/features/composer/drafts';
import { sendIds } from '@/features/composer/sendIds';
import { ConfirmDialog, ErrorText, errorMessage } from '@/features/dialogs/common';
import { appendFileReference, useFileReferenceTarget, type FileReferenceTarget } from '@/features/files/fileReference';
import { t } from '@/lib/i18n';
import { usePrefs } from '@/lib/prefs';
import { hasFeature, openFork, selectionKey, useApp } from '@/store/app';

interface HistoryDraft {
  seq: number;
  token: string;
  text: string;
  attachments: Attachment[];
  inPlace: boolean;
  inBranch: boolean;
}

interface HistoryConfirmation {
  preview: HistoryEditPreview;
  body: HistoryEditRequest;
}

const HistoryEditContext = createContext<{
  draft?: HistoryDraft; busy: boolean;
  edit(draft: HistoryDraft | undefined): void; setBusy(busy: boolean): void;
} | null>(null);

export const useHistoryEdit = () => useContext(HistoryEditContext);

export function HistoryEditProvider({ children }: { children: ReactNode }) {
  const [draft, edit] = useState<HistoryDraft>();
  const [busy, setBusy] = useState(false);
  return <HistoryEditContext.Provider value={{ draft, edit, busy, setBusy }}>{children}</HistoryEditContext.Provider>;
}

export function HistoryComposer({ session, native, mobile, children, referenceTarget }: {
  session: Session; native?: Provider; mobile: boolean; children: ReactNode; referenceTarget?: FileReferenceTarget;
}) {
  const editor = useHistoryEdit();
  return (
    <>
      <div className={editor?.draft ? 'hidden' : 'contents'}>{children}</div>
      {editor?.draft && <EditComposer key={editor.draft.token} session={session} native={native} mobile={mobile} draft={editor.draft} referenceTarget={referenceTarget} />}
    </>
  );
}

function EditComposer({ session, native, mobile, draft, referenceTarget }: {
  session: Session; native?: Provider; mobile: boolean; draft: HistoryDraft; referenceTarget?: FileReferenceTarget;
}) {
  const backend = useBackend();
  const editor = useHistoryEdit()!;
  const sendKey = usePrefs(s => s.sendKey);
  const box = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const active = useRef(false);
  const attempt = useRef<{ signature: string; requestId: string }>(undefined);
  const uncertainResend = useRef<{ confirmation: HistoryConfirmation; error: string }>(undefined);
  const [confirmation, setConfirmation] = useState<HistoryConfirmation>();
  const [error, setError] = useState('');
  const [text, setText] = useState(draft.text);
  const [attachments, setAttachments] = useState(draft.attachments);
  const inPlace = draft.inPlace && !!backend.previewHistoryEdit && !!backend.resendHistoryEdit;
  const canSend = (inPlace || draft.inBranch) && !editor.busy && (!!text.trim() || attachments.length > 0);
  useFileReferenceTarget(referenceTarget, reference => {
    if (editor.busy || confirmation) return;
    setText(value => appendFileReference(value, reference));
    requestAnimationFrame(() => {
      const input = box.current;
      if (!input) return;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
  });
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  async function requestConfirmation() {
    if (!backend.previewHistoryEdit || confirmation || active.current || !canSend) return;
    const anchor = { anchorSeq: draft.seq, anchorToken: draft.token };
    const textToSend = text.trim();
    const attachmentIds = attachments.map(a => a.id);
    const previous = uncertainResend.current;
    const previousBody = previous?.confirmation.body;
    if (previous && previousBody?.text === textToSend && previousBody.attachmentIds.length === attachmentIds.length &&
        previousBody.attachmentIds.every((id, index) => id === attachmentIds[index])) {
      setConfirmation(previous.confirmation);
      setError(previous.error);
      return;
    }
    active.current = true;
    editor.setBusy(true);
    setError('');
    try {
      const preview = await backend.previewHistoryEdit(session.id, anchor);
      if (preview.pending) {
        const saved = preview.pending;
        setText(saved.text);
        setAttachments(draft.attachments.filter(a => saved.attachmentIds.includes(a.id)));
        setConfirmation({ preview, body: saved });
      } else {
        setConfirmation({ preview, body: { ...anchor, token: preview.token, requestId: nanoid(), text: textToSend, attachmentIds } });
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      active.current = false;
      editor.setBusy(false);
    }
  }

  async function resend() {
    if (!confirmation || !backend.resendHistoryEdit || active.current) return;
    active.current = true;
    editor.setBusy(true);
    setError('');
    try {
      await backend.resendHistoryEdit(session.id, confirmation.body);
      editor.edit(undefined);
    } catch (err) {
      const detail = errorMessage(err);
      // A lost reply can follow a committed revert. Retry the exact confirmed request.
      uncertainResend.current = !(err instanceof BackendError) || err.status === 0 || err.status >= 500
        ? { confirmation, error: detail } : undefined;
      setError(detail);
    } finally {
      active.current = false;
      editor.setBusy(false);
    }
  }

  async function sendBranch() {
    const body = text.trim();
    if (!draft.inBranch || (!body && !attachments.length) || active.current || confirmation) return;
    const attachmentIds = attachments.map(a => a.id);
    const signature = JSON.stringify(attachmentIds);
    const saved = attempt.current;
    const requestId = saved?.signature === signature ? saved.requestId : nanoid();
    attempt.current = { signature, requestId };
    const origin = selectionKey(useApp.getState().selection);
    active.current = true;
    editor.setBusy(true);
    setError('');
    try {
      const reply = await backend.forkSession(session.id, {
        requestId, anchorSeq: draft.seq, anchorToken: draft.token, before: true, attachmentIds,
      }, native);
      const child = reply.session.id;
      const copied = reply.attachmentIds ?? [];
      const childAttachments = reply.attachments ?? [];
      const childDrafts = useDrafts.getState();
      childDrafts.setText(child, body);
      childDrafts.setAttachments(child, () => childAttachments);
      const open = () => openFork(reply.session);
      try {
        const sendId = sendIds.idFor(child, sendContent(body, copied));
        const info = useApp.getState().info;
        await backend.send(child, {
          text: body, attachmentIds: copied,
          ...(hasFeature(info, 'sendId') ? { sendId } : {}),
          ...(hasFeature(info, 'queueControls') ? { defer: true } : {}),
        });
        sendIds.clear(child);
        childDrafts.clear(child, { text: body, attachmentIds: copied });
        if (selectionKey(useApp.getState().selection) === origin) open();
        else toast(t('Message sent in the new branch.', '已在新分支发送消息。'), { actionLabel: t('Open', '打开'), onAction: open });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        toast(t(`Send could not be confirmed. The draft is saved in the new branch. ${detail}`, `暂时无法确认送达，草稿已保存到新分支。${detail}`),
          { variant: 'warning', actionLabel: t('Open branch', '打开分支'), onAction: open });
        if (selectionKey(useApp.getState().selection) === origin) open();
      }
      editor.edit(undefined);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      active.current = false;
      editor.setBusy(false);
    }
  }

  const submit = inPlace ? requestConfirmation : sendBranch;
  const cancel = () => { if (!active.current && !confirmation) editor.edit(undefined); };
  const branchLabel = t('Send in new branch', '在新分支发送');
  const messageCount = confirmation?.preview.messageCount ?? 0;
  const pending = confirmation?.preview.pending;
  const pendingAttachmentNames = pending?.attachmentIds.map(id =>
    draft.attachments.find(a => a.id === id)?.name ?? t('Attachment', '附件'));
  return (
    <div className={cn('mx-auto w-full max-w-3xl shrink-0 pb-safe', !mobile && 'px-4 pb-4')}>
      <form className="flex flex-col rounded-2xl border border-input-border bg-input" onSubmit={e => { e.preventDefault(); void submit(); }}>
        <div className="flex items-center gap-2 px-3 pt-2 text-ui-sm text-foreground-subtle">
          {inPlace ? <Pencil className="size-4" /> : <GitBranch className="size-4" />}
          <span className="flex-1">{inPlace ? t('Editing a past message', '正在编辑历史消息') : t('Editing for a new branch', '正在编辑，将发送到新分支')}</span>
          <Button type="button" variant="ghost" size={mobile ? 'icon-md' : 'icon-sm'} aria-label={t('Cancel edit', '取消编辑')}
            title={t('Cancel edit', '取消编辑')} disabled={editor.busy} onClick={cancel}><X /></Button>
        </div>
        <AttachmentStrip attachments={attachments} uploading={[]} mobile={mobile} onCancel={() => {}}
          onRemove={id => { if (!active.current) setAttachments(items => items.filter(a => a.id !== id)); }} />
        <textarea ref={box} data-session-composer rows={3} aria-label={t('Edit message', '编辑消息')} value={text} readOnly={editor.busy}
          className={cn('max-h-40 w-full resize-y px-4 py-2 text-ui-base outline-none', mobile && 'text-mobile-input-safe')}
          onChange={e => setText(e.target.value)}
          onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
          onKeyDown={e => {
            if (e.key === 'Escape' && !e.nativeEvent.isComposing && !composing.current) { e.preventDefault(); cancel(); }
            if (isSendKey({ ...e, isComposing: e.nativeEvent.isComposing, keyCode: e.keyCode }, sendKey, composing.current)) {
              e.preventDefault(); void submit();
            }
          }} />
        {!confirmation && error && <div className="px-3"><ErrorText>{error}</ErrorText></div>}
        <div className="flex flex-wrap items-center justify-end gap-2 px-3 py-2">
          {inPlace && draft.inBranch && <Button type="button" variant="outline" size={mobile ? 'lg' : 'sm'} className={cn(mobile && 'min-h-9')} disabled={!canSend} onClick={() => void sendBranch()}>
            <GitBranch />{branchLabel}
          </Button>}
          <Button type="submit" size={mobile ? 'lg' : 'sm'} className={cn(mobile && 'min-h-9')} disabled={!canSend}>
            {editor.busy ? <Spinner /> : <ArrowUp />}{inPlace ? t('Resend here', '在原会话重新发送') : branchLabel}
          </Button>
        </div>
      </form>
      <ConfirmDialog open={!!confirmation} busy={editor.busy} destructive
        contentClassName="max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain"
        onOpenChange={open => {
          if (open || active.current) return;
          setConfirmation(undefined);
          setError('');
          requestAnimationFrame(() => box.current?.focus());
        }}
        title={t('Resend in this conversation?', '在原会话重新发送？')}
        description={t('Resending removes the original message and subsequent history from this conversation. Actions already taken, including file changes, are kept.', '重新发送会移除原消息和后续会话记录。已执行的操作及文件改动会保留。')}
        confirmLabel={pending ? t('Confirm and retry', '确认并重试') : t('Confirm and resend', '确认并重新发送')} onConfirm={() => void resend()}>
        {confirmation && <div className="min-w-0 space-y-2 text-ui-sm">
          {pending && <div className="min-w-0 space-y-1 rounded-lg border border-border p-2">
            <p className="font-medium">{t('Saved message to resend', '已保存的待重发消息')}</p>
            {pending.text && <p className="max-h-[min(25dvh,10rem)] overflow-y-auto overscroll-contain whitespace-pre-wrap [overflow-wrap:anywhere]"
              tabIndex={0}>{pending.text}</p>}
            {!!pendingAttachmentNames?.length && <p className="text-foreground-subtle [overflow-wrap:anywhere]">{pendingAttachmentNames.join(', ')}</p>}
          </div>}
          <p className="text-foreground-subtle">{t(`${messageCount} ${messageCount === 1 ? 'message' : 'messages'} will be removed.`, `将移除 ${messageCount} 条消息。`)}</p>
          <ul className="max-h-[min(40dvh,16rem)] space-y-2 overflow-y-auto overscroll-contain rounded-lg border border-border p-2"
            aria-label={t('Messages to remove', '将移除的消息')} tabIndex={0}>
            {confirmation.preview.messages.map(({ kind, text: snippet, attachments }, index) => (
              <li className="min-w-0 rounded-md bg-surface px-2 py-1" key={index}>
                <p className="font-medium text-foreground-subtle">{index === 0 ? t('Original message', '原消息') : kind === 'user' ? t('You', '你') : t('Assistant', '助手')}</p>
                {snippet && <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{snippet}</p>}
                {attachments?.length ? <p className="text-foreground-subtle [overflow-wrap:anywhere]">{attachments.join(', ')}</p>
                  : !snippet && <p>{t('(No text)', '（无正文）')}</p>}
              </li>
            ))}
          </ul>
          <ErrorText>{error}</ErrorText>
        </div>}
      </ConfirmDialog>
    </div>
  );
}
