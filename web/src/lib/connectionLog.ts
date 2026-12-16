// What the page did to reach its host, for the connecting screen and for a report: each try of the
// first check, each address probed, each entry asked, what moved. Kept per host across reloads (a move
// to a new address reloads the page, and that is when the story matters), the last MAX entries.
// Steps still running (the probes and the entry run side by side) are shown as they go.
import { create } from 'zustand';

export type LogLevel = 'info' | 'ok' | 'warn' | 'error';
export interface LogEntry { at: number; level: LogLevel; text: string }
export interface LogStep { id: number; at: number; text: string }

export const MAX_LOG_ENTRIES = 300;
const PREFIX = 'ccn-connlog@';

interface ConnectionLog {
  entries: LogEntry[];
  /** What is running now, oldest first. */
  steps: LogStep[];
  /** The tries of the first check since the page opened. */
  attempt: number;
}

export const useConnectionLog = create<ConnectionLog>(() => ({ entries: [], steps: [], attempt: 0 }));

let key = '';
let nextStep = 1;

function readStored(k: string): LogEntry[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(k) || '[]');
    return Array.isArray(value)
      ? value.filter((e): e is LogEntry => !!e && typeof e.at === 'number' && typeof e.text === 'string').slice(-MAX_LOG_ENTRIES)
      : [];
  } catch { return []; }
}

function store(entries: LogEntry[]) {
  if (!key) return;
  try { localStorage.setItem(key, JSON.stringify(entries)); } catch { /* storage full or unavailable: the page still shows it */ }
}

/** Binds the log to a host: what it logged before (earlier pages) comes back, what follows is saved. */
export function openConnectionLog(hostId: string) {
  key = PREFIX + hostId;
  const earlier = readStored(key);
  const now = useConnectionLog.getState().entries;
  const entries = [...earlier, ...now].slice(-MAX_LOG_ENTRIES);
  useConnectionLog.setState({ entries });
  store(entries);
}

export function connLog(text: string, level: LogLevel = 'info') {
  const entries = [...useConnectionLog.getState().entries, { at: Date.now(), level, text }].slice(-MAX_LOG_ENTRIES);
  useConnectionLog.setState({ entries });
  store(entries);
}

/** Starts a step shown as running; the function it returns ends it, logging how it went. */
export function connStep(text: string): (result: string, level?: LogLevel) => void {
  const id = nextStep++;
  useConnectionLog.setState(s => ({ steps: [...s.steps, { id, at: Date.now(), text }] }));
  let ended = false;
  return (result, level = 'info') => {
    if (ended) return;
    ended = true;
    useConnectionLog.setState(s => ({ steps: s.steps.filter(x => x.id !== id) }));
    connLog(`${text} → ${result}`, level);
  };
}

/** Counts a new try of the first check; returns its number. */
export function nextAttempt(): number {
  const attempt = useConnectionLog.getState().attempt + 1;
  useConnectionLog.setState({ attempt });
  return attempt;
}

export function clearConnectionLog() {
  useConnectionLog.setState({ entries: [] });
  store([]);
}

const pad = (n: number, size = 2) => String(n).padStart(size, '0');
export const logTime = (at: number) => {
  const d = new Date(at);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
};
const logDate = (at: number) => { const d = new Date(at); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

/** Addresses in a text, for a screen shown with addresses hidden. */
export const maskAddresses = (text: string, mask: string) => text.replace(/\bhttps?:\/\/[^\s，。、）)]+/gi, mask);

/** The log as plain text, for copying into a report. */
export function logText(entries: LogEntry[], header = ''): string {
  let day = '';
  const lines = header ? [header] : [];
  for (const e of entries) {
    const d = logDate(e.at);
    if (d !== day) { day = d; lines.push(`# ${d}`); }
    lines.push(`${logTime(e.at)} ${e.level === 'info' ? ' ' : e.level === 'ok' ? '✓' : e.level === 'warn' ? '!' : '✗'} ${e.text}`);
  }
  return lines.join('\n');
}
