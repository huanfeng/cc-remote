// The main pane for a selected session: header, conversation or terminal, and
// the composer. Shared by the desktop and mobile shells.
import { useCallback, useRef, useState } from 'react';
import { useBackend } from '@/backend/backend';
import type { Provider, Session } from '@/backend/types';
import { hasFeature, leaveSelection, selectionKey, useApp, useSelectedSession } from '@/store/app';
import { ArrowLeft } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useTranscript } from '@/store/transcripts';
import { usePrefs } from '@/lib/prefs';
import { useUnclaimedEscape } from '@/lib/hooks';
import { t } from '@/lib/i18n';
import { SessionHeader } from './SessionHeader';
import { ConversationView } from '@/features/conversation/ConversationView';
import { HistoryComposer, HistoryEditProvider } from '@/features/conversation/HistoryComposer';
import { Composer } from '@/features/composer/Composer';
import { FileDockLayout } from '@/features/files/FileDock';
import type { FileReference } from '@/features/files/fileReference';
import { NativeFooter } from './NativeFooter';
import { TerminalView } from '@/features/terminal/TerminalView';
import { CodexTerminalHistory } from './CodexTerminalHistory';
import { StuckEscape } from '@/features/auth/StuckEscape';

export function SessionWorkspace({ mobile }: { mobile: boolean }) {
  const selection = useApp(s => s.selection);
  const session = useSelectedSession();
  const loaded = useApp(s => s.sessionsLoaded);
  if (!selection) return null;
  if (selection.kind === 'native') return <NativeWorkspace key={selectionKey(selection)} id={selection.id} provider={selection.provider} mobile={mobile} />;
  if (!session) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 p-6 text-center text-ui-base text-foreground-subtle">
        <StuckEscape delayMs={loaded ? 0 : 5000} />
        {loaded ? t('The session does not exist or was deleted.', '会话不存在或已被删除。') : t('Loading…', '加载中…')}
        {/* The list is the way on, and on a phone the only one: this view has no header with a back button. */}
        {loaded && (
          <Button variant="outline" size={mobile ? 'lg' : 'default'} onClick={leaveSelection}>
            <ArrowLeft className="size-4" />{t('Back to sessions', '返回会话列表')}
          </Button>
        )}
      </div>
    );
  }
  return <ManagedWorkspace key={session.id} session={session} mobile={mobile} />;
}

function ManagedWorkspace({ session, mobile }: { session: Session; mobile: boolean }) {
  const backend = useBackend();
  const key = selectionKey({ kind: 'session', id: session.id });
  const codexTerminal = session.mode === 'terminal' && session.provider === 'codex';
  const supportsCodexHistory = useApp(s => hasFeature(s.info, 'codex-terminal'));
  // A running terminal opens on the conversation, fresh or not: the first message can
  // be sent from the composer, which matters most on a phone.
  const [showCodexHistory, setShowCodexHistory] = useState(() => !!session.codexLaunchThreadId || session.online !== false);
  const [historyThread, setHistoryThread] = useState<string>();
  const codexHistory = codexTerminal && supportsCodexHistory && showCodexHistory;
  const codexThread = historyThread ?? session.codexLaunchThreadId;
  const codexKey = codexThread ? selectionKey({ kind: 'native', provider: 'codex', id: codexThread }) : '';
  const codexTranscript = useTranscript(codexKey, codexThread, 'codex');
  const transcript = useTranscript(key, session.id);
  const preferTerminal = usePrefs(s => !!s.terminalView[session.id]);
  const terminalView = session.mode === 'terminal' && (codexTerminal ? !codexHistory : preferTerminal);
  // Messages go to the terminal's own thread, not to a thread picked only for viewing.
  const codexOwnThread = !!codexThread && codexThread === session.codexLaunchThreadId;
  // A terminal without a thread yet is its own: the first message creates it.
  const codexFresh = !codexThread && session.online !== false;
  const composerVisible = !terminalView && (!codexTerminal || (codexHistory && (codexOwnThread || codexFresh)));
  const referenceTarget = useRef<((reference: FileReference) => void) | null>(null);
  const quoteTarget = useRef<((text: string) => void) | null>(null);
  const referenceFile = useCallback((reference: FileReference) => referenceTarget.current?.(reference), []);
  const quote = useCallback((text: string) => quoteTarget.current?.(text), []);
  const running = session.status === 'running';
  const stop = useCallback(() => { void backend.stop(session.id); }, [backend, session.id]);
  useUnclaimedEscape(running && composerVisible ? stop : undefined);

  return (
    <HistoryEditProvider>
      <div className="group/session flex h-full min-h-0 flex-col">
        <SessionHeader session={session} dockKey={session.id} mobile={mobile} terminalView={terminalView}
          onToggleCodexHistory={codexTerminal && supportsCodexHistory ? () => setShowCodexHistory(show => !show) : undefined} />
        <FileDockLayout dockKey={session.id} projectCwd={session.cwd} mobile={mobile} onReference={composerVisible ? referenceFile : undefined} footer={composerVisible && (
          <HistoryComposer session={session} mobile={mobile} referenceTarget={referenceTarget}>
            <Composer session={session} transcript={codexTerminal ? codexTranscript : transcript} mobile={mobile} referenceTarget={referenceTarget} quoteTarget={quoteTarget} />
          </HistoryComposer>
        )}>
          {terminalView ? (
            <TerminalView session={session} mobile={mobile} />
          ) : codexHistory ? (
            <CodexTerminalHistory session={session} mobile={mobile} thread={codexThread} tkey={codexKey} transcript={codexTranscript}
              own={codexOwnThread || codexFresh} onSelectThread={setHistoryThread}
              onResume={() => setShowCodexHistory(false)} />
          ) : (
            <ConversationView tkey={key} session={session} transcript={transcript} mobile={mobile} quote={quote} referenceFile={referenceFile} />
          )}
        </FileDockLayout>
      </div>
    </HistoryEditProvider>
  );
}

function NativeWorkspace({ id, provider, mobile }: { id: string; provider: Provider; mobile: boolean }) {
  const key = selectionKey({ kind: 'native', id, provider });
  const transcript = useTranscript(key, id, provider);
  const session: Session = transcript.session ?? { id, provider, title: '…', cwd: '', updatedAt: '' };
  return (
    <HistoryEditProvider>
      <div className="flex h-full min-h-0 flex-col">
        <SessionHeader session={session} dockKey={key} mobile={mobile} native />
        <FileDockLayout dockKey={key} mobile={mobile} footer={(
          <HistoryComposer session={session} native={provider} mobile={mobile}>
            <NativeFooter id={id} provider={provider} cwd={session.cwd} profileId={session.profileId} loaded={!!transcript.session} />
          </HistoryComposer>
        )}>
          <ConversationView tkey={key} session={session} transcript={transcript} native={provider} mobile={mobile} />
        </FileDockLayout>
      </div>
    </HistoryEditProvider>
  );
}
