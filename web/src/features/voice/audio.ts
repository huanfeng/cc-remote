// Captures speech in the page and encodes it the way the host's recognizer
// wants it: 16 kHz, mono, 16-bit PCM WAV.
//
// ScriptProcessorNode rather than an AudioWorklet: a worklet loads its code
// with addModule, which the app's CSP (script-src 'self') refuses for blob
// URLs, and voice needs no more than what the main thread can keep up with.

export const SAMPLE_RATE = 16000;
export const MAX_SECONDS = 120;
/** Shorter than this is a slip of the finger, not speech. */
export const MIN_SECONDS = 0.3;

/** Recording needs a secure page (HTTPS, localhost or the app) and a microphone API. */
export function canRecord() {
  return typeof window !== 'undefined' && window.isSecureContext && !!navigator.mediaDevices?.getUserMedia;
}

export interface Recording {
  /** Ends the recording and returns it as WAV, or undefined when too short. */
  stop(): Promise<Blob | undefined>;
  cancel(): void;
}

export interface RecordingOptions {
  /** RMS level 0..1, a few times a second. */
  onLevel?(level: number): void;
  /** The limit was reached; the caller should stop. */
  onLimit?(): void;
  /** 16 kHz samples as they are recorded (live recognition). */
  onPcm?(pcm: Int16Array): void;
  /** Default MAX_SECONDS. */
  maxSeconds?: number;
}

export async function startRecording(o: RecordingOptions = {}): Promise<Recording> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const context = new AudioContext();
  if (context.state === 'suspended') await context.resume().catch(() => {});
  const source = context.createMediaStreamSource(stream);
  const processor = context.createScriptProcessor(4096, 1, 1);
  // The processor only runs while connected to the output; a muted gain keeps it silent.
  const mute = context.createGain();
  mute.gain.value = 0;
  const chunks: Float32Array[] = [];
  let length = 0;
  let limited = false;
  const limit = (o.maxSeconds ?? MAX_SECONDS) * context.sampleRate;
  const live = o.onPcm && new Downsampler(context.sampleRate);
  processor.onaudioprocess = event => {
    if (limited) return;
    const data = event.inputBuffer.getChannelData(0);
    chunks.push(new Float32Array(data));
    length += data.length;
    if (live) o.onPcm!(live.push(data));
    let sum = 0;
    for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
    o.onLevel?.(Math.sqrt(sum / data.length));
    if (length >= limit) { limited = true; o.onLimit?.(); }
  };
  source.connect(processor);
  processor.connect(mute);
  mute.connect(context.destination);

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    processor.onaudioprocess = null;
    source.disconnect();
    processor.disconnect();
    mute.disconnect();
    for (const track of stream.getTracks()) track.stop();
    void context.close().catch(() => {});
  };
  return {
    async stop() {
      const rate = context.sampleRate;
      close();
      if (length < MIN_SECONDS * rate) return undefined;
      const samples = new Float32Array(Math.min(length, limit));
      let at = 0;
      for (const chunk of chunks) {
        const n = Math.min(chunk.length, samples.length - at);
        samples.set(chunk.subarray(0, n), at);
        at += n;
        if (at >= samples.length) break;
      }
      return encodeWav(await resample(samples, rate));
    },
    cancel: close,
  };
}

/**
 * Streaming 16 kHz conversion for live recognition: each output sample is the
 * mean of the input samples it covers, a box filter that keeps most aliasing
 * out without the look-ahead OfflineAudioContext needs.
 */
export class Downsampler {
  private readonly step: number;
  private next: number;
  private pos = 0;
  private sum = 0;
  private n = 0;
  constructor(rate: number) { this.step = rate / SAMPLE_RATE; this.next = this.step; }
  push(input: Float32Array): Int16Array {
    const out = new Int16Array(Math.ceil(input.length / this.step) + 1);
    let k = 0;
    for (let i = 0; i < input.length; i++) {
      this.sum += input[i];
      this.n++;
      this.pos++;
      if (this.pos >= this.next) {
        const v = Math.max(-1, Math.min(1, this.sum / this.n));
        out[k++] = v < 0 ? v * 0x8000 : v * 0x7fff;
        this.sum = 0;
        this.n = 0;
        this.next += this.step;
      }
    }
    return out.subarray(0, k);
  }
}

/** Resamples to 16 kHz; OfflineAudioContext filters as it goes, unlike picking every third sample. */
async function resample(samples: Float32Array, rate: number): Promise<Float32Array> {
  if (rate === SAMPLE_RATE) return samples;
  const frames = Math.ceil(samples.length * SAMPLE_RATE / rate);
  const offline = new OfflineAudioContext(1, frames, SAMPLE_RATE);
  const buffer = offline.createBuffer(1, samples.length, rate);
  buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, 0);
  const node = offline.createBufferSource();
  node.buffer = buffer;
  node.connect(offline.destination);
  node.start();
  return (await offline.startRendering()).getChannelData(0);
}

/** Decodes an audio file the browser can play (the fallback without a microphone) into 16 kHz WAV. */
export async function wavFromFile(file: Blob): Promise<{ wav: Blob; seconds: number; truncated: boolean }> {
  // decodeAudioData resamples to the context's rate.
  const offline = new OfflineAudioContext(1, 1, SAMPLE_RATE);
  const decoded = await offline.decodeAudioData(await file.arrayBuffer());
  const total = decoded.length;
  const n = Math.min(total, MAX_SECONDS * SAMPLE_RATE);
  const mono = new Float32Array(n);
  for (let c = 0; c < decoded.numberOfChannels; c++) {
    const data = decoded.getChannelData(c);
    for (let i = 0; i < n; i++) mono[i] += data[i] / decoded.numberOfChannels;
  }
  return { wav: encodeWav(mono), seconds: n / SAMPLE_RATE, truncated: total > n };
}

export function encodeWav(samples: Float32Array): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const text = (at: number, s: string) => { for (let i = 0; i < s.length; i++) view.setUint8(at + i, s.charCodeAt(i)); };
  text(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

/** Puts recognized text in at the caret, with a space where it meets a Latin word. */
export function insertText(text: string, at: number, insert: string): { text: string; start: number; caret: number } {
  const word = /[A-Za-z0-9]/;
  const before = text.slice(0, at);
  const after = text.slice(at);
  const lead = before && word.test(before.at(-1)!) && word.test(insert[0] ?? '') ? ' ' : '';
  const trail = after && word.test(after[0]) && word.test(insert.at(-1) ?? '') ? ' ' : '';
  const start = before.length + lead.length;
  return { text: before + lead + insert + trail + after, start, caret: start + insert.length + trail.length };
}

/** Utterance transcripts joined the way the host joins them: a space only between two Latin words. */
export function joinLive(parts: string[]) {
  let out = '';
  for (const raw of parts) {
    const p = raw.trim();
    if (!p) continue;
    if (/[A-Za-z0-9]$/.test(out) && /^[A-Za-z0-9]/.test(p)) out += ' ';
    out += p;
  }
  return out;
}
