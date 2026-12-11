import { readCodexUsage, type CodexEvent, type TokenCounts } from './codexStatus.ts';
import type { Provider } from './providers.ts';

type ContextLive = { contextTokens?: number; contextSize?: number; contextPercent?: number };
export type ContextReading = { percent?: number; tokens?: number; capacity?: number; total?: TokenCounts; last?: TokenCounts };
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const num = (value: unknown): number => (count(value) ? value : 0);

/**
 * A managed Claude Code session reports usage only in its `result` events. The
 * turn's totals add up every API call, so the context size is the last call
 * (`usage.iterations`), and the window comes from the model that did the most work.
 */
export function claudeResultContext(events: readonly CodexEvent[]): ContextReading {
  let reading: ContextReading = {};
  // Between a compaction and the next model output, the `result` that closes the
  // compacting turn still reports the pre-compaction call; the boundary's
  // post_tokens is the real size.
  let compacted = false;
  for (const event of events) {
    if (event.kind === 'compact') {
      const meta = (event.payload as { compact_metadata?: { post_tokens?: unknown } } | undefined)?.compact_metadata;
      reading = count(meta?.post_tokens) ? { tokens: meta.post_tokens, capacity: reading.capacity, percent: reading.capacity ? Math.min(100, meta.post_tokens / reading.capacity * 100) : undefined } : {};
      compacted = true;
      continue;
    }
    if (event.kind === 'assistant' || event.kind === 'tool') compacted = false;
    if (event.kind !== 'result' || compacted || !event.payload || typeof event.payload !== 'object') continue;
    const { usage, modelUsage } = event.payload as { usage?: { iterations?: unknown }; modelUsage?: Record<string, { contextWindow?: unknown; costUSD?: unknown }> };
    const calls = Array.isArray(usage?.iterations) ? usage.iterations : [];
    const last = calls[calls.length - 1] as Record<string, unknown> | undefined;
    const tokens = last ? num(last.input_tokens) + num(last.cache_creation_input_tokens) + num(last.cache_read_input_tokens) : 0;
    if (tokens === 0) continue; // a turn that failed before the model answered
    let capacity = 0, cost = -1;
    for (const m of Object.values(modelUsage ?? {})) {
      const window = num(m?.contextWindow);
      if (window > 0 && (num(m?.costUSD) > cost || capacity === 0)) { capacity = window; cost = num(m?.costUSD); }
    }
    reading = capacity > 0 ? { tokens, capacity, percent: Math.min(100, tokens / capacity * 100) } : { tokens };
  }
  return reading;
}

/** Cumulative session tokens are never a measure of the current context window. */
export function contextReading(provider: Provider, live?: ContextLive, events: readonly CodexEvent[] = []): ContextReading {
  if (provider === 'codex') {
    const hasReport = events.some(event => event.kind === 'status' && !!event.payload && typeof event.payload === 'object' && Object.prototype.hasOwnProperty.call(event.payload, 'tokenUsage'));
    if (hasReport) {
      const usage = readCodexUsage(events);
      const tokens = usage?.last?.totalTokens, capacity = usage?.modelContextWindow;
      return { total: usage?.total, last: usage?.last, capacity,
        tokens, percent: count(tokens) && capacity && capacity > 0 ? Math.min(100, tokens / capacity * 100) : undefined };
    }
  }
  const capacity = live?.contextSize, tokens = live?.contextTokens, percent = live?.contextPercent;
  if (!count(capacity) || capacity === 0 || !count(tokens)) return provider === 'claude' ? claudeResultContext(events) : {};
  return { capacity, tokens, percent: typeof percent === 'number' && Number.isFinite(percent) && percent >= 0 ? Math.min(100, percent) : Math.min(100, tokens / capacity * 100) };
}
