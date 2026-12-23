// The mic button: tap to start, tap again to stop; the host recognizes the
// speech and the text is handed to the caller, which inserts it (never sends).
// Without a microphone API (plain HTTP) it picks a recording file instead.
import { useEffect, useRef, useState } from 'react';
import { Mic, Square, X } from 'lucide-react';
import { useBackend } from '@/backend/backend';
import { BackendError } from '@/backend/errors';
import type { VoiceTranscript } from '@/backend/types';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/components/lib/utils';
import { t } from '@/lib/i18n';
import { MAX_SECONDS, canRecord, startRecording, wavFromFile, type Recording } from './audio';
import { VoiceModels, useVoiceStatus } from './VoiceModels';

type Phase = 'idle' | 'starting' | 'recording' | 'transcribing';

export interface VoiceButtonProps {
  mobile: boolean;
  disabled?: boolean;
  onText(result: VoiceTranscript): void;
  className?: string;
}

export function VoiceButton({ mobile, disabled, onText, className }: VoiceButtonProps) {
  const backend = useBackend();
  const [phase, setPhase] = useState<Phase>('idle');
  const [seconds, setSeconds] = useState(0);
  const [level, setLevel] = useState(0);
  const [setup, setSetup] = useState(false);
  const recording = useRef<Recording | undefined>(undefined);
  const request = useRef<AbortController | undefined>(undefined);
  const fileInput = useRef<HTMLInputElement>(null);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  // Leaving the page (or the session) mid-recording releases the microphone.
  useEffect(() => () => { recording.current?.cancel(); request.current?.abort(); }, []);

  useEffect(() => {
    if (phase !== 'recording') return;
    const started = Date.now();
    setSeconds(0);
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 250);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); } };
    window.addEventListener('keydown', onKey, true);
    return () => { window.clearInterval(timer); window.removeEventListener('keydown', onKey, true); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  const transcribe = async (wav: Blob) => {
    setPhase('transcribing');
    const controller = new AbortController();
    request.current = controller;
    try {
      const result = await backend.transcribeVoice(wav, controller.signal);
      if (!result.text.trim()) toast(t('No speech was recognized.', '没有识别出内容。'), { variant: 'warning' });
      else onTextRef.current(result);
    } catch (e) {
      if (controller.signal.aborted) return;
      if (e instanceof BackendError && e.code === 'not-installed') setSetup(true);
      else toast(e instanceof Error ? e.message : String(e), { variant: 'warning' });
    } finally {
      if (request.current === controller) request.current = undefined;
      setPhase('idle');
    }
  };

  const start = async () => {
    if (!canRecord()) {
      fileInput.current?.click();
      return;
    }
    setPhase('starting');
    void backend.warmVoice();
    try {
      recording.current = await startRecording({
        onLevel: v => setLevel(Math.min(1, v * 8)),
        onLimit: () => { toast(t(`Stopped at the ${MAX_SECONDS / 60}-minute limit.`, `已达到 ${MAX_SECONDS / 60} 分钟上限，自动结束。`)); void stop(); },
      });
      setPhase('recording');
    } catch (e) {
      setPhase('idle');
      const name = (e as { name?: string })?.name;
      toast(name === 'NotAllowedError' || name === 'SecurityError'
        ? t('Microphone access was denied. Allow it in the browser or system settings.', '麦克风权限被拒绝，请在浏览器或系统设置中允许。')
        : name === 'NotFoundError'
          ? t('No microphone was found.', '没有找到麦克风。')
          : t(`Could not start recording: ${String(e)}`, `无法开始录音：${String(e)}`), { variant: 'warning' });
    }
  };

  const stop = async () => {
    const r = recording.current;
    if (!r) return;
    recording.current = undefined;
    setLevel(0);
    const wav = await r.stop().catch(() => undefined);
    if (!wav) {
      setPhase('idle');
      toast(t('Too short to recognize.', '录音太短。'));
      return;
    }
    await transcribe(wav);
  };

  function cancel() {
    recording.current?.cancel();
    recording.current = undefined;
    request.current?.abort();
    setLevel(0);
    setPhase('idle');
  }

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const { wav, truncated } = await wavFromFile(file);
      if (truncated) toast(t(`Only the first ${MAX_SECONDS / 60} minutes are recognized.`, `只识别前 ${MAX_SECONDS / 60} 分钟。`));
      await transcribe(wav);
    } catch {
      toast(t('This audio file could not be read.', '无法读取这个音频文件。'), { variant: 'warning' });
    }
  };

  const size = mobile ? 'size-9' : 'size-8';
  const label = phase === 'recording' ? t('Stop and recognize', '结束并识别')
    : phase === 'transcribing' ? t('Recognizing…', '识别中…')
      : canRecord() ? t('Voice input', '语音输入') : t('Voice input from a recording file (the microphone needs HTTPS)', '从录音文件识别（使用麦克风需要 HTTPS）');

  return <>
    {phase === 'recording' && <>
      <span className="ml-1 shrink-0 tabular-nums text-ui-sm text-destructive" aria-live="off">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>
      <button type="button" onClick={cancel} aria-label={t('Cancel recording (Esc)', '取消录音（Esc）')} title={t('Cancel recording (Esc)', '取消录音（Esc）')}
        className={cn('flex shrink-0 items-center justify-center rounded-full text-foreground-subtle hover:bg-surface-hover hover:text-foreground', size)}>
        <X className="size-4" />
      </button>
    </>}
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button" aria-label={label} aria-pressed={phase === 'recording'}
          disabled={disabled || phase === 'starting' || phase === 'transcribing'}
          onClick={() => void (phase === 'recording' ? stop() : start())}
          className={cn('relative ml-1 flex shrink-0 items-center justify-center rounded-full transition-colors disabled:pointer-events-none', size,
            phase === 'recording' ? 'bg-destructive text-destructive-foreground' : 'text-foreground-subtle hover:bg-surface-hover hover:text-foreground disabled:opacity-50', className)}
        >
          {phase === 'recording' && <span aria-hidden className="absolute inset-0 rounded-full bg-destructive/40 transition-transform duration-100" style={{ transform: `scale(${1 + level * 0.6})` }} />}
          <span className="relative">
            {phase === 'transcribing' || phase === 'starting' ? <Spinner className="size-4" /> : phase === 'recording' ? <Square className="size-3 fill-current" /> : <Mic className="size-4" />}
          </span>
        </button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
    <input ref={fileInput} type="file" accept="audio/*" hidden onChange={e => { void onFile(e.target.files?.[0]); e.target.value = ''; }} />
    {setup && <VoiceSetupDialog onClose={() => setSetup(false)} />}
  </>;
}

/** Shown when the mic is used before the host has a model. */
function VoiceSetupDialog({ onClose }: { onClose(): void }) {
  const { status, setStatus, refresh } = useVoiceStatus();
  const ready = status?.tiers.find(x => x.tier === status.tier)?.installed;
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-w-lg gap-0 p-0">
        <div className="px-5 pb-2 pt-5">
          <DialogTitle>{t('Download the speech model', '下载语音模型')}</DialogTitle>
          <DialogDescription className="mt-1.5">
            {ready
              ? t('The model is ready. Tap the microphone again to speak.', '模型已就绪，再点一次麦克风即可说话。')
              : t('Voice input recognizes speech on this host with a local model, which is downloaded once. Other models can be chosen in Settings → Host.', '语音输入由这台主机上的本地模型识别，需要先下载一次模型。在「设置 → 主机」里可以换用其他模型。')}
          </DialogDescription>
        </div>
        {status ? <VoiceModels status={status} only={status.tier} onChange={next => { if (next) setStatus(next); else void refresh(); }} /> : <div className="flex justify-center p-6"><Spinner /></div>}
      </DialogContent>
    </Dialog>
  );
}
