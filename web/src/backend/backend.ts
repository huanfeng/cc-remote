// The one seam between the UI and a host. The UI never fetches or polls by
// itself: it calls these methods and subscribes to the watch* streams. The
// mock backend pushes changes directly; the HTTP backend (http/httpBackend.ts)
// polls the host behind the same interface (list 3 s, open session 1.5 s,
// usage 60 s), so polling cadence, ETags and 409 resets stay out of the components.
import { createContext, useContext, useEffect, useState } from 'react';
import { BackendError } from './errors';
import type { SupplierConfigs, SupplierConfigWrite, SupplierProbe, SupplierProbeResult } from './supplierConfig';
import type {
  Attachment, UploadLimit, ImageStorage, HostProxy, HostSettings, HostSettingsWrite, HostRestartResult, ProxyTestResult, UsageQuery, CodexAccount, CodexAccountLogin, CodexAccountLoginStatus, CommandReply, FileContent, FileScope, ResolvedFile, HistoryEditAnchor, HistoryEditPreview, HistoryEditRequest, HostIdentity, HostInfo, HostStatus, ModelContext, ModelList, NativeSession,
  NewSessionRequest, PendingRequest, Preferences, ProfileCatalog, ProfileUsageReply, Provider, RequestAnswer, SendRequest, Session,
  HostDirectoryListing, HostFileListing, ProjectFileListing, ProjectTextFile, ProjectGitChanges, ProjectGitDiff, ProjectGitStage, ProjectShell, ProjectShellHandlers, ProjectShellStart, ProjectShellStream,
  SessionEvent, SessionForkReply, SessionForkRequest, SessionPatch, SessionStats, SlashCommand, TaskInfo, TerminalHandlers, TerminalStream,
  UsageHistory, UsageReply, UsageMonitor, MonitorHistory,
  MessageSearchQuery, MessageSearchPage, MessageSearchHit, MessageSearchContext,
  ServerUpdateSnapshot, UpdateComponentId,
  VoiceSettingsWrite, VoiceStatus, VoiceStream, VoiceStreamHandlers, VoiceTier, VoiceTranscript,
} from './types';

export type Unsubscribe = () => void;

export interface CodexAccountsAPI {
  list(signal?: AbortSignal): Promise<CodexAccount[]>;
  begin(name: string): Promise<CodexAccountLogin>;
  watch(id: string, onChange: (status: CodexAccountLoginStatus) => void, onError: (error: unknown) => void): Unsubscribe;
  cancel(id: string): Promise<void>;
  rename(id: string, name: string): Promise<void>;
  remove(id: string): Promise<void>;
}

export type StatuslineStyle = 'compact' | 'color' | 'multiline';
export interface StatuslineOptions { order?: string[]; segments: string[]; colors: Record<string, string>; shortLabels?: boolean; bars: boolean; warning: number; critical: number; separator: string }
export interface StatuslineSettings {
 options?: StatuslineOptions;
 capabilities?: { customize?: boolean; shortLabels?: boolean };
  installed: boolean;
  style: StatuslineStyle | '';
  revision: string;
  hasExisting?: boolean;
}

export { BackendError };
export type { Delivery } from './errors';

/** Upload progress and cancellation. */
export interface UploadOptions {
  /** Called with 0…1 as the file is sent (not called by backends that cannot tell). */
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
}

/** Claude Code's own ~/.claude/settings.json, the "native" layer under CC Remote's defaults. */
export interface ClaudeSettings {
  document?: Record<string, unknown>;
  editDocument?: boolean;
  model: string;
  effortLevel: string;
  permissionMode: string;
  /** Opaque token from the host; send back unchanged. */
  revision: string;
  path: string;
}

/** What a watched transcript delivers: new or replaced events, and the live session record. */
export interface TranscriptUpdate {
  session: Session;
  /** Events appended since the last update. The first update of every watch carries the tail and has reset: true. */
  events: SessionEvent[];
  /** True when the transcript was renumbered and the receiver must drop what it holds. */
  reset?: boolean;
  hasMore: boolean;
  requests: PendingRequest[];
}

export interface Backend {
  readonly kind: 'mock' | 'http';

  info(): Promise<HostInfo>;
  componentUpdates?: {
    watch(onChange: (snapshot: ServerUpdateSnapshot | null) => void, onError: (e: unknown) => void): Unsubscribe;
    check(id: UpdateComponentId): Promise<ServerUpdateSnapshot>;
    install(id: UpdateComponentId, version?: string): Promise<ServerUpdateSnapshot>;
  };

  // Sessions
  /**
   * The host's managed sessions, re-delivered whenever the list changes (an
   * unchanged poll is not delivered). onError reports a failed poll; the watch keeps going.
   */
  watchSessions(onChange: (sessions: Session[]) => void, onError?: (e: BackendError) => void): Unsubscribe;
  /** Queue the acknowledgment of a specific completion on a host that reports completionReadAt. */
  markCompletionRead?(id: string, completedAt: string): void;
  createSession(body: NewSessionRequest): Promise<Session>;
  forkSession(id: string, body: SessionForkRequest, native?: Provider): Promise<SessionForkReply>;
  previewHistoryEdit?(id: string, anchor: HistoryEditAnchor): Promise<HistoryEditPreview>;
  resendHistoryEdit?(id: string, body: HistoryEditRequest): Promise<void>;
  patchSession(id: string, patch: SessionPatch): Promise<Session>;
  deleteSession(id: string, opts?: { stop?: boolean }): Promise<void>;
  stop(id: string): Promise<void>;
  exit(id: string): Promise<void>;
  switchProfile(id: string, profileId: string, force?: boolean): Promise<Session>;
  switchMode(id: string, mode: 'managed' | 'terminal'): Promise<Session>;
  /** Starts a new session on another engine whose first message carries the latest context of this one. */
  convertSession(id: string, body: { provider: Provider; rounds?: number }): Promise<Session>;

  // Transcript
  watchTranscript(id: string, onUpdate: (u: TranscriptUpdate) => void, opts?: { native?: Provider; isViewing?: () => boolean; onError?: (error: unknown) => void }): Unsubscribe;
  loadOlder(id: string, beforeSeq: number, opts?: { native?: Provider }): Promise<{ events: SessionEvent[]; hasMore: boolean }>;
  fullEvent(id: string, seq: number, opts?: { native?: Provider }): Promise<SessionEvent>;
  searchMessages(query: MessageSearchQuery, signal?: AbortSignal): Promise<MessageSearchPage>;
  messageContext(hit: MessageSearchHit, signal?: AbortSignal): Promise<MessageSearchContext>;

  // Composer
  send(id: string, body: SendRequest): Promise<{ status: 'running' | 'queued'; duplicate?: boolean }>;
  steer(id: string, text: string, sendId: string): Promise<{ status: string }>;
  /** Read-only check of a steer whose reply was lost (GET /steer/{sendId}); never re-sends. */
  steerStatus(id: string, sendId: string): Promise<{ status: string; delivery?: 'rejected' | 'pending' | 'unknown' }>;
  commands(id: string): Promise<SlashCommand[]>;
  runCommand(id: string, command: string): Promise<CommandReply>;
  mentions(id: string, q: string): Promise<string[]>;
  upload(id: string, file: File, opts?: UploadOptions): Promise<Attachment>;
  /**
   * A URL an <img> or link can use for a host resource that needs the access token
   * (an attachment's `/api/sessions/{id}/uploads/{uid}` url). Host paths are fetched
   * with the token and come back as object URLs, cached by the backend (do not
   * revoke them); data:, blob: and absolute URLs come back unchanged. Prefer useAssetUrl().
   */
  assetUrl(url: string): Promise<string>;
  editQueued(id: string, messageId: string, text: string): Promise<void>;
  removeQueued(id: string, messageId: string): Promise<void>;
  sendQueuedNow(id: string, messageId: string): Promise<void>;
  /** Stops the running task, then sends the queued message (only when it is flagged canInterrupt). */
  interruptQueued(id: string, messageId: string): Promise<void>;

  // Requests (approvals, questions, plans)
  answer(requestId: string, answer: RequestAnswer): Promise<void>;

  // Details
  tasks(id: string): Promise<TaskInfo[]>;
  stats(id: string): Promise<SessionStats>;
  projectFiles(id: string, path: string, signal?: AbortSignal): Promise<ProjectFileListing>;
  hostFiles(id: string, path: string, signal?: AbortSignal): Promise<HostFileListing>;
  hostDirectories(path: string, signal?: AbortSignal): Promise<HostDirectoryListing>;
  /** Creates a folder (and missing parents) on the host; needs the 'host-mkdir' feature. */
  createHostDirectory(path: string): Promise<{ path: string; created: boolean }>;
  searchProjectFiles(id: string, query: string, signal?: AbortSignal): Promise<ProjectFileListing>;
  projectGitChanges(id: string, signal?: AbortSignal): Promise<ProjectGitChanges>;
  projectGitDiff(id: string, path: string, stage: ProjectGitStage, signal?: AbortSignal): Promise<ProjectGitDiff>;
  readProjectText(id: string, path: string, signal?: AbortSignal, scope?: FileScope): Promise<ProjectTextFile>;
  saveProjectText(id: string, path: string, revision: string, text: string, scope?: FileScope): Promise<void>;
  readFile(id: string, path: string, base?: string[], scope?: FileScope): Promise<FileContent>;
  /** A host-served address (`/p/<id>/…`) that shows a host-local `url` to a page elsewhere. */
  createProxyLink?(url: string, trusted?: boolean): Promise<{ path: string; expiresAt: string }>;
  /** Where the file a path names may actually be (other worktrees, a partial or foreign path). */
  resolveFile?(id: string, path: string, base?: string[]): Promise<ResolvedFile[]>;
  /** A one-time download URL for a file of any size (POST /file/link); scope 'host' needs the 'host-file-download' feature. `request` is the path that asks for another one. */
  fileLink(id: string, path: string, base?: string[], scope?: FileScope): Promise<{ url: string; name: string; size: number; request?: string }>;

  // Native history
  nativeSessions(provider: Provider): Promise<NativeSession[]>;
  importNative(id: string, provider: Provider, profileId?: string): Promise<Session>;

  // Terminal
  openTerminal(id: string, handlers: TerminalHandlers): TerminalStream;
  projectShells(signal?: AbortSignal): Promise<ProjectShell[]>;
  watchProjectShells(onChange: (shells: ProjectShell[]) => void, onError?: (error: unknown) => void): Unsubscribe;
  startProjectShell(body: ProjectShellStart, signal?: AbortSignal): Promise<ProjectShell>;
  renameProjectShell(shellId: string, name: string, signal?: AbortSignal): Promise<ProjectShell>;
  reorientProjectShell(shellId: string, splitDirection: NonNullable<ProjectShell['splitDirection']>): Promise<ProjectShell>;
  dismissProjectShell(shellId: string): Promise<void>;
  stopProjectShell(shellId: string, runId: string): Promise<void>;
  openProjectShell(shellId: string, runId: string, after: number, handlers: ProjectShellHandlers): ProjectShellStream;

  // Configuration
  models(opts: ModelContext & { provider: Provider; refresh?: boolean }): Promise<ModelList>;
  profiles(): Promise<ProfileCatalog>;
  /** Undefined if the host cannot store a preference for this warning. */
  supplierSwitchWarning(): Promise<boolean | undefined>;
  setSupplierSwitchWarning(enabled: boolean): Promise<void>;
  profileUsage?(provider: Provider): Promise<ProfileUsageReply | null>;
  setDefaultProfile(app: Provider, profileId: string): Promise<void>;
  preferences(provider: Provider): Promise<Preferences>;
  /** confirmDangerous is required when the permission mode is dangerous (dangerousPermission()). */
  savePreferences(provider: Provider, prefs: Preferences & { confirmDangerous?: boolean }): Promise<Preferences>;
  claudeSettings(): Promise<ClaudeSettings>;
  statusline?(): Promise<StatuslineSettings | null>;
  saveStatusline?(v: { style: StatuslineStyle; revision: string; options?: StatuslineOptions }): Promise<StatuslineSettings>;
  removeStatusline?(v: { revision: string }): Promise<StatuslineSettings>;
  saveClaudeSettings(v: Omit<ClaudeSettings, 'path'> & { confirmDangerous?: boolean }): Promise<ClaudeSettings>;
  /** Undefined on a host that predates it. */
  hostSettings(): Promise<HostSettings | undefined>;
  saveHostSettings(v: HostSettingsWrite): Promise<HostSettings>;
  /** "now" is refused (409) when a session outside `busy`, the list the user confirmed, would be interrupted. */
  restartHost?(when: 'idle' | 'now', busy: string[]): Promise<HostRestartResult>;
  testHostProxy(v: HostProxy): Promise<ProxyTestResult[]>;
  /** Shows or hides an engine on this host for every device; answers with the hidden ones. */
  setEngineHidden(engine: Provider, hidden: boolean): Promise<Provider[]>;
  uploadLimit(): Promise<UploadLimit | undefined>;
  setUploadLimit(limitMiB: number): Promise<UploadLimit>;
  /** undefined when the host is too old to manage stored images. */
  imageStorage(): Promise<ImageStorage | undefined>;
  setImageStorageLimit(limitMiB: number): Promise<ImageStorage>;
  /** Deletes images saved at least this many days ago; 0 deletes all. */
  cleanImages(olderThanDays: number): Promise<ImageStorage>;
  // Voice input (host feature voice-input): the host recognizes speech with a local model.
  voiceStatus(): Promise<VoiceStatus>;
  saveVoiceSettings(v: VoiceSettingsWrite): Promise<VoiceStatus>;
  /** Starts a download in the background; voiceStatus().install reports it. */
  installVoice(tier: VoiceTier): Promise<void>;
  cancelVoiceInstall(): Promise<void>;
  removeVoiceModel(tier: VoiceTier): Promise<VoiceStatus>;
  /** Loads the model while the person speaks; failures are ignored. */
  warmVoice(): Promise<void>;
  releaseVoice(): Promise<void>;
  /** A 16 kHz mono 16-bit WAV; a 409 with code "not-installed" when the model is missing. */
  transcribeVoice(wav: Blob, signal?: AbortSignal): Promise<VoiceTranscript>;
  openVoiceStream(handlers: VoiceStreamHandlers): VoiceStream;
  /** Rewrites text with the AI set up in the voice settings; a 409 "not-configured" without one. */
  polishVoice(text: string, signal?: AbortSignal): Promise<{ text: string; ms: number }>;
  identity(): Promise<HostIdentity>;
  saveIdentity(v: { name: string; color: string; icon: string }): Promise<HostIdentity>;
  oauthProfiles(): Promise<{ id: string; name: string; notes?: string; baseUrl?: string }[]>;
  probeSupplier?(v: SupplierProbe): Promise<SupplierProbeResult>;
  importCCSwitch?(id: string, app: Provider, revision: string): Promise<SupplierConfigs>;
  setCCSwitchVisibility?(hidden: boolean, revision: string): Promise<SupplierConfigs>;
  supplierConfigs?(): Promise<SupplierConfigs | null>;
  saveSupplierConfig?(id: string | undefined, v: SupplierConfigWrite): Promise<SupplierConfigs>;
  removeSupplierConfig?(id: string, revision: string): Promise<SupplierConfigs>;
  addOAuthProfile(name: string, token: string, notes?: string, baseUrl?: string): Promise<void>;
  /** Edits the entry without changing its id; an omitted token keeps the stored credential, an empty baseUrl restores the official address. */
  editOAuthProfile(id: string, patch: { name: string; token?: string; notes?: string; baseUrl?: string }): Promise<void>;
  removeOAuthProfile(id: string): Promise<void>;
  codexAccounts?: CodexAccountsAPI;

  // Usage and status
  watchUsage(opts: { provider: Provider; sessionId?: string }, onChange: (u: UsageReply) => void): Unsubscribe;
  usageHistory(hours: number): Promise<UsageHistory>;
  watchUsageMonitor?(onChange: (v: UsageMonitor) => void, onError: (e: unknown) => void): Unsubscribe;
  refreshUsageMonitor?(): Promise<UsageMonitor>;
  /** Reads the settings and cached accounts once, without querying a provider. */
  usageMonitor?(): Promise<UsageMonitor>;
  saveUsageMonitor?(patch: Partial<UsageQuery>): Promise<UsageMonitor>;
  monitorHistory?(account: string, hours: number): Promise<MonitorHistory>;
  status(): Promise<HostStatus>;
  /** The cheap part of status() (no totals, daily chart, session rows or log tail) for a fast first paint. */
  statusSummary?(): Promise<HostStatus>;

  /** Stops every poll and stream (the shell switches host or signs out). */
  dispose?(): void;
}

export const BackendContext = createContext<Backend | null>(null);

export function useBackend(): Backend {
  const b = useContext(BackendContext);
  if (!b) throw new Error('useBackend outside BackendContext');
  return b;
}

const direct = (url: string) => !url.startsWith('/');

/**
 * Resolves an attachment (or other host) URL for <img src> / <a href>:
 * undefined while a token-protected host resource loads or if it failed.
 */
export function useAssetUrl(url: string | undefined): string | undefined {
  const backend = useBackend();
  const [resolved, setResolved] = useState<{ url: string; src?: string }>();
  const immediate = !url || backend.kind === 'mock' || direct(url);
  useEffect(() => {
    if (immediate || !url) return;
    let live = true;
    backend.assetUrl(url).then(src => { if (live) setResolved({ url, src }); }, () => { if (live) setResolved({ url }); });
    return () => { live = false; };
  }, [backend, url, immediate]);
  if (!url) return undefined;
  if (immediate) return url;
  return resolved?.url === url ? resolved.src : undefined;
}
