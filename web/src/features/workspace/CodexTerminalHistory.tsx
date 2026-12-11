import { useState } from 'react';
import { useBackend } from '@/backend/backend';
import type { Session } from '@/backend/types';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { ConversationView } from '@/features/conversation/ConversationView';
import { useForkConversation } from '@/features/conversation/useForkConversation';
import { useNativeSessions } from '@/features/sidebar/useNativeSessions';
import { t } from '@/lib/i18n';
import { switchSessionMode } from '@/features/session/switchMode';
import { hasFeature, select, useApp } from '@/store/app';
import type { TranscriptState } from '@/store/transcripts';

export function CodexTerminalHistory({ session, mobile, thread, tkey: key, transcript, own, onSelectThread, onResume }: {
  session: Session; mobile: boolean; thread?: string; tkey: string; transcript: TranscriptState; own: boolean;
  onSelectThread: (id: string) => void; onResume: () => void;
}) {
  const backend = useBackend();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [switching, setSwitching] = useState(false);
  const canManage = useApp(s => hasFeature(s.info, 'codex-terminal-managed'));
  const threadId = thread;
  const branch = useForkConversation(transcript.session ?? { ...session, canFork: false }, 'codex');
  // The terminal's own status and sent messages decorate its thread's history.
  const view = { ...(transcript.session ?? { ...session, id: threadId ?? session.id }), ...(own ? { status: session.status, queued: session.queued, live: session.live } : {}) };
  const title = transcript.session?.title;
  const saved = transcript.session;

  async function resume() {
    if (!saved || resuming) return;
    setResuming(true);
    try {
      const resumed = await backend.createSession({ provider: 'codex', mode: 'terminal', title: '', cwd: saved.cwd, resume: saved.id });
      const open = () => {
        useApp.setState(state => ({
          sidebarTab: 'sessions',
          sessions: state.sessions.some(item => item.id === resumed.id)
            ? state.sessions.map(item => item.id === resumed.id ? resumed : item)
            : [resumed, ...state.sessions],
        }));
        select({ kind: 'session', id: resumed.id });
        onResume();
      };
      if (useApp.getState().selection?.id === session.id) open();
      else toast(t('Codex terminal resumed.', 'Codex 终端已恢复。'), { actionLabel: t('Open', '打开'), onAction: open });
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), { variant: 'warning' });
    } finally {
      setResuming(false);
    }
  }

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-4 py-2">
        <div className="min-w-0 flex-1 text-ui-sm">
          {threadId && (
            <p className="truncate text-foreground" title={threadId}>
              {own ? t('This terminal', '此终端的对话') : t('Selected thread', '已选对话')}
              {title && <> · {title}</>}
            </p>
          )}
          <p className="text-foreground-subtle">{own
            ? t('Messages are typed into the Codex terminal. Answer approvals and prompts in the Terminal tab.', '消息会输入到 Codex 终端。审批和选择类提示请在「终端」中处理。')
            : t('Read-only view of another thread. Pick this terminal\'s thread to send messages.', '正在只读查看其它对话，选回此终端的对话后才能发送消息。')}</p>
        </div>
        {own && !!threadId && canManage && session.status !== 'running' && (
          <Button variant="outline" size="sm" disabled={switching} onClick={() => {
            setSwitching(true);
            void switchSessionMode(backend, session.id, 'managed').finally(() => setSwitching(false));
          }}>
            {switching ? t('Switching…', '正在切换…') : t('Switch to managed', '转为托管对话')}
          </Button>
        )}
        {session.online === false && saved && !transcript.error && (
          <Button variant="outline" size="sm" disabled={resuming || branch.busy} onClick={() => void resume()}>
            {resuming ? t('Resuming…', '正在恢复…') : t('Resume terminal', '恢复终端')}
          </Button>
        )}
        {session.online === false && branch.enabled && !transcript.error && (
          <Button variant="outline" size="sm" disabled={branch.busy || resuming} onClick={() => void branch.fork()}>
            {t('Branch into managed chat', '分支到托管对话')}
          </Button>
        )}
        <Dialog open={pickerOpen} onOpenChange={setPickerOpen}>
          <DialogTrigger asChild>
            <Button variant="outline" size="sm">{t('Choose thread', '选择对话')}</Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>{t('Choose a Codex thread', '选择 Codex 对话')}</DialogTitle>
              <DialogDescription>{t('Choose a saved thread from this project. Its selection only changes the history shown here.', '选择此项目中已保存的对话。此选择只影响此处展示的历史。')}</DialogDescription>
            </DialogHeader>
            {pickerOpen && <ThreadPicker cwd={session.cwd} current={threadId} onSelect={id => { onSelectThread(id); setPickerOpen(false); }} />}
          </DialogContent>
        </Dialog>
      </div>
      {(threadId || own) && (!transcript.error || transcript.loaded) ? (
        <ConversationView key={key || session.id} tkey={key || `codex-new:${session.id}`} session={view} liveTerminal={own}
          transcript={transcript} native="codex" mobile={mobile} />
      ) : (
        <div role="status" className="flex flex-1 items-center justify-center px-6 text-center text-ui-base text-foreground-subtle">
          {transcript.error ?? t('Choose a saved thread to view its conversation history.', '选择一条已保存的对话来查看历史。')}
        </div>
      )}
    </>
  );
}

function ThreadPicker({ cwd, current, onSelect }: { cwd: string; current?: string; onSelect: (id: string) => void }) {
  const { list, error, loading } = useNativeSessions('codex');
  const pathKey = (path: string) => /^[a-z]:[\\/]/i.test(path)
    ? path.replaceAll('\\', '/').replace(/\/$/, '').toLowerCase()
    : path.replace(/\/$/, '');
  const project = pathKey(cwd);
  const threads = list?.filter(thread => pathKey(thread.cwd) === project);
  if (!threads?.length) {
    return <p role="status" className="text-ui-sm text-foreground-subtle">{error ?? (loading
      ? t('Loading Codex history…', '正在加载 Codex 历史…')
      : t('This project has no saved Codex history yet.', '此项目还没有已保存的 Codex 历史。'))}</p>;
  }
  return (
    <ul className="max-h-[55dvh] space-y-1 overflow-y-auto">
      {threads.map(thread => (
        <li key={thread.id}>
          <Button variant={thread.id === current ? 'secondary' : 'ghost'} className="h-auto w-full flex-col items-start gap-0.5 px-3 py-2"
            onClick={() => onSelect(thread.id)}>
            <span className="w-full truncate text-left">{thread.title || thread.id}</span>
            <span className="w-full truncate text-left text-ui-xs text-foreground-subtle">{thread.id}</span>
          </Button>
        </li>
      ))}
    </ul>
  );
}
