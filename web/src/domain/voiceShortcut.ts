// Voice input shortcuts: a key (KeyboardEvent.code, so Right Alt differs from
// Left Alt) with optional modifiers, and how it triggers recording.
//   auto — hold to talk; a quick tap toggles recording on and off instead.
//   hold — recording lasts exactly as long as the key is held.

export type VoiceShortcutMode = 'auto' | 'hold';
export interface VoiceShortcut {
  code: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  mode: VoiceShortcutMode;
}

export const DEFAULT_VOICE_SHORTCUTS: VoiceShortcut[] = [
  { code: 'AltRight', ctrl: false, alt: false, shift: false, meta: false, mode: 'auto' },
];
/** Shorter than this, a key press in auto mode is a tap and toggles. */
export const TAP_MS = 300;

const MODIFIER_OF: Record<string, keyof Pick<VoiceShortcut, 'ctrl' | 'alt' | 'shift' | 'meta'>> = {
  ControlLeft: 'ctrl', ControlRight: 'ctrl', AltLeft: 'alt', AltRight: 'alt',
  ShiftLeft: 'shift', ShiftRight: 'shift', MetaLeft: 'meta', MetaRight: 'meta',
};
export const isModifierCode = (code: string) => code in MODIFIER_OF;

export function decodeVoiceShortcuts(value: unknown): VoiceShortcut[] | undefined {
  if (!Array.isArray(value)) return;
  const out: VoiceShortcut[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || typeof item.code !== 'string' || !item.code) return;
    out.push({
      code: item.code, ctrl: item.ctrl === true, alt: item.alt === true, shift: item.shift === true, meta: item.meta === true,
      mode: item.mode === 'hold' ? 'hold' : 'auto',
    });
  }
  return out.slice(0, 8);
}

export const sameKeys = (a: VoiceShortcut, b: VoiceShortcut) =>
  a.code === b.code && a.ctrl === b.ctrl && a.alt === b.alt && a.shift === b.shift && a.meta === b.meta;

interface KeyLike { code: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }

/** The shortcut a key press starts, if any. A modifier key's own flag is ignored. */
export function matchVoiceShortcut(shortcuts: readonly VoiceShortcut[], e: KeyLike): VoiceShortcut | undefined {
  const own = MODIFIER_OF[e.code];
  return shortcuts.find(s => {
    if (s.code !== e.code) return false;
    // AltGr layouts report Right Alt as Ctrl+Alt; a plain Right Alt shortcut still counts.
    const ctrl = s.code === 'AltRight' && !s.ctrl ? false : e.ctrlKey;
    return (own === 'ctrl' || ctrl === s.ctrl) && (own === 'alt' || e.altKey === s.alt)
      && (own === 'shift' || e.shiftKey === s.shift) && (own === 'meta' || e.metaKey === s.meta);
  });
}

const KEY_NAMES: Record<string, [string, string]> = {
  AltRight: ['Right Alt', '右 Alt'], AltLeft: ['Left Alt', '左 Alt'],
  ControlRight: ['Right Ctrl', '右 Ctrl'], ControlLeft: ['Left Ctrl', '左 Ctrl'],
  ShiftRight: ['Right Shift', '右 Shift'], ShiftLeft: ['Left Shift', '左 Shift'],
  MetaRight: ['Right Win/⌘', '右 Win/⌘'], MetaLeft: ['Left Win/⌘', '左 Win/⌘'],
  Space: ['Space', '空格'], Backquote: ['`', '`'], Minus: ['-', '-'], Equal: ['=', '='],
  BracketLeft: ['[', '['], BracketRight: [']', ']'], Backslash: ['\\', '\\'], Semicolon: [';', ';'],
  Quote: ["'", "'"], Comma: [',', ','], Period: ['.', '.'], Slash: ['/', '/'],
  ContextMenu: ['Menu', '菜单键'], CapsLock: ['Caps Lock', 'Caps Lock'], ScrollLock: ['Scroll Lock', 'Scroll Lock'], Pause: ['Pause', 'Pause'],
};

export function voiceShortcutLabel(s: VoiceShortcut, zh: boolean) {
  const name = KEY_NAMES[s.code]?.[zh ? 1 : 0]
    ?? s.code.replace(/^Key(?=[A-Z]$)/, '').replace(/^Digit(?=\d$)/, '').replace(/^Numpad/, 'Num ');
  const mods = [s.ctrl && 'Ctrl', s.alt && 'Alt', s.shift && 'Shift', s.meta && 'Win/⌘'].filter(Boolean);
  return [...mods, name].join('+');
}

const STANDALONE = new Set(['ContextMenu', 'Pause', 'ScrollLock', 'Insert']);
/** A key that types (letters, Enter, Space…) needs Ctrl, Alt or Win/⌘, or typing would start recordings. */
export function typesText(s: VoiceShortcut) {
  if (s.ctrl || s.alt || s.meta) return false;
  return !isModifierCode(s.code) && !/^F([1-9]|1\d|2[0-4])$/.test(s.code) && !STANDALONE.has(s.code);
}
