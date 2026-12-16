// Transcript marks that are not messages: where the context was cleared or
// compacted, and where the session's model, effort or permission mode changed.
// Pure (node tests import it directly), so only relative imports with extensions.

export type ContextMark =
  | { kind: 'clear' }
  | {
    kind: 'compact';
    trigger?: 'manual' | 'auto';
    pre?: number;
    post?: number;
    /** Share of the context the compaction removed, 0–100, when both sizes are known. */
    saved?: number;
  };

const size = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

/** Reads a compact event: the host's /clear marker or Claude's compact_boundary metadata. */
export function contextMark(payload: unknown): ContextMark {
  const p = (payload && typeof payload === 'object' ? payload : {}) as { clear?: unknown; compact_metadata?: Record<string, unknown> };
  if (p.clear === true) return { kind: 'clear' };
  const meta = p.compact_metadata && typeof p.compact_metadata === 'object' ? p.compact_metadata : {};
  const trigger = meta.trigger === 'manual' || meta.trigger === 'auto' ? meta.trigger : undefined;
  const pre = size(meta.pre_tokens), post = size(meta.post_tokens);
  const saved = pre && post !== undefined && post <= pre ? Math.round((1 - post / pre) * 100) : undefined;
  return { kind: 'compact', trigger, pre, post, saved };
}

export type SettingName = 'model' | 'effort' | 'permission-mode';

export interface SettingChange {
  name: SettingName;
  /** Effective values; "" is the engine's default. */
  from: string;
  to: string;
}

/** Reads the host's setting event ({ setting: { name, from, to } }). */
export function settingChange(payload: unknown): SettingChange | undefined {
  const s = (payload as { setting?: Record<string, unknown> } | undefined)?.setting;
  if (!s || typeof s !== 'object') return undefined;
  if (s.name !== 'model' && s.name !== 'effort' && s.name !== 'permission-mode') return undefined;
  const text = (v: unknown) => typeof v === 'string' ? v : '';
  return { name: s.name, from: text(s.from), to: text(s.to) };
}

/** Whole seconds between two timestamps, or undefined when either is unreadable or they run backwards. */
export function secondsBetween(from: string | undefined, to: string | undefined): number | undefined {
  const a = Date.parse(from || ''), b = Date.parse(to || '');
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return undefined;
  return Math.round((b - a) / 1000);
}
