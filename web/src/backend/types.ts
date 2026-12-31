// Domain types shared by the UI and every Backend implementation. They mirror
// the host's JSON (internal/store/store.go, internal/server/*.go); see
// docs/redesign-inventory.md for the protocol they come from.

export type Provider = 'claude' | 'codex' | 'agy';

export interface MonitorWindow {
  name: string;
  percent: number;
  windowMinutes?: number;
  resetsAt?: string;
}
export interface MonitorAccount {
  id: string;
  provider: Provider;
  name: string;
  profile?: string;
  active: boolean;
  identityKnown: boolean;
  available: boolean;
  reason?: string;
  plan?: string;
  windows: MonitorWindow[];
  fetchedAt?: string;
  stale?: boolean;
  error?: string;
}
export interface UsagePace { intervalMinutes: number; minGapMinutes: number }
/** What was chosen; 0 follows the recommendation for the number of hosts. */
export interface UsageQuery extends UsagePace { hosts: number }
export interface UsageMonitor {
  /** In effect, as is minGapMinutes. Older hosts send only this and the accounts. */
  intervalMinutes: number; accounts: MonitorAccount[];
  minGapMinutes?: number; query?: UsageQuery; recommended?: UsagePace;
}
export interface MonitorHistory {
  hours: number;
  points: { at: string; intervalMinutes?: number; windows: MonitorWindow[] | null; error?: string }[];
}
export type SessionMode = 'managed' | 'terminal';
export type SessionStatus =
  | 'running' | 'waiting' | 'idle' | 'completed' | 'interrupted' | 'failed' | 'stopped' | 'error';

/** Features a host declares in /api/info; request bodies may only use fields a host declares. */
export type HostFeature = 'sendId' | 'mentions' | 'codex' | 'codexSteer' | 'queueControls' | 'archive' | 'session-rename' | 'session-pin' | 'project-shell' | 'project-shell-tabs' | 'project-shell-pane-groups' | 'project-shell-pane-layout' | 'message-search' | 'session-fork' | 'project-files' | 'host-files' | 'host-directories' | 'host-mkdir' | 'host-text-edit' | 'host-file-download' | 'project-text-edit' | 'project-file-search' | 'project-git' | 'codex-terminal' | 'codex-terminal-managed' | 'voice-input' | 'engine-visibility';

export interface MessageSearchQuery {
  q: string;
  sessionId?: string;
  native?: Provider;
  provider?: Provider;
  cwd?: string;
  since?: string;
  before?: string;
}

export interface MessageSearchHit {
  sessionId: string;
  native?: Provider;
  provider: Provider;
  title: string;
  cwd: string;
  kind: 'user' | 'assistant';
  createdAt: string;
  snippet: string;
  matchStart: number;
  matchEnd: number;
  locator: string;
}

export interface MessageSearchPage {
  hits: MessageSearchHit[];
  next?: string;
  partial?: boolean;
}

export interface MessageSearchContext {
  events: SessionEvent[];
  matchSeq: number;
}

/** Optional features an engine may or may not have; pages branch on these, not on engine names. */
export interface EngineCapabilities {
  steer: boolean; liveConfigure: boolean; sendNow: boolean; resumeCreate: boolean; modeSwitch: boolean; terminal: boolean;
  fork: boolean; revert: boolean; nativeHistory: boolean; suppliers: boolean; accounts: boolean;
}
export type EngineCapability = keyof EngineCapabilities;
export interface EngineForm { form: 'managed' | 'terminal'; channel: 'native' | 'pty'; verified: boolean }
/** `forms` is absent on hosts older than the form declaration. */
export interface EngineInfo { id: string; name: string; forms?: EngineForm[]; capabilities: EngineCapabilities }

export interface HostInfo {
  version: string;
  cwd: string;
  claudeAvailable: boolean;
  claudeVersion?: string;
  codexAvailable?: boolean;
  agyAvailable?: boolean;
  codexVersion?: string;
  providers?: Provider[];
  /** Engines this host has and what each can do; absent on hosts older than the engine registry. */
  engines?: EngineInfo[];
  /** Engines the user turned off here: left out of what pages offer; existing sessions are unaffected. */
  hiddenEngines?: Provider[];
  attachCommand?: string;
  restartPending?: boolean;
  language?: string;
  name?: string;
  color?: string;
  icon?: string;
  features?: HostFeature[];
}

export type UpdateComponentId = 'core' | 'claude' | 'codex';

export interface ServerComponentUpdate {
  id: UpdateComponentId;
  phase: 'idle' | 'checking' | 'available' | 'current' | 'ready' | 'installing' | 'waiting' | 'updated' | 'error' | 'unavailable';
  currentVersion?: string;
  version?: string;
  notes?: string;
  notesUrl?: string;
  message?: string;
}

export interface ServerUpdateHistoryEntry {
  id: string;
  component: UpdateComponentId;
  from?: string;
  version?: string;
  status: 'updated' | 'current' | 'error';
  at: string;
  message?: string;
  notesUrl?: string;
}

export interface ServerUpdateSnapshot {
  components: ServerComponentUpdate[];
  history: ServerUpdateHistoryEntry[];
}

export interface LiveStatus {
  model?: string;
  modelId?: string;
  effort?: string;
  costUSD: number;
  durationMs: number;
  contextTokens: number;
  contextSize: number;
  contextPercent: number;
  activity?: string;
  compacting?: boolean;
  /** The CLI is retrying its upstream API request; separate from the browser's terminal connection. */
  retry?: { message: string; attempt?: number; maxAttempts?: number };
  suggestion?: string;
  permissionMode?: string;
}

export interface Attachment {
  id: string;
  kind?: 'image' | string;
  name: string;
  mime: string;
  size: number;
  url: string;
}

export interface PendingMessage {
  id?: string;
  text: string;
  payload?: { attachments?: Attachment[] };
  editable?: boolean;
  canSendNow?: boolean;
  /** Also sendable by stopping the running task first (a running command is ended). */
  canInterrupt?: boolean;
  /** How the host released it ahead of the queue: read at the next step ('now') or after a stop ('interrupt'). */
  dispatch?: 'now' | 'interrupt' | string;
  delivery?: 'pending' | 'unknown' | string;
  /** A plain send nothing was ahead of: shown in the conversation, not in the queue. */
  sending?: boolean;
}

export interface Session {
  id: string;
  provider?: Provider;
  profileId?: string;
  profileName?: string;
  /** A started Codex session cannot switch into or out of an isolated account. */
  codexAccountLocked?: boolean;
  title: string;
  cwd: string;
  truncated?: boolean;
  status?: SessionStatus;
  createdAt?: string;
  lastConversationAt?: string;
  conversationTimeEstimated?: boolean;
  updatedAt: string;
  /** Identity and transcript watermark of the latest successful completion. */
  completedAt?: string;
  completionEventSeq?: number;
  /** The host's acknowledged completedAt. Empty means unread, absent means a legacy host. */
  completionReadAt?: string;
  mode?: SessionMode;
  online?: boolean;
  /** A managed session whose process is still alive, so the next message needs no cold start. */
  warm?: boolean;
  attached?: number;
  claudeSessionId?: string;
  /** The saved launch thread. The native terminal can change threads independently. */
  codexLaunchThreadId?: string;
  permissionMode?: string;
  model?: string;
  effort?: string;
  /** Claude Code options a terminal session was started with. */
  claudeArgs?: string[];
  queued?: PendingMessage[];
  live?: LiveStatus;
  activeTasks?: number;
  /** Archived: hidden from the list until its next conversation (host feature `archive`). */
  archived?: boolean;
  /** Pinned in the session list and protected from archive actions. */
  pinned?: boolean;
  /** Whether the current native conversation can be forked. */
  canFork?: boolean;
  forkedFromId?: string;
}

/** A session from the provider's own history (~/.claude/projects, Codex threads). */
export interface NativeSession {
  provider?: Provider;
  profileId?: string;
  id: string;
  title: string;
  cwd: string;
  updatedAt: string;
  createdAt?: string;
  lastConversationAt?: string;
  conversationTimeEstimated?: boolean;
  truncated?: boolean;
}

export type EventKind =
  | 'user' | 'assistant' | 'assistant_delta' | 'thinking' | 'tool' | 'tool_result' | 'error' | 'compact'
  | 'recap' | 'teammate' | 'status' | 'result' | 'session' | 'interaction' | 'setting';

export interface SessionEvent {
  seq: number;
  sessionId?: string;
  kind: EventKind | string;
  text?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  payload?: any;
  createdAt: string;
  truncated?: boolean;
  branchable?: boolean;
  editableInBranch?: boolean;
  editableInPlace?: boolean;
  branchAnchor?: string;
}

export type RequestKind = 'approval' | 'question' | 'plan';

export interface PendingRequest {
  id: string;
  sessionId?: string;
  kind: RequestKind;
  toolName: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  input: any;
  status: string;
  createdAt?: string;
}

export type Decision = 'allow' | 'deny' | 'terminal';

export interface RequestAnswer {
  decision: Decision;
  answers?: Record<string, string>;
  mode?: string;
  message?: string;
}

export interface SlashCommand {
  name: string;
  description: string;
  terminalOnly?: boolean;
  /** Where it comes from, for the menu's groups: CC Remote, Claude Code, a skill or a plugin. */
  source?: 'web' | 'claude' | 'skill' | 'plugin';
}

export interface CommandReply {
  message?: string;
  openSettings?: boolean;
  sendMessage?: boolean;
  /** /help lists the commands the session supports. */
  commands?: SlashCommand[];
  /** /status returns the decorated session. */
  session?: Session;
}

/** A file a message's path may mean; `via` tells where it was found. */
export interface ResolvedFile { path: string; via: 'session' | 'worktree' | 'named'; depth: number }

export interface TaskInfo {
  id: string;
  toolUseId?: string;
  description: string;
  subagentType?: string;
  taskType?: 'local_bash' | 'in_process_teammate' | string;
  background: boolean;
  status: string;
  progress?: string;
  lastTool?: string;
  summary?: string;
  tokens?: number;
  toolUses?: number;
  durationMs?: number;
  startedAt: string;
  endedAt?: string;
}

export interface ModelOption {
  id: string;
  label: string;
  source: 'alias' | 'settings' | 'env' | 'recent' | 'api' | 'codex' | 'agy';
  description?: string;
  efforts?: string[];
  defaultEffort?: string;
  isDefault?: boolean;
}

export interface ModelList {
  models: ModelOption[];
  fetchedAt: string;
  restricted: boolean;
  warnings?: string[];
  defaultModel?: string;
  /** The effort a launch uses when neither the session nor the terminal says. */
  defaultEffort?: string;
  defaultPermission?: string;
  aliasModels?: Record<string, string>;
}

export interface ModelContext {
  sessionId?: string;
  profileId?: string;
  cwd?: string;
  mode?: 'terminal' | 'managed';
}

export interface SupplierProfile {
  id: string;
  name: string;
  app: Provider;
  kind?: 'oauth' | string;
}

export interface CodexAccount {
  id: string;
  name: string;
  disabled?: boolean;
  signOutPending?: boolean;
}

export interface CodexAccountLogin {
  id: string;
  verificationUrl: string;
  userCode: string;
}

export type CodexAccountLoginStatus =
  | { status: 'pending' | 'complete' }
  | { status: 'failed'; error?: string };

export interface ProfileCatalog {
  schemaVersion?: number;
  capabilities?: { resumeSelection?: boolean; switchSupplier?: boolean; oauthProfiles?: boolean; oauthNotes?: boolean; oauthBaseUrl?: boolean; defaultProfile?: boolean; codexAccounts?: boolean };
  source?: string;
  found?: boolean;
  unavailable?: { id: string; name: string; app: Provider; reason: string }[];
  profiles: SupplierProfile[];
  defaultProfiles: Partial<Record<Provider, string>>;
  configuredDefaults?: Partial<Record<Provider, string>>;
}

/** Cached supplier quota summaries; reading them never probes the provider. */
export interface ProfileUsageSummary {
  available: boolean;
  reason?: string;
  identityKnown?: boolean;
  windows: MonitorWindow[];
  fetchedAt?: string;
  stale?: boolean;
  error?: string;
  shared?: boolean;
}
export interface ProfileUsageReply { profiles: Record<string, ProfileUsageSummary> }

export interface UsageWindow {
  percent: number;
  resetsAt?: string;
  severity?: string;
  name?: string;
  windowMinutes?: number;
}

export interface UsageReply {
  available: boolean;
  reason?: 'third-party' | 'api-key' | 'no-login';
  provider?: Provider;
  plan?: string;
  profile?: string;
  account?: string;
  usage?: {
    windows?: UsageWindow[];
    fiveHour?: UsageWindow;
    weekly?: UsageWindow;
    models?: (UsageWindow & { name: string })[];
  };
  fetchedAt?: string;
  stale?: boolean;
  error?: string;
}

export interface UsageHistory {
  hours: number;
  points: { at: string; fiveHour?: number; weekly?: number }[];
}

export interface SessionStats {
  sessionId: string;
  turns: number;
  results: number;
  costUSD: number;
  costKnown: boolean;
  costReported?: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  durationMs: number;
  toolCalls: number;
  errors: number;
  lastActivityAt: string;
}

/** One session's row in /api/status: its identity plus its recorded statistics. */
export interface SessionStatusRow extends SessionStats {
  id: string;
  title: string;
  mode: SessionMode | string;
  status: SessionStatus | string;
  online: boolean;
  cwd: string;
}

export interface HostStatus {
  version: string;
  pid: number;
  startedAt: string;
  uptimeSeconds: number;
  listen: string;
  listenAddresses?: string[];
  listeners: { address: string; loopback: boolean; insecure?: boolean }[];
  dataDir: string;
  claudeConfigDir?: string;
  logFile?: string;
  goVersion: string;
  os: string;
  arch: string;
  claude: { executable: string; path: string; version: string; error?: string };
  service: { managed: boolean; manager: string };
  sessions: Record<'total' | 'managed' | 'terminal' | 'running' | 'waiting' | 'idle', number>;
  pendingRequests: number;
  activeRuns: number;
  storage?: { databaseBytes: number; logBytes: number; uploadsBytes?: number };
  /** Sums of every session's statistics (GET /api/status only, not /summary). */
  totals?: SessionStats;
  daily?: { date: string; turns: number; costUSD: number; costReported?: boolean; tokens: number }[];
  sessionStats?: SessionStatusRow[];
  logTail?: string[];
}

export interface Preferences {
  provider?: Provider;
  permissionMode: string;
  model: string;
  effort: string;
  /** Opaque token from the host (a content hash); send back unchanged. */
  revision: string;
}

export interface HostIdentity {
  name: string;
  color: string;
  icon: string;
  shownName: string;
  shownColor: string;
  defaultName: string;
  defaultColor: string;
  palette: { key: string; hex: string }[];
}

export interface NewSessionRequest {
  provider?: Provider;
  profileId?: string;
  title: string;
  cwd: string;
  mode?: SessionMode;
  trustFolder?: boolean;
  resume?: string;
  /** Claude Code options for a terminal session (the host validates them). */
  claudeArgs?: string[];
  permissionMode?: string;
  model?: string;
  effort?: string;
  confirmDangerous?: boolean;
  /** Needs the host feature `archive`. */
  archived?: boolean;
}

export interface SessionPatch {
  /** Needs the host feature `session-rename`. */
  title?: string;
  permissionMode?: string;
  model?: string;
  effort?: string;
  confirmDangerous?: boolean;
  /** Needs the host feature `archive`. */
  archived?: boolean;
  /** Bulk archive must skip sessions whose terminal is still open. */
  skipRunningTerminal?: boolean;
  /** Needs the host feature `session-pin`. Pinning also restores an archived session. */
  pinned?: boolean;
}

export interface SendRequest {
  text: string;
  attachmentIds?: string[];
  defer?: boolean;
  sendId?: string;
}

export interface SessionForkRequest {
  requestId: string;
  anchorSeq?: number;
  anchorToken?: string;
  before?: boolean;
  attachmentIds?: string[];
}

export interface SessionForkReply {
  session: Session;
  attachmentIds?: string[];
  attachments?: Attachment[];
}

export interface HistoryEditAnchor {
  anchorSeq: number;
  anchorToken: string;
}

export interface HistoryEditPreview {
  token: string;
  messages: { kind: string; text: string; attachments?: string[] }[];
  messageCount: number;
  pending?: HistoryEditRequest;
}

export interface HistoryEditRequest extends HistoryEditAnchor {
  token: string;
  requestId: string;
  text: string;
  attachmentIds: string[];
}

export interface Transcript {
  session: Session;
  events: SessionEvent[];
  hasMore: boolean;
}

export type FileScope = 'project' | 'host';

export interface ProjectFileListing {
  entries: { name: string; path: string; kind: 'directory' | 'file' }[];
  truncated?: boolean;
}

export interface HostFileListing extends ProjectFileListing {
  path: string;
  parent?: string;
}

export interface HostDirectoryListing extends HostFileListing {
  roots?: string[];
}

export type ProjectGitStage = 'working' | 'staged' | 'untracked';

export interface ProjectGitChange {
  path: string;
  originalPath?: string;
  stage: ProjectGitStage;
  status: string;
}

export interface ProjectGitChanges {
  repository: boolean;
  entries: ProjectGitChange[];
  truncated?: boolean;
}

export interface ProjectGitDiff {
  text: string;
  truncated?: boolean;
}

export interface ProjectTextFile {
  text: string;
  revision: string;
}

export interface FileContent {
  path: string;
  mime: string;
  /** Missing when an older host refused the preview without reporting file size. */
  size?: number;
  /** Text files only. */
  text?: string;
  /** Images and other binaries, as an object URL or data: URL. */
  url?: string;
  tooLarge?: boolean;
}

/** A saved connection to a host (standalone page / desktop app). */
export interface HostEntry {
  id: string;
  url: string;
  name?: string;
  color?: string;
  icon?: string;
  lan?: string;
}

// ---- Terminal stream ----

export interface TerminalSize {
  cols: number;
  rows: number;
  /** A local `ccr` terminal is attached and owns the size. */
  held: boolean;
}

export type TerminalState = 'connecting' | 'open' | 'paused' | 'exited' | 'failed';

export interface TerminalStream {
  /** Keystrokes and paste, as typed. */
  send(data: string): void;
  resize(cols: number, rows: number): void;
  redraw(): void;
  close(): void;
}

export interface TerminalHandlers {
  onData(chunk: Uint8Array | string): void;
  onSize(size: TerminalSize): void;
  /**
   * A stream reports 'connecting', then 'open', and ends with 'exited' (Claude Code
   * quit, close code 4001: do not reconnect) or 'failed' (reconnect with backoff).
   * opts.retry false marks a failure retrying cannot fix (the session is gone or
   * is not a terminal, the token was refused, the address is blocked).
   */
  onState(state: TerminalState, detail?: string, opts?: { retry?: boolean }): void;
}

export interface ProjectShell {
  id: string;
  name?: string;
  default?: boolean;
  tabId?: string;
  splitDirection?: 'columns' | 'rows';
  ordinal?: number;
  panePath?: string;
  panePaths?: Record<string, string>;
  projectKey: string;
  cwd: string;
  aliases?: string[];
  state: 'running' | 'exited' | 'stopped' | 'interrupted';
  runId?: string;
  /** This run was opened from a record saved before a daemon restart. */
  recovered?: boolean;
}

export interface ProjectShellStart {
  cwd?: string;
  shellId?: string;
  restart?: boolean;
  create?: boolean;
  name?: string;
  tabId?: string;
  splitDirection?: 'columns' | 'rows';
  splitFrom?: string;
}

export interface ProjectShellStream extends TerminalStream {
  send(data: string | Uint8Array): void;
  ack?(seq: number): void;
  take(): void;
}

export interface ProjectShellHandlers {
  onData(chunk: Uint8Array, seq: number): void;
  /** A size without a sequence initializes a new canvas or a reset. */
  onSize(size: { cols: number; rows: number }, seq?: number): void;
  /** True if this connection controls the shared input and size. */
  onControl(held: boolean): void;
  /** All output and size events up to this point have been delivered. */
  onReady(seq: number): void;
  onReset(seq: number): void;
  onState(state: 'connecting' | 'exited' | 'unavailable' | 'failed', detail?: string, opts?: { retry?: boolean }): void;
}

/** Proxy variables of the host; passwords come back as "xxxxx" and are kept when sent unchanged. */
export interface HostProxy { https: string; http: string; all: string; no: string }
export interface HostSettings {
  /** False: the host was started by hand and its command line decides. */
  editable: boolean;
  revision?: string;
  proxy: HostProxy & { source: 'service' | 'environment' | 'none'; claudeOverrides: string[] };
  allowOrigins: string[];
  envOrigins: string[];
  envNames: string[];
  listen: string[];
  facts: { key: string; value: string; source: string }[];
  /** The rest is absent on hosts before v0.47.28. */
  language?: HostLanguage;
  projectShell?: boolean;
  /** Turned off on the host machine, where alone it can be turned on. */
  projectShellLocked?: boolean;
  restart?: {
    available: boolean; pending: boolean;
    /** Saved settings that wait for it, by flag name. */
    needed: string[];
    /** Titles of the sessions it would interrupt now. */
    busy: string[];
    startedAt: string;
  };
  /** Absent on hosts whose listen addresses only change on the host machine. */
  listener?: HostListener;
}
export interface HostListener {
  /** False for settings the page cannot express: several ports or host names. */
  editable: boolean;
  port: number;
  /** "lan" (every private IPv4 address), "0.0.0.0", "::" or IP addresses. */
  hosts: string[];
  /** Differs from port when that was taken at the start and the host went back to the previous one. */
  activePort: number;
  /** Old local addresses that stay until the host restarts. */
  retained: string[];
  addresses: { interface: string; ip: string; kind: 'lan' | 'vpn' | 'public' }[];
}
export type HostLanguage = 'auto' | 'zh' | 'en';
export interface HostSettingsWrite {
  revision: string; proxy?: HostProxy; allowOrigins?: string[];
  language?: HostLanguage; projectShell?: boolean; env?: { set?: Record<string, string>; remove?: string[] };
  listen?: { port: number; hosts: string[]; confirmExposure?: boolean };
}
export interface HostRestartResult { status: 'restarting' | 'waiting'; busy: string[] | null }
export interface ProxyTestResult { id: string; name: string; ok: boolean; proxied: boolean; status?: number; latencyMs: number; error?: string }

export interface UploadLimit { limitMiB: number; maxMiB: number }

/** Images from tool results, stored as files on the host. */
export interface ImageStorage { count: number; bytes: number; limitMiB: number; minMiB: number; maxMiB: number }

/** A speech recognition model on the host: accurate (Qwen3-ASR) or light (SenseVoice). */
export type VoiceTier = 'accurate' | 'light';
export interface VoiceTierStatus { tier: VoiceTier; installed: boolean; size: number; need: number; ramMiB: number; worker: 'stopped' | 'loading' | 'ready' }
export interface VoiceInstall { tier: VoiceTier; active: boolean; done: number; total: number; error?: string; cancelled?: boolean }
export interface VoiceStatus {
  supported: boolean;
  tiers: VoiceTierStatus[];
  install: VoiceInstall | null;
  tier: VoiceTier;
  hotwords: string;
  builtinHotwords: string;
  idleMinutes: number;
  clean: boolean;
  /** Preview while speaking (the light model) and recognize each utterance at its pause. */
  live: boolean;
  polish: { baseUrl: string; model: string; hasKey: boolean };
}
/** apiKey: leave out to keep the saved key, "" to remove it. */
export interface VoiceSettingsWrite {
  tier: VoiceTier;
  hotwords: string;
  idleMinutes: number;
  clean: boolean;
  live: boolean;
  polish: { baseUrl: string; model: string; apiKey?: string };
}
export interface VoiceTranscript { text: string; raw: string; tier: VoiceTier; ms: number; audioMs: number; coldStart: boolean }
/** A live recognition: audio goes up while the person speaks; text comes back per utterance. */
export interface VoiceStreamHandlers {
  open(): void;
  /** The utterance in progress, from the fast model; replaced by its final. */
  preview(seg: number, text: string): void;
  final(seg: number, text: string): void;
  done(result: VoiceTranscript): void;
  /** code 'not-installed' when the model is missing; 'connection' when the stream broke. */
  error(message: string, code?: string): void;
}
export interface VoiceStream {
  /** 16 kHz mono samples. */
  send(pcm: Int16Array): void;
  /** No more audio: recognize the rest and report done. */
  stop(): void;
  /** Drop it all. */
  close(): void;
}
