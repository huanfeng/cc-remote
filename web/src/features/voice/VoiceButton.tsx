// The mic button: tap to start, tap again to stop; the host recognizes the
// speech and the text is handed to the caller, which inserts it (never sends).
// The recording itself lives in voiceSession, so a keyboard shortcut and the
// button show the same state. Without a microphone API (plain HTTP) it picks a
// recording file instead.
import { useEffect, useRef, useState } from 'react';
import { Mic, Square, X } from 'lucide-react';
import { useBackend } from '@/backend/backend';
import type { VoiceTranscript } from '@/backend/types';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/components/lib/utils';
import { lang, t } from '@/lib/i18n';
import { usePrefs } from '@/lib/prefs';
import { voiceShortcutLabel } from '@/domain/voiceShortcut';
import { MAX_SECONDS, canRecord, wavFromFile } from './audio';
import { cancelVoice, startVoice, stopVoice, transcribeVoice, useVoiceSession, useVoiceTarget } from './voiceSession';

export interface VoiceButtonProps {
  mobile: boolean;
  disabled?: boolean;
  onText(result: VoiceTranscript): void;
  /** The composer or terminal this button belongs to (default: the closest [data-voice-root], else the parent). */
  root?: () => HTMLElement | null;
  className?: string;
}

export function VoiceButton({ mobile, disabled, onText, root, className }: VoiceButtonProps) {
  const backend = useBackend();
  const button = useRef<HTMLButtonElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const target = useVoiceTarget(root ?? (() => button.current?.closest<HTMLElement>('[data-voice-root]') ?? button.current?.parentElement ?? null), onText);
  const session = useVoiceSession();
  const mine = session.owner === target;
  const phase = mine ? session.phase : 'idle';
  const busy = !mine && session.phase !== 'idle'; // another composer or terminal is listening
  const shortcuts = usePrefs(s => s.voiceShortcuts);
  const seconds = useSeconds(phase === 'recording' ? session.startedAt : 0);

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const { wav, truncated } = await wavFromFile(file);
      if (truncated) toast(t(`Only the first ${MAX_SECONDS / 60} minutes are recognized.`, `只识别前 ${MAX_SECONDS / 60} 分钟。`));
      await transcribeVoice(backend, wav, target);
    } catch {
      toast(t('This audio file could not be read.', '无法读取这个音频文件。'), { variant: 'warning' });
    }
  };

  const click = () => {
    if (phase === 'recording') { void stopVoice(backend); return; }
    if (!canRecord()) { fileInput.current?.click(); return; }
    void startVoice(backend, target);
  };

  const size = mobile ? 'size-9' : 'size-8';
  const hint = !mobile && shortcuts.length ? `（${shortcuts.map(s => voiceShortcutLabel(s, lang === 'zh')).join(' / ')}）` : '';
  const label = phase === 'recording' ? t('Stop and recognize', '结束并识别')
    : phase === 'transcribing' ? t('Recognizing…', '识别中…')
      : phase === 'checking' ? t('Checking the speech model…', '正在检查语音模型…')
        : canRecord() ? t('Voice input', '语音输入') + hint : t('Voice input from a recording file (the microphone needs HTTPS)', '从录音文件识别（使用麦克风需要 HTTPS）');

  return <>
    {phase === 'recording' && <>
      <span className="ml-1 shrink-0 tabular-nums text-ui-sm text-destructive" aria-live="off">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>
      <button type="button" onClick={cancelVoice} aria-label={t('Cancel recording (Esc)', '取消录音（Esc）')} title={t('Cancel recording (Esc)', '取消录音（Esc）')}
        className={cn('flex shrink-0 items-center justify-center rounded-full text-foreground-subtle hover:bg-surface-hover hover:text-foreground', size)}>
        <X className="size-4" />
      </button>
    </>}
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          ref={button} type="button" aria-label={label} aria-pressed={phase === 'recording'}
          disabled={disabled || busy || phase === 'checking' || phase === 'starting' || phase === 'transcribing'}
          onClick={click}
          className={cn('relative ml-1 flex shrink-0 items-center justify-center rounded-full transition-colors disabled:pointer-events-none', size,
            phase === 'recording' ? 'bg-destructive text-destructive-foreground' : 'text-foreground-subtle hover:bg-surface-hover hover:text-foreground disabled:opacity-50', className)}
        >
          {phase === 'recording' && <span aria-hidden className="absolute inset-0 rounded-full bg-destructive/40 transition-transform duration-100" style={{ transform: `scale(${1 + session.level * 0.6})` }} />}
          <span className="relative">
            {phase === 'transcribing' || phase === 'starting' || phase === 'checking' ? <Spinner className="size-4" /> : phase === 'recording' ? <Square className="size-3 fill-current" /> : <Mic className="size-4" />}
          </span>
        </button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
    <input ref={fileInput} type="file" accept="audio/*" hidden onChange={e => { void onFile(e.target.files?.[0]); e.target.value = ''; }} />
  </>;
}

/** Whole seconds since a start time (0 when not running). */
function useSeconds(since: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!since) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [since]);
  return since ? Math.max(0, Math.floor((now - since) / 1000)) : 0;
}
