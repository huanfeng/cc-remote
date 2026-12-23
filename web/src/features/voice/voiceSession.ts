// One voice recording at a time for the whole page, shared by the mic buttons
// and the keyboard shortcuts. Recognized text goes to the target that started
// it: the composer or terminal that registered itself (see useVoiceTarget).
// Before the first recording the host is asked whether the model is ready, so
// nobody talks for a minute only to learn that nothing can recognize it.
import { useEffect, useRef } from 'react';
import { create } from 'zustand';
import type { Backend } from '@/backend/backend';
import { BackendError } from '@/backend/errors';
import type { VoiceTranscript } from '@/backend/types';
import { toast } from '@/components/ui/toast';
import { t } from '@/lib/i18n';
import { MAX_SECONDS, canRecord, startRecording, type Recording } from './audio';

export type VoicePhase = 'idle' | 'checking' | 'starting' | 'recording' | 'transcribing';

export interface VoiceTarget {
  /** The composer or terminal the text belongs to; focus inside it makes it the shortcut's target. */
  root(): HTMLElement | null;
  insert(result: VoiceTranscript): void;
}

interface VoiceSession {
  phase: VoicePhase;
  /** The target the current recording belongs to. */
  owner?: VoiceTarget;
  startedAt: number;
  level: number;
  /** The model prompt is open. */
  setup: boolean;
  /** A shortcut is being recorded in Settings: shortcuts are off meanwhile. */
  capturing: boolean;
}

export const useVoiceSession = create<VoiceSession>()(() => ({
  phase: 'idle', startedAt: 0, level: 0, setup: false, capturing: false,
}));

const set = useVoiceSession.setState;
let recording: Recording | undefined;
let request: AbortController | undefined;
let stopWhenStarted = false;
/** The host last confirmed ready: skips the check while it stays that way. */
let ready: Backend | undefined;

export const markVoiceUnready = () => { ready = undefined; };

/** Asks the host whether recognition can run now; opens the model prompt if not. */
async function check(backend: Backend) {
  if (ready === backend) return true;
  set({ phase: 'checking' });
  try {
    const status = await backend.voiceStatus();
    if (useVoiceSession.getState().phase !== 'checking') return false; // cancelled meanwhile
    if (!status.supported) {
      toast(t('Speech recognition does not run on this host\'s system.', '这台主机的系统不支持语音识别。'), { variant: 'warning' });
      return false;
    }
    if (!status.tiers.find(x => x.tier === status.tier)?.installed || status.install?.active) {
      set({ setup: true });
      return false;
    }
    ready = backend;
    return true;
  } catch (e) {
    toast(t(`Voice input is not available: ${e instanceof Error ? e.message : String(e)}`, `语音输入暂不可用：${e instanceof Error ? e.message : String(e)}`), { variant: 'warning' });
    return false;
  } finally {
    if (useVoiceSession.getState().phase === 'checking') set({ phase: 'idle' });
  }
}

export async function startVoice(backend: Backend, owner: VoiceTarget) {
  if (useVoiceSession.getState().phase !== 'idle') return;
  stopWhenStarted = false;
  set({ owner });
  if (!await check(backend)) { set({ owner: undefined }); return; }
  if (!canRecord()) {
    set({ owner: undefined });
    toast(t('The microphone needs HTTPS (or the desktop app).', '使用麦克风需要 HTTPS（或桌面应用）。'), { variant: 'warning' });
    return;
  }
  set({ phase: 'starting' });
  void backend.warmVoice();
  try {
    const next = await startRecording({
      onLevel: v => set({ level: Math.min(1, v * 8) }),
      onLimit: () => { toast(t(`Stopped at the ${MAX_SECONDS / 60}-minute limit.`, `已达到 ${MAX_SECONDS / 60} 分钟上限，自动结束。`)); void stopVoice(backend); },
    });
    if (useVoiceSession.getState().phase !== 'starting') { next.cancel(); return; } // cancelled meanwhile
    recording = next;
    set({ phase: 'recording', startedAt: Date.now() });
    if (stopWhenStarted) void stopVoice(backend);
  } catch (e) {
    set({ phase: 'idle', owner: undefined });
    const name = (e as { name?: string })?.name;
    toast(name === 'NotAllowedError' || name === 'SecurityError'
      ? t('Microphone access was denied. Allow it in the browser or system settings.', '麦克风权限被拒绝，请在浏览器或系统设置中允许。')
      : name === 'NotFoundError'
        ? t('No microphone was found.', '没有找到麦克风。')
        : t(`Could not start recording: ${String(e)}`, `无法开始录音：${String(e)}`), { variant: 'warning' });
  }
}

/** Ends the recording and recognizes it; called before it started, it stops as soon as it does. */
export async function stopVoice(backend: Backend) {
  const { phase } = useVoiceSession.getState();
  if (phase === 'checking' || phase === 'starting') { stopWhenStarted = true; return; }
  const r = recording;
  if (!r) return;
  recording = undefined;
  set({ level: 0 });
  const wav = await r.stop().catch(() => undefined);
  if (!wav) {
    set({ phase: 'idle', owner: undefined });
    toast(t('Too short to recognize.', '录音太短。'));
    return;
  }
  await transcribeVoice(backend, wav);
}

export async function transcribeVoice(backend: Backend, wav: Blob, owner?: VoiceTarget) {
  if (owner) set({ owner });
  set({ phase: 'transcribing' });
  const controller = new AbortController();
  request = controller;
  try {
    const result = await backend.transcribeVoice(wav, controller.signal);
    if (!result.text.trim()) toast(t('No speech was recognized.', '没有识别出内容。'), { variant: 'warning' });
    else useVoiceSession.getState().owner?.insert(result);
  } catch (e) {
    if (controller.signal.aborted) return;
    if (e instanceof BackendError && e.code === 'not-installed') { ready = undefined; set({ setup: true }); }
    else toast(e instanceof Error ? e.message : String(e), { variant: 'warning' });
  } finally {
    if (request === controller) { request = undefined; set({ phase: 'idle', owner: undefined }); }
  }
}

export function cancelVoice() {
  recording?.cancel();
  recording = undefined;
  request?.abort();
  request = undefined;
  set({ phase: 'idle', level: 0, owner: undefined });
}

export const closeVoiceSetup = () => set({ setup: false });

// --- targets -----------------------------------------------------------------

const targets: VoiceTarget[] = [];
let lastFocused: VoiceTarget | undefined;

if (typeof document !== 'undefined') {
  document.addEventListener('focusin', e => {
    const hit = targets.find(x => x.root()?.contains(e.target as Node));
    if (hit) lastFocused = hit;
  }, true);
}

const visible = (x: VoiceTarget) => { const el = x.root(); return !!el && el.isConnected && el.getClientRects().length > 0; };

/** Where a shortcut sends text: the target holding focus, else the last one used, else the newest visible. */
export function activeVoiceTarget(): VoiceTarget | undefined {
  const focused = document.activeElement;
  return targets.find(x => focused && x.root()?.contains(focused))
    ?? (lastFocused && targets.includes(lastFocused) && visible(lastFocused) ? lastFocused : undefined)
    ?? [...targets].reverse().find(visible);
}

/** Registers a place recognized text can go while the component is mounted. */
export function useVoiceTarget(root: () => HTMLElement | null, insert: (result: VoiceTranscript) => void): VoiceTarget {
  const latest = useRef({ root, insert });
  latest.current = { root, insert };
  const target = useRef<VoiceTarget>(undefined);
  target.current ??= { root: () => latest.current.root(), insert: r => latest.current.insert(r) };
  useEffect(() => {
    const me = target.current!;
    targets.push(me);
    return () => {
      targets.splice(targets.indexOf(me), 1);
      if (lastFocused === me) lastFocused = undefined;
      // Its text has nowhere to go any more.
      if (useVoiceSession.getState().owner === me) cancelVoice();
    };
  }, []);
  return target.current;
}
