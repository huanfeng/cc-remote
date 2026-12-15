// Pure slash-command presentation rules (no React, relative imports only, so
// node tests load this file): where a menu entry comes from, and how special
// commands look in the menu and in the transcript.
import { t } from '../lib/i18n.ts';

/** A user turn that starts with a slash command: "/plan 前端重做" → { name: 'plan', rest: '前端重做' }. */
export function slashCommand(text: string | undefined): { name: string; rest: string } | undefined {
  const match = /^\/([A-Za-z][\w:-]*)(?:\s+([\s\S]*))?$/.exec((text || '').trim());
  return match ? { name: match[1], rest: (match[2] || '').trim() } : undefined;
}

export type CommandSource = 'web' | 'claude' | 'skill' | 'plugin';

/** Menu order of the sources: what CC Remote handles first, then Claude Code's own. */
export const SOURCE_ORDER: readonly CommandSource[] = ['web', 'claude', 'skill', 'plugin'];

export function sourceLabel(source: CommandSource): string {
  switch (source) {
    case 'web': return t('CC Remote', 'CC Remote');
    case 'claude': return t('Claude Code', 'Claude Code');
    case 'skill': return t('Skills', '技能');
    case 'plugin': return t('Plugins', '插件');
  }
}

/** A host without the source field: names with a namespace are plugin commands. */
export function commandSource(c: { name: string; source?: string }): CommandSource {
  if (c.source === 'web' || c.source === 'claude' || c.source === 'skill' || c.source === 'plugin') return c.source;
  return c.name.includes(':') ? 'plugin' : 'claude';
}

/**
 * Groups the menu by source while it lists everything; once the user types,
 * the match ranking wins and the list stays flat.
 */
export function groupCommands<T extends { name: string; source?: string }>(commands: readonly T[], query: string): { command: T; source: CommandSource; section?: CommandSource }[] {
  const tagged = commands.map(command => ({ command, source: commandSource(command) }));
  if (query) return tagged;
  const sorted = SOURCE_ORDER.flatMap(source => tagged.filter(entry => entry.source === source));
  const groups = new Set(sorted.map(entry => entry.source)).size;
  return sorted.map((entry, i) => ({ ...entry, section: groups > 1 && (i === 0 || sorted[i - 1].source !== entry.source) ? entry.source : undefined }));
}

/** The look of a command: a tone (colour family) and an icon key the React layer maps to an icon. */
export type CommandTone = 'goal' | 'context' | 'reset' | 'model' | 'review' | 'default';
export type CommandIcon = 'goal' | 'compact' | 'clear' | 'model' | 'effort' | 'review' | 'plan' | 'skill' | 'plugin' | 'slash';

export interface CommandStyle {
  tone: CommandTone;
  icon: CommandIcon;
  /** A short name for the kind of command, shown on transcript cards. */
  label?: string;
}

const SPECIAL: Record<string, () => CommandStyle> = {
  goal: () => ({ tone: 'goal', icon: 'goal', label: t('Goal', '目标') }),
  compact: () => ({ tone: 'context', icon: 'compact', label: t('Compact', '压缩') }),
  clear: () => ({ tone: 'reset', icon: 'clear', label: t('New context', '新上下文') }),
  new: () => ({ tone: 'reset', icon: 'clear', label: t('New context', '新上下文') }),
  reset: () => ({ tone: 'reset', icon: 'clear', label: t('New context', '新上下文') }),
  model: () => ({ tone: 'model', icon: 'model', label: t('Model', '模型') }),
  effort: () => ({ tone: 'model', icon: 'effort', label: t('Effort', '强度') }),
  review: () => ({ tone: 'review', icon: 'review', label: t('Review', '审查') }),
  'security-review': () => ({ tone: 'review', icon: 'review', label: t('Review', '审查') }),
  plan: () => ({ tone: 'review', icon: 'plan', label: t('Plan', '计划') }),
};

export function commandStyle(name: string, source?: CommandSource): CommandStyle {
  const bare = name.replace(/^\/+/, '');
  const special = SPECIAL[bare.toLowerCase()];
  if (special) return special();
  if (source === 'skill') return { tone: 'default', icon: 'skill' };
  if (source === 'plugin' || bare.includes(':')) return { tone: 'default', icon: 'plugin' };
  return { tone: 'default', icon: 'slash' };
}
