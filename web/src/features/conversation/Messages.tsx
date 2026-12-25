// Message-like transcript items: the user's bubble, the assistant's reply,
// errors, recaps and teammate messages (dividers are in ContextMarks.tsx).
import { memo, useMemo, useState } from 'react';
import { CheckIcon, ChevronRightIcon, FileIcon, LoaderCircleIcon, TriangleAlertIcon, UsersIcon, XIcon } from 'lucide-react';
import type { Attachment } from '@/backend/types';
import { useAssetUrl } from '@/backend/backend';
import type { TranscriptEvent } from '@/domain/toolGroups';
import { providerName, providerOf } from '@/domain/providers';
import { usePrefs } from '@/lib/prefs';
import { cn } from '@/components/lib/utils';
import { t } from '@/lib/i18n';
import { AttachmentImageDialog } from '@/features/files/AttachmentImageDialog';
import { Markdown, OutputText } from '@/features/markdown/Markdown';
import { slashCommand } from './fold';
import { useConversation } from './context';
import { MessageActions } from './MessageActions';
import { Expand } from './tools/ToolGroup';
import { useTranscripts } from '@/store/transcripts';
import { commandStyle } from '@/domain/commands';
import { CommandChip } from '@/features/commands/CommandVisual';
import { GoalCardState, idleNote, useGoals } from '@/features/commands/GoalViews';
import { effectiveGoal } from '@/domain/goal';

const formatSize = (n: number) => n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`;
const isImage = (a: Attachment) => a.kind === 'image' || a.mime?.startsWith('image/');

function Attachments({ items, mobile }: { items: Attachment[]; mobile: boolean }) {
  const images = items.filter(isImage), files = items.filter(a => !isImage(a));
  return (
    <div className="flex flex-wrap justify-end gap-1.5">
      {images.map(a => <AttachmentThumb key={a.id} attachment={a} mobile={mobile} />)}
      {files.map(a => (
        <span key={a.id} title={a.name} className="inline-flex h-8 max-w-56 items-center gap-1.5 rounded-lg border border-border/60 bg-card px-2 text-ui-sm">
          <FileIcon className="size-3.5 shrink-0 text-foreground-subtlest" />
          <span className="min-w-0 truncate text-foreground">{a.name}</span>
          {a.size > 0 && <span className="shrink-0 text-foreground-subtlest">{formatSize(a.size)}</span>}
        </span>
      ))}
    </div>
  );
}

/** Host attachment URLs need the token: the image loads through the backend as an object URL. */
function AttachmentThumb({ attachment: a, mobile }: { attachment: Attachment; mobile: boolean }) {
  const { session, native, tkey } = useConversation();
  const src = useAssetUrl(a.url);
  const box = cn('block overflow-hidden rounded-lg border border-border/60 bg-surface transition-opacity hover:opacity-90', mobile ? 'size-20' : 'size-24');
  if (!src) return <span className={box} title={a.name} aria-label={a.name} />;
  const label = t(`Preview ${a.name}`, `预览 ${a.name}`);
  return (
    <AttachmentImageDialog attachment={a} dockKey={native ? tkey : session.id} mobile={mobile} trigger={
        <button type="button" title={label} aria-label={label} className={cn(box, 'cursor-zoom-in')}>
          <img src={src} alt={a.name} loading="lazy" className="size-full object-cover" />
        </button>
    } />
  );
}

export const UserMessage = memo(function UserMessage({ event, nested }: { event: TranscriptEvent; nested?: boolean }) {
  const { mobile } = useConversation();
  const attachments: Attachment[] = Array.isArray(event.payload?.attachments) ? event.payload.attachments : [];
  const command = slashCommand(event.text);
  const text = command ? command.rest : event.text || '';
  return (
    <MessageActions event={event} nested={nested} data-turn-seq={event.seq} className="group/message flex scroll-mt-4 flex-col items-end gap-1.5 pt-2">
      {event.payload?.steer && <span className="text-ui-sm text-foreground-subtlest">{t('Steered into the running turn', '已插入当前轮次')}</span>}
      {attachments.length > 0 && <Attachments items={attachments} mobile={mobile} />}
      {command ? (
        <CommandCard event={event} name={command.name} args={text} mobile={mobile} />
      ) : text && (
        <div className={cn('rounded-xl rounded-tr-sm bg-user-message-bubble px-3.5 py-2 text-foreground', mobile ? 'max-w-[90%]' : 'max-w-[85%]')}>
          <Markdown text={text} className="[&_.cc-code]:my-2" />
        </div>
      )}
    </MessageActions>
  );
});

/**
 * A slash command turn: the command as a coloured chip with its kind, its
 * arguments, Claude Code's own reply to it (folded in by fold.ts) and, for
 * /goal, the goal's state and times.
 */
function CommandCard({ event, name, args, mobile }: { event: TranscriptEvent; name: string; args: string; mobile: boolean }) {
  const style = commandStyle(name);
  const outputs: string[] = Array.isArray(event.payload?.commandOutput) ? event.payload.commandOutput : [];
  const goal = name.toLowerCase() === 'goal';
  return (
    <div className={cn('rounded-xl rounded-tr-sm border border-border/50 bg-user-message-bubble px-3.5 py-2 text-foreground', mobile ? 'max-w-[90%]' : 'max-w-[85%]')}>
      <div className="flex min-w-0 items-center gap-2">
        <CommandChip name={name} />
        {style.label && <span className="shrink-0 text-ui-xs text-foreground-subtlest">{style.label}</span>}
      </div>
      {goal && /^(clear|stop|off|cancel|reset)$/i.test(args)
        ? <p className="mt-1 text-ui-base text-foreground-subtle">{t('Clear the goal', '清除目标')}</p>
        : args && <Markdown text={args} className="mt-1 [&_.cc-code]:my-2" />}
      {outputs.map((output, i) => (
        <pre key={i} className="mt-1.5 max-h-48 overflow-auto rounded-md bg-background/60 px-2 py-1 font-mono text-ui-xs whitespace-pre-wrap break-words text-foreground-subtle"><OutputText text={output} /></pre>
      ))}
      {goal && <GoalStateFor seq={event.seq} />}
      {name.toLowerCase() === 'compact' && <CompactState event={event} />}
    </div>
  );
}

/** /compact: compacting while it is the latest turn of a running session, then done (the divider below has the sizes). */
function CompactState({ event }: { event: TranscriptEvent }) {
  const { tkey, session } = useConversation();
  const latest = useTranscripts(s => {
    const events = s.byKey[tkey]?.events;
    return !events?.some(e => e.kind === 'user' && e.seq > event.seq);
  });
  if (event.payload?.compactedAt) {
    return (
      <p className="mt-1 flex items-center gap-1 text-ui-xs text-success-surface-foreground">
        <CheckIcon className="size-3" />{t('Compacted', '已压缩')}
      </p>
    );
  }
  if (!latest || session.status !== 'running') return null;
  return (
    <p className="mt-1 flex items-center gap-1 text-ui-xs text-icon-purple">
      <LoaderCircleIcon className="size-3 animate-spin" />{t('Compacting…', '正在压缩…')}
    </p>
  );
}

function GoalStateFor({ seq }: { seq: number }) {
  const { tkey, session } = useConversation();
  const events = useTranscripts(s => s.byKey[tkey]?.events);
  const goals = useGoals(events);
  const running = session.status === 'running';
  const goal = useMemo(() => {
    const found = goals.find(g => g.seq === seq);
    return found && effectiveGoal(found, running, idleNote());
  }, [goals, seq, running]);
  return goal ? <GoalCardState goal={goal} /> : null;
}

/** Claude Code's reply to a local command with no command turn in view. */
export function CommandOutput({ event }: { event: TranscriptEvent }) {
  const name = String(event.payload?.local_command?.command || '');
  return (
    <div className="flex min-w-0 flex-col items-start gap-1 px-1.5">
      {name && <CommandChip name={name} />}
      <pre className="max-w-full overflow-auto rounded-md bg-surface px-2 py-1 font-mono text-ui-xs whitespace-pre-wrap break-words text-foreground-subtle"><OutputText text={event.text ?? ''} /></pre>
    </div>
  );
}

export const AssistantMessage = memo(function AssistantMessage({ event, streaming, opener, nested }: { event: TranscriptEvent; streaming: boolean; opener: boolean; nested?: boolean }) {
  const { session } = useConversation();
  const provider = providerOf(session);
  const model = session.live?.model || session.model;
  return (
    <MessageActions event={event} nested={nested} streaming={streaming} className="group/message min-w-0">
      {opener && (
        <div className="mb-1.5 flex items-center gap-1.5 text-ui-sm text-foreground-subtlest">
          <span className={cn('size-1.5 rounded-full', provider === 'claude' ? 'bg-brand' : 'bg-foreground-subtle')} />
          <span className="font-medium text-foreground-subtle">{providerName(provider)}</span>
          {model && <span>· {model}</span>}
        </div>
      )}
      <Markdown text={event.text || ''} streaming={streaming} />
    </MessageActions>
  );
});

export function ErrorCallout({ event }: { event: TranscriptEvent }) {
  return (
    <div role="alert" className="flex items-start gap-2 rounded-xl bg-destructive-surface px-3 py-2.5 text-destructive-surface-foreground">
      <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" />
      <p className="min-w-0 text-ui-base whitespace-pre-wrap break-words">{event.text || t('An error occurred.', '出现错误。')}</p>
    </div>
  );
}

/** The model's thinking summary (what the terminal shows with "· summary"): one line, expands to the whole text. */
export function Thinking({ event }: { event: TranscriptEvent }) {
  const [open, setOpen] = useState(false);
  const text = (event.text || '').trim();
  if (!text) return null;
  const head = text.replace(/\s+/g, ' ');
  return (
    <div className="text-ui-sm text-foreground-subtle">
      <button type="button" onClick={() => setOpen(v => !v)} aria-expanded={open}
        className="flex w-full min-w-0 items-start gap-1.5 text-left transition-colors hover:text-foreground">
        <ChevronRightIcon className={cn('mt-0.5 size-3.5 shrink-0 transition-transform', open && 'rotate-90')} />
        <span className="shrink-0 font-medium">{t('Thinking', '思考')}</span>
        {!open && <span className="min-w-0 truncate text-foreground-subtlest">{head}</span>}
      </button>
      {open && <Markdown text={text} className="mt-1 ml-5 text-foreground-subtle" />}
    </div>
  );
}

export function Recap({ event }: { event: TranscriptEvent }) {
  const { session } = useConversation();
  const key = `${session.id}:${event.seq}`;
  const hidden = usePrefs(s => s.hiddenRecaps.includes(key));
  if (hidden) return null;
  const dismiss = () => {
    const { hiddenRecaps, set } = usePrefs.getState();
    set({ hiddenRecaps: [...hiddenRecaps.filter(entry => typeof entry === 'string').slice(-199), key] });
  };
  return (
    <aside className="relative rounded-xl border border-border/60 bg-surface/60 py-2.5 pr-9 pl-3.5">
      <div className="mb-0.5 text-ui-sm font-medium text-foreground-subtle">{t('While you were away…', '你离开期间…')}</div>
      <Markdown text={(event.text || '').replace(/^(While you were away|你离开期间)[:：]\s*/, '')} className="text-foreground-subtle" />
      <button type="button" onClick={dismiss} aria-label={t('Dismiss', '关闭')}
        className="absolute top-2 right-2 flex size-6 items-center justify-center rounded-md text-foreground-subtlest transition-colors hover:bg-surface-hover hover:text-foreground">
        <XIcon className="size-3.5" />
      </button>
    </aside>
  );
}

// Claude Code names a teammate's colour; mapped onto the semantic tokens.
const TEAMMATE_DOT: Record<string, string> = {
  red: 'bg-destructive', orange: 'bg-warning', yellow: 'bg-warning', green: 'bg-success',
  blue: 'bg-icon-blue', cyan: 'bg-icon-blue', purple: 'bg-icon-purple', pink: 'bg-icon-purple',
};

export function TeammateMessage({ event }: { event: TranscriptEvent }) {
  const [open, setOpen] = useState(false);
  const p = event.payload ?? {};
  const name = p.name || p.teammate_id || t('teammate', '队友');
  return (
    <div className="rounded-xl border border-border/60 bg-card">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="flex w-full min-w-0 items-center gap-2 rounded-xl px-3 py-2 text-left text-ui-base transition-colors hover:bg-surface-hover/60">
        <UsersIcon className="size-3.5 shrink-0 text-foreground-subtlest" />
        <span className={cn('size-2 shrink-0 rounded-full', TEAMMATE_DOT[p.color] || 'bg-foreground-subtlest')} />
        <span className="shrink-0 font-medium text-foreground">@{name}</span>
        <span className="min-w-0 truncate text-foreground-subtle">{p.summary || t('Message from a teammate', '队友发来的消息')}</span>
        <ChevronRightIcon className={cn('ml-auto size-3.5 shrink-0 text-foreground-subtlest transition-transform duration-200', open && 'rotate-90')} />
      </button>
      <Expand open={open}><div className="border-t border-border/60 px-3 py-2.5"><Markdown text={event.text || ''} /></div></Expand>
    </div>
  );
}
