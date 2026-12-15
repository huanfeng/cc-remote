// Pure /goal tracking (no React, relative imports only; node tests load it).
//
// Claude Code's /goal <condition> keeps a session working until the condition
// holds: a Stop hook checks it after each turn. In a managed session the
// transcript carries:
// - the user turn "/goal <condition>" (or "/goal clear");
// - Claude Code's own reply to it, marked with payload.local_command
//   (internal/claude/run.go): "Goal set: …", or why it refused;
// - system "active_goal" status events after each check: value null once the
//   goal is cleared or met, else the goal with its iterations and last_reason;
// - system "informational" notices: "Goal paused — …", "Goal cleared after …".
// The fields of active_goal are read defensively: the schema is Claude Code's.
import { slashCommand } from './commands.ts';
import { t } from '../lib/i18n.ts';

export type GoalStatus = 'active' | 'paused' | 'met' | 'cleared' | 'failed';

export interface Goal {
  /** Seq of the event that started it: the /goal turn, or the first status seen. */
  seq: number;
  objective: string;
  status: GoalStatus;
  startedAt: string;
  endedAt?: string;
  pausedAt?: string;
  /** Times the condition was checked and found not met yet. */
  checks: number;
  /** Why the last check found it not met. */
  lastReason?: string;
  /** Claude Code's words for a pause, a clear or a refusal. */
  note?: string;
}

type GoalEvent = { seq: number; kind: string; text?: string; payload?: any; createdAt: string };

const CLEAR_ARGS = /^(clear|stop|off|cancel|reset)$/i;
const OTHER_ARGS = /^(status|show|pause|resume|edit)$/i;

const open = (goal: Goal | undefined): goal is Goal => !!goal && (goal.status === 'active' || goal.status === 'paused');
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** "Goal paused — the request was rate limited — send a message to continue" → "the request was rate limited". */
function noticeDetail(text: string, head: RegExp): string | undefined {
  const rest = text.replace(head, '').replace(/^[\s:：—–-]+/, '');
  const parts = rest.split(/\s+[—–]\s+/).map(part => part.trim()).filter(Boolean);
  const kept = parts.filter(part => !/^send a message to continue\.?$/i.test(part) && !/^run \/goal again/i.test(part));
  return kept.join(' — ') || undefined;
}

/** An active_goal event's goal: null once cleared. Read defensively: the shape is Claude Code's. */
function goalValue(payload: any): any {
  if ('value' in payload) return payload.value;
  if ('goal' in payload) return payload.goal;
  if ('active_goal' in payload) return payload.active_goal;
  return payload;
}

/** Every goal of the transcript, oldest first. At most the last one is still open. */
export function deriveGoals(events: readonly GoalEvent[]): Goal[] {
  const goals: Goal[] = [];
  let current: Goal | undefined;
  let clearing = false;
  const close = (status: GoalStatus, at: string, note?: string) => {
    if (!open(current)) return;
    current.status = status;
    current.endedAt = at;
    current.pausedAt = undefined;
    if (note) current.note = note;
  };

  for (const event of events) {
    const payload = event.payload && typeof event.payload === 'object' ? event.payload : undefined;
    if (payload?.parent_tool_use_id) continue;

    if (event.kind === 'user') {
      const command = slashCommand(event.text);
      if (command?.name.toLowerCase() === 'goal') {
        const arg = command.rest;
        if (CLEAR_ARGS.test(arg)) {
          clearing = true;
          close('cleared', event.createdAt);
        } else if (arg.toLowerCase() === 'resume') {
          if (current?.status === 'paused') { current.status = 'active'; current.pausedAt = undefined; }
        } else if (arg && !OTHER_ARGS.test(arg)) {
          close('cleared', event.createdAt);
          clearing = false;
          current = { seq: event.seq, objective: arg, status: 'active', startedAt: event.createdAt, checks: 0 };
          goals.push(current);
        }
      } else if (current?.status === 'paused' && (event.text || '').trim()) {
        // Claude Code resumes a paused goal on the next message.
        current.status = 'active';
        current.pausedAt = undefined;
      }
      continue;
    }

    if (event.kind === 'assistant' && payload?.local_command?.command === 'goal') {
      const text = (event.text || '').trim();
      const set = /^goal set:?\s*/i.exec(text);
      if (set) {
        if (current && open(current)) {
          const objective = text.slice(set[0].length).trim();
          if (objective) current.objective = objective;
        }
      } else if (/^(goal cleared|no (active )?goal)/i.test(text)) {
        close('cleared', event.createdAt);
      } else if (open(current) && current.checks === 0 && String(payload.local_command.args || '').trim() === current.objective && text) {
        // Claude Code refused the condition (empty, too long, plan mode…).
        close('failed', event.createdAt, text);
      }
      continue;
    }

    if (event.kind !== 'status' || !payload) continue;
    const subtype = str(payload.subtype) ?? str(event.text);

    if (subtype === 'active_goal') {
      const value = goalValue(payload);
      if (value === null) {
        // Cleared: by /goal clear, else because the check found the condition met.
        close(clearing ? 'cleared' : 'met', event.createdAt);
        clearing = false;
        continue;
      }
      if (typeof value !== 'object') continue;
      const objective = str(value.condition) ?? str(value.objective) ?? str(value.goal) ?? str(value.text);
      if (!open(current)) {
        current = { seq: event.seq, objective: objective ?? '', status: 'active', startedAt: str(value.set_at) ?? str(value.setAt) ?? event.createdAt, checks: 0 };
        goals.push(current);
      } else if (objective) current.objective = objective;
      const checks = num(value.iterations) ?? num(value.iteration) ?? num(value.checks);
      current.checks = checks ?? current.checks + 1;
      const reason = str(value.last_reason) ?? str(value.lastReason) ?? str(value.reason);
      if (reason) current.lastReason = reason;
      const paused = value.paused === true || value.status === 'paused';
      if (paused && current.status === 'active') { current.status = 'paused'; current.pausedAt = event.createdAt; }
      if (value.met === true || value.status === 'met' || value.status === 'complete') close('met', event.createdAt);
      continue;
    }

    if (subtype === 'informational') {
      const text = str(payload.content) ?? str(payload.message) ?? '';
      if (/^goal paused/i.test(text)) {
        if (current?.status === 'active') {
          current.status = 'paused';
          current.pausedAt = event.createdAt;
          current.note = noticeDetail(text, /^goal paused/i);
        }
      } else if (/^goal (cleared|stopped|ended)/i.test(text)) {
        close('cleared', event.createdAt, noticeDetail(text, /^goal (cleared|stopped|ended)/i));
      } else if (/^goal (met|achieved|complete)/i.test(text)) {
        close('met', event.createdAt);
      }
    }
  }
  return goals;
}

/**
 * The goal as the user should see it. Claude Code's stop check sends Claude
 * back to work after every turn while a goal is active, so an active goal in a
 * session that is not running is waiting for a message: it is paused.
 */
export function effectiveGoal(goal: Goal, running: boolean, note: string): Goal {
  return goal.status === 'active' && !running ? { ...goal, status: 'paused', note: goal.note ?? note } : goal;
}

/** The goal still running or paused, if any. */
export function openGoal(goals: readonly Goal[]): Goal | undefined {
  const last = goals.at(-1);
  return open(last) ? last : undefined;
}

/** Time from setting the goal to its end, or to `now` while it is open. */
export function goalElapsed(goal: Goal, now: number): number {
  const start = Date.parse(goal.startedAt);
  const end = goal.endedAt ? Date.parse(goal.endedAt) : now;
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : 0;
}

/** A running clock: 0:42, 12:03, 1:02:09. */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export type GoalNoticeView = { tone: 'info' | 'warn' | 'done'; text: string };

/** A goal check or notice in the transcript: "Goal check 2: not met — …", "Goal paused — …". */
export function goalNotice(payload: any): GoalNoticeView | undefined {
  if (!payload || typeof payload !== 'object' || payload.parent_tool_use_id) return;
  if (payload.subtype === 'active_goal') {
    const value = goalValue(payload);
    if (value === null) return undefined; // the card and the bar show the end
    if (!value || typeof value !== 'object') return;
    const n = num(value.iterations) ?? num(value.iteration) ?? num(value.checks);
    const reason = str(value.last_reason) ?? str(value.lastReason) ?? str(value.reason) ?? '';
    const head = n ? t(`Goal check ${n}: not met yet`, `目标第 ${n} 次检查：尚未达成`) : t('Goal check: not met yet', '目标检查：尚未达成');
    return { tone: 'info', text: reason ? `${head} — ${reason}` : head };
  }
  if (payload.subtype === 'informational' && typeof payload.content === 'string') {
    const text = payload.content.trim();
    if (/^goal paused/i.test(text)) return { tone: 'warn', text };
    if (/^goal (cleared|stopped|ended)/i.test(text)) return { tone: 'warn', text };
    if (/^goal (met|achieved|complete)/i.test(text)) return { tone: 'done', text };
  }
  return undefined;
}
