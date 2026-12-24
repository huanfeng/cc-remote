import type { EngineCapabilities, EngineCapability, HostInfo, NewSessionRequest, SessionMode } from '../backend/types.ts';

export type Provider = 'claude' | 'codex' | 'agy';
// Missing capability fields identify legacy Claude-only hosts. Availability false still
// means a modern host understands Codex routing (history/defaults remain useful).
export const hostProviders = (info?: { providers?: Provider[]; codexAvailable?: boolean }): Provider[] => {
  const list: Provider[] = ['claude'];
  if (info?.providers?.includes('codex') || typeof info?.codexAvailable === 'boolean') list.push('codex');
  if (info?.providers?.includes('agy')) list.push('agy');
  return list;
};

/** Whether the host has the engine's CLI installed. Hosts that do not report it are assumed to. */
export const providerAvailable = (info: Pick<HostInfo, 'claudeAvailable' | 'codexAvailable' | 'agyAvailable'> | undefined, provider: Provider): boolean =>
  (provider === 'codex' ? info?.codexAvailable : provider === 'agy' ? info?.agyAvailable : info?.claudeAvailable) !== false;

type EngineVisibility = Pick<HostInfo, 'providers' | 'claudeAvailable' | 'codexAvailable' | 'agyAvailable' | 'hiddenEngines'>;

/**
 * The engines to offer: installed on the host and not turned off in its
 * settings. Never empty: with all turned off the installed ones are offered,
 * with none installed all of them (choosing one then says it is unavailable).
 */
export function shownProviders(info?: EngineVisibility): Provider[] {
  const all = hostProviders(info);
  const installed = all.filter(p => providerAvailable(info, p));
  const shown = installed.filter(p => !info?.hiddenEngines?.includes(p));
  return shown.length ? shown : installed.length ? installed : all;
}

export function codexTerminalSupport(info?: Pick<HostInfo, 'features' | 'version'>): 'native' | 'suppliers' | undefined {
  if (info?.features?.includes('codex-terminal')) return 'suppliers';
  // Releases before the feature flag: 0.41 started terminals, 0.43 added supplier selection.
  const release = /^v?0\.(\d+)\.\d+$/.exec(info?.version ?? '');
  const minor = Number(release?.[1]);
  if (minor === 41 || minor === 42) return 'native';
  if (minor >= 43 && minor <= 45) return 'suppliers';
}

export const providerOf = (value?: { provider?: Provider }): Provider => value?.provider === 'codex' || value?.provider === 'agy' ? value.provider : 'claude';
export const providerName = (provider: Provider) => provider === 'codex' ? 'Codex' : provider === 'agy' ? 'Antigravity' : 'Claude';
export const providerQuery = (path: string, provider: Provider) => provider !== 'claude' ? `${path}${path.includes('?') ? '&' : '?'}provider=${provider}` : path;

/** What hosts older than the engine registry (no `engines` in /api/info) are known to support. */
const LEGACY_CAPABILITIES: Record<Provider, EngineCapabilities> = {
  claude: { steer: false, liveConfigure: false, sendNow: true, resumeCreate: true, modeSwitch: true, terminal: true, fork: true, revert: true, nativeHistory: true, suppliers: true, accounts: false },
  agy: { steer: false, liveConfigure: true, sendNow: false, resumeCreate: false, modeSwitch: false, terminal: false, fork: false, revert: false, nativeHistory: true, suppliers: false, accounts: false },
  codex: { steer: true, liveConfigure: true, sendNow: false, resumeCreate: false, modeSwitch: false, terminal: true, fork: true, revert: true, nativeHistory: true, suppliers: true, accounts: true },
};

/** Whether `provider` supports `capability` on this host; the host's own declaration wins over the built-in table. */
export function engineSupports(info: Pick<HostInfo, 'engines'> | undefined, provider: string | undefined, capability: EngineCapability): boolean {
  const declared = info?.engines?.find(e => e.id === provider);
  if (declared) return !!declared.capabilities?.[capability];
  if (info?.engines) return false; // a registry-aware host that does not list the engine lacks it
  return !!LEGACY_CAPABILITIES[providerOf({ provider: provider as Provider })]?.[capability];
}
export const nativeListPath = (provider: Provider) => providerQuery('/api/native/sessions', provider);
export const providerEfforts = (provider: Provider) => provider === 'codex' ? ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] : provider === 'agy' ? ['low', 'medium', 'high', 'xhigh'] : ['low', 'medium', 'high', 'xhigh', 'max'];
export const agyModes = ['default', 'accept-edits', 'auto', 'plan'];
export const codexPermissions = ['read-only', 'workspace-write', 'danger-full-access'];
export const dangerousPermission = (mode: string, provider: Provider = 'claude') => provider === 'codex' ? mode === 'danger-full-access' : provider === 'agy' ? mode === 'auto' : ['bypassPermissions', 'dontAsk', 'auto'].includes(mode);
/** URL and key segment of a native (CLI-stored) conversation; Claude Code's is the bare `native`. */
export const nativeRoute = (provider: Provider) => provider === 'claude' ? 'native' : `native-${provider}`;
export const sessionKey = (id: string, native: boolean, provider: Provider = 'claude') => `${native ? nativeRoute(provider) : 'session'}:${id}`;

export function newSessionBody(provider: Provider, title: string, cwd: string, overrides: { permissionMode: string; model: string; effort: string }, mode: SessionMode, trustFolder: boolean, profileId = ''): NewSessionRequest {
  const session = { title: title.trim(), cwd: cwd.trim(), ...(profileId ? { profileId } : {}) };
  if (provider === 'codex' && mode === 'terminal') return { ...session, provider, mode };
  return {
    ...session, ...overrides, model: overrides.model.trim(),
    confirmDangerous: dangerousPermission(overrides.permissionMode, provider),
    ...(provider !== 'claude' ? { provider, mode } : mode === 'terminal' ? { mode, trustFolder } : {}),
  };
}
