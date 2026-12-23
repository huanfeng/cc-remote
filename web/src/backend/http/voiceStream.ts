// Live voice input: POST /api/voice/stream/ticket, then a WebSocket to
// /api/voice/stream?ticket=… that takes 16 kHz PCM as binary frames and
// answers with preview/final/done/error text frames (internal/server/voice_stream.go).
// Audio recorded before the socket opens waits in a queue.
import type { VoiceStream, VoiceStreamHandlers, VoiceTranscript } from '../types.ts';
import type { HttpClient } from './client.ts';
import { socketUrl, type WebSocketCtor, type WebSocketLike } from './terminal.ts';

const OPEN = 1;

export function openVoiceStream(client: HttpClient, Socket: WebSocketCtor, h: VoiceStreamHandlers): VoiceStream {
  const t = (en: string, zh: string) => client.t(en, zh);
  const abort = new AbortController();
  let ws: WebSocketLike | undefined;
  let queue: Int16Array[] = [];
  let stopping = false;
  let ended = false;

  const end = () => {
    if (ended) return false;
    ended = true;
    abort.abort();
    if (ws) { ws.onmessage = ws.onclose = ws.onerror = ws.onopen = null; ws.close(); }
    return true;
  };
  const fail = (message: string, code?: string) => { if (end()) h.error(message, code); };
  const write = (pcm: Int16Array) => ws!.send(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength) as ArrayBuffer);

  void (async () => {
    let ticket: string;
    try {
      ticket = (await client.json<{ ticket: string }>('/api/voice/stream/ticket', { method: 'POST', signal: abort.signal })).ticket;
    } catch (e) {
      if (!ended) fail(e instanceof Error ? e.message : String(e), 'connection');
      return;
    }
    if (ended) return;
    try {
      ws = new Socket(socketUrl(client.url(`/api/voice/stream?ticket=${encodeURIComponent(ticket)}`)));
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e), 'connection');
      return;
    }
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      if (ended) return;
      for (const pcm of queue) write(pcm);
      queue = [];
      if (stopping) ws!.send(JSON.stringify({ type: 'stop' }));
      h.open();
    };
    ws.onmessage = ev => {
      if (ended || typeof ev.data !== 'string') return;
      let m: { type?: string; seg?: number; text?: string; error?: string; code?: string } & Partial<VoiceTranscript>;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === 'preview') h.preview(m.seg ?? 0, m.text ?? '');
      else if (m.type === 'final') h.final(m.seg ?? 0, m.text ?? '');
      else if (m.type === 'error') fail(m.error || t('Speech recognition failed', '语音识别失败'), m.code);
      else if (m.type === 'done' && end()) {
        h.done({ text: m.text ?? '', raw: m.raw ?? '', tier: m.tier ?? 'accurate', ms: m.ms ?? 0, audioMs: m.audioMs ?? 0, coldStart: !!m.coldStart });
      }
    };
    ws.onerror = () => { /* a close event follows */ };
    ws.onclose = ev => fail(ev.reason || t(`The voice connection closed (${ev.code})`, `语音连接已断开（${ev.code}）`), 'connection');
  })();

  return {
    send(pcm) {
      if (ended || stopping) return;
      if (ws?.readyState === OPEN) write(pcm);
      else queue.push(pcm);
    },
    stop() {
      if (ended || stopping) return;
      stopping = true;
      if (ws?.readyState === OPEN) ws.send(JSON.stringify({ type: 'stop' }));
    },
    close() { end(); },
  };
}
