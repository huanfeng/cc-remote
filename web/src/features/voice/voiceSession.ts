// One voice recording at a time for the whole page, shared by the mic buttons
// and the keyboard shortcuts. Recognized text goes to the target that started
// it: the composer or terminal that registered itself (see useVoiceTarget).
// Before the first recording the host is asked whether the model is ready, so
// nobody talks for a minute only to learn that nothing can recognize it.
//
// With live recognition on (the host's setting) the audio streams to the host
// while the person speaks: a preview shows what is being heard and each
// utterance is replaced by the accurate model's text at its pause. The whole
// recording is still kept here, so a broken stream falls back to recognizing
// it in one piece.
import { useEffect, useRef } from 'react';
import { create } from 'zustand';
import type { Backend } from '@/backend/backend';
import { BackendError } from '@/backend/errors';
import type { VoiceStream, VoiceTranscript } from '@/backend/types';
import { toast } from '@/components/ui/toast';
import { t } from '@/lib/i18n';
import { MAX_SECONDS, canRecord, joinLive, startRecording, type Recording } from './audio';

export type VoicePhase = 'idle' | 'checking' | 'starting' | 'recording' | 'transcribing';
/** Live recordings may run longer: the host recognizes them as they go. */
export const LIVE_MAX_SECONDS = 600;

export interface VoiceTarget {
  /** The composer or terminal the text belongs to; focus inside it makes it the shortcut's target. */
  root(): HTMLElement | null;
  insert(result: VoiceTranscript): void;
}

/** What the live stream has shown so far: finished utterances and the one in progress. */
export interface VoiceLive {
  finals: string[];
  preview: string;
}

interface VoiceSession {
  phase: VoicePhase;
  /** The target the current recording belongs to. */
  owner?: VoiceTarget;
  startedAt: number;
  level: number;
  live?: VoiceLive;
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
/** Whether that host wants live recognition. */
let liveMode = false;

interface LiveRun {
  stream: VoiceStream;
  finals: Map<number, string>;
  /** Each utterance's latest preview until its final arrives (several can wait at once). */
  previews: Map<number, string>;
  done: Promise<VoiceTranscript>;
  resolve(result: VoiceTranscript): void;
  reject(error: Error): void;
}
let run: LiveRun | undefined;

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
    // Another model may be downloading; only the one in use has to be here.
    if (!status.tiers.find(x => x.tier === status.tier)?.installed) {
      set({ setup: true });
      return false;
    }
    ready = backend;
    liveMode = !!status.live;
    return true;
  } catch (e) {
    toast(t(`Voice input is not available: ${e instanceof Error ? e.message : String(e)}`, `语音输入暂不可用：${e instanceof Error ? e.message : String(e)}`), { variant: 'warning' });
    return false;
  } finally {
    if (useVoiceSession.getState().phase === 'checking') set({ phase: 'idle' });
  }
}

const inOrder = (m: Map<number, string>) => [...m.entries()].sort((a, b) => a[0] - b[0]).map(([, text]) => text);

const showLive = (r: LiveRun) => {
  if (run !== r) return;
  set({ live: { finals: inOrder(r.finals), preview: joinLive(inOrder(r.previews)) } });
};

function openLive(backend: Backend): LiveRun | undefined {
  let resolve!: (result: VoiceTranscript) => void, reject!: (error: Error) => void;
  const done = new Promise<VoiceTranscript>((res, rej) => { resolve = res; reject = rej; });
  done.catch(() => {}); // a failure before anyone waits is handled where it happens
  const r = { finals: new Map(), previews: new Map(), done, resolve, reject } as unknown as LiveRun;
  try {
    r.stream = backend.openVoiceStream({
      open: () => {},
      preview: (seg, text) => { if (!r.finals.has(seg)) { r.previews.set(seg, text); showLive(r); } },
      final: (seg, text) => { r.finals.set(seg, text); r.previews.delete(seg); showLive(r); },
      done: result => r.resolve(result),
      error: (message, code) => {
        if (run !== r) return;
        if (code === 'not-installed') {
          cancelVoice();
          ready = undefined;
          set({ setup: true });
          return;
        }
        // Keep recording: the whole of it is recognized at the end instead.
        run = undefined;
        set({ live: undefined });
        if (useVoiceSession.getState().phase === 'recording') {
          toast(t('Live recognition stopped; the recording will be recognized when you finish.', '实时识别中断，结束录音后会整体识别。'), { variant: 'warning' });
        }
        r.reject(new Error(message));
      },
    });
  } catch {
    return undefined;
  }
  return r;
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
  const r = liveMode ? openLive(backend) : undefined;
  if (!r) void backend.warmVoice(); // the stream warms the models itself
  run = r;
  set({ live: r ? { finals: [], preview: '' } : undefined });
  const max = r ? LIVE_MAX_SECONDS : MAX_SECONDS;
  try {
    const next = await startRecording({
      maxSeconds: max,
      onPcm: r ? pcm => { if (run === r) r.stream.send(pcm); } : undefined,
      onLevel: v => set({ level: Math.min(1, v * 8) }),
      onLimit: () => { toast(t(`Stopped at the ${max / 60}-minute limit.`, `已达到 ${max / 60} 分钟上限，自动结束。`)); void stopVoice(backend); },
    });
    if (useVoiceSession.getState().phase !== 'starting') { next.cancel(); return; } // cancelled meanwhile
    recording = next;
    set({ phase: 'recording', startedAt: Date.now() });
    if (stopWhenStarted) void stopVoice(backend);
  } catch (e) {
    r?.stream.close();
    run = undefined;
    set({ phase: 'idle', owner: undefined, live: undefined });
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
  const rec = recording;
  if (!rec) return;
  recording = undefined;
  set({ level: 0 });
  const r = run;
  r?.stream.stop(); // the host starts on the last utterance while the WAV is made
  const wav = await rec.stop().catch(() => undefined);
  if (!wav) {
    r?.stream.close();
    run = undefined;
    set({ phase: 'idle', owner: undefined, live: undefined });
    toast(t('Too short to recognize.', '录音太短。'));
    return;
  }
  if (r && run === r) {
    set({ phase: 'transcribing' });
    try {
      const result = await r.done;
      if (run !== r) return; // cancelled
      run = undefined;
      deliver(result);
      set({ phase: 'idle', owner: undefined, live: undefined });
      return;
    } catch {
      if (useVoiceSession.getState().phase !== 'transcribing') return; // cancelled, or the model prompt took over
      // The stream broke: recognize the recording in one piece.
    }
  }
  await transcribeVoice(backend, wav);
}

function deliver(result: VoiceTranscript) {
  if (!result.text.trim()) toast(t('No speech was recognized.', '没有识别出内容。'), { variant: 'warning' });
  else useVoiceSession.getState().owner?.insert(result);
}

export async function transcribeVoice(backend: Backend, wav: Blob, owner?: VoiceTarget) {
  if (owner) set({ owner });
  set({ phase: 'transcribing', live: undefined });
  const controller = new AbortController();
  request = controller;
  try {
    deliver(await backend.transcribeVoice(wav, controller.signal));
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
  const r = run;
  run = undefined;
  r?.stream.close();
  r?.reject(new Error('cancelled'));
  set({ phase: 'idle', level: 0, owner: undefined, live: undefined });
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
