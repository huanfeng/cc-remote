// The settings sections by name. Names are saved (a phone reopens the page it was on) and
// linked to, so earlier ones keep leading to where their content went.
export const SETTINGS_SECTIONS = [
  'appearance', 'input', 'notifications', 'about',
  'host', 'suppliers', 'engines', 'voice', 'network', 'advanced',
] as const;
export type SettingsSection = typeof SETTINGS_SECTIONS[number];

const MOVED: Record<string, SettingsSection> = {
  computer: 'host', claude: 'engines', codex: 'engines', agy: 'engines', defaults: 'engines', oauth: 'suppliers', browser: 'appearance', hostConfig: 'network',
};

/** The section a name stands for now; undefined for none or an unknown one. */
export function settingsDestination(name: string | undefined): SettingsSection | undefined {
  if (name === undefined) return undefined;
  return SETTINGS_SECTIONS.find(s => s === name) ?? (Object.hasOwn(MOVED, name) ? MOVED[name] : undefined);
}
