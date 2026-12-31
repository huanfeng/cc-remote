// The real host behind the Backend interface. Every endpoint, body and reply
// shape follows internal/server (the host refuses unknown body fields, so
// bodies carry only fields the host's info.features declare). Polling lives
// here: the session list every 3 s, a watched transcript every 1.5 s (events
// after the last seq, plus pending requests), usage every 60 s.
//
// Plain TypeScript with explicit .ts imports and no React: node --test loads it.
import type {
  Backend, ClaudeSettings, CodexAccountsAPI, StatuslineSettings, StatuslineOptions, StatuslineStyle, TranscriptUpdate, Unsubscribe, UploadOptions,
} from '../backend.ts';
import { BackendError } from '../errors.ts';
import type { SupplierConfigs, SupplierConfigWrite, SupplierProbe, SupplierProbeResult } from '../supplierConfig.ts';
import type { HostProxy, HostSettings, HostSettingsWrite, HostRestartResult, ProxyTestResult, UsageQuery,
  Attachment, UploadLimit, ImageStorage, CodexAccount, CodexAccountLoginStatus, CommandReply, FileContent, FileScope, ResolvedFile, HistoryEditAnchor, HistoryEditPreview, HistoryEditRequest, HostFeature, HostIdentity, HostInfo, HostStatus, ModelContext, ModelList, NativeSession,
  NewSessionRequest, PendingRequest, Preferences, ProfileCatalog, ProfileUsageReply, Provider, RequestAnswer, SendRequest, Session,
  HostDirectoryListing, HostFileListing, ProjectFileListing, ProjectTextFile, ProjectGitChanges, ProjectGitDiff, ProjectGitStage, ProjectShell, ProjectShellHandlers, ProjectShellStart, ProjectShellStream,
  SessionEvent, SessionForkReply, SessionForkRequest, SessionPatch, SessionStats, SlashCommand, TaskInfo, TerminalHandlers, TerminalStream, UsageHistory,
  UsageReply, UsageMonitor, MonitorHistory,
  MessageSearchQuery, MessageSearchPage, MessageSearchHit, MessageSearchContext,
  ServerUpdateSnapshot, UpdateComponentId, VoiceSettingsWrite, VoiceStatus, VoiceStreamHandlers, VoiceTier, VoiceTranscript,
} from '../types.ts';
import { HttpClient, defined, providerQuery, withQuery, type Lang } from './client.ts';
import { poll, type Poller } from './poll.ts';
import { HttpTerminalStream, type WebSocketCtor } from './terminal.ts';
import { openVoiceStream } from './voiceStream.ts';
import { HttpProjectShellStream, projectShellRunPath, projectShellsPath } from './projectShell.ts';

/** Events per page: the first tail and each older page. */
export const PAGE = 200;

export interface HttpBackendOptions {
  /** '' for the page's own origin, or 'https://host:port' for a standalone page. */
  baseUrl: string;
  token: string;
  lang: Lang;
  /** The host refused the token (401). Called once; the shell signs out. */
  onUnauthorized?: () => void;
  // ---- injected in tests ----
  fetch?: typeof fetch;
  WebSocket?: WebSocketCtor;
  /** null: upload with fetch (the desktop app, whose fetch goes through Rust). */
  XMLHttpRequest?: typeof XMLHttpRequest | null;
  /** Polling periods in ms. */
  intervals?: Partial<{ sessions: number; transcript: number; usage: number; projectShells: number }>;
}

const enc = encodeURIComponent;
const EMPTY: PendingRequest[] = [];
const CODEX_ACCOUNTS = '/api/profiles/codex-accounts';
const COMPONENT_UPDATES = '/api/component-updates';
const UPLOAD_LIMIT = '/api/settings/upload-limit';
const IMAGE_STORAGE = '/api/settings/images';
const SUPPLIER_SWITCH_WARNING = '/api/profiles/switch-warning';

// These records are decoded JSON. Compare all fields, including nested queue,
// task and approval data that can change without a timestamp change.
const sameWireData = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

type Native = Provider | undefined;
type CompletionReceipt = { completedAt: string; state: 'queued' | 'sending' | 'sent' };

export class HttpBackend implements Backend {
  readonly kind = 'http' as const;
  private readonly client: HttpClient;
  private readonly o: HttpBackendOptions;
  private readonly intervals: { sessions: number; transcript: number; usage: number; projectShells: number };
  private componentUpdateWatchers = new Set<Unsubscribe>();
  private componentUpdateRevision = 0;
  private disposed = false;
  private infoValue?: HostInfo;
  private infoLoad?: Promise<HostInfo>;

  // The shared session list poll.
  private listPoller?: Poller;
  private listWatchers = new Set<{ onChange: (s: Session[]) => void; onError?: (e: BackendError) => void }>();
  private list?: Session[];
  private listReply?: Session[];
  private completionReads = new Map<string, CompletionReceipt>();
  private completionReadsUnsupported = false;
  /** Watched transcripts, told when a new list arrives so their session record follows at once. */
  private listFollowers = new Set<() => void>();
  /** Watched transcripts, for a poll right after an action on their session. */
  private transcriptPollers = new Map<string, Set<Poller>>();
  private usagePollers = new Set<Poller>();
  private codexLoginWatchers = new Set<Unsubscribe>();
  private projectShellWatchers = new Map<Unsubscribe, () => void>();
  private streams = new Set<TerminalStream>();
  private assets = new Map<string, Promise<string>>();
  /** Pending requests filtered from the host's reply, keyed by that reply (identity survives a 304). */
  private pendingOf = new WeakMap<PendingRequest[], PendingRequest[]>();

  constructor(o: HttpBackendOptions) {
    this.o = o;
    this.client = new HttpClient({ baseUrl: o.baseUrl, token: o.token, lang: o.lang, onUnauthorized: o.onUnauthorized, fetch: o.fetch });
    this.intervals = { sessions: 3000, transcript: 1500, usage: 60_000, projectShells: 6000, ...o.intervals };
  }

  dispose() {
    this.disposed = true;
    this.listPoller?.stop();
    this.listPoller = undefined;
    this.listWatchers.clear();
    this.listFollowers.clear();
    this.completionReads.clear();
    for (const set of this.transcriptPollers.values()) for (const p of set) p.stop();
    this.transcriptPollers.clear();
    for (const p of this.usagePollers) p.stop();
    this.usagePollers.clear();
    for (const stop of this.codexLoginWatchers) stop();
    for (const stop of this.componentUpdateWatchers) stop();
    for (const stop of this.projectShellWatchers.keys()) stop();
    for (const s of this.streams) s.close();
    this.streams.clear();
    for (const a of this.assets.values()) void a.then(revoke, () => {});
    this.assets.clear();
    this.client.clearCache();
  }

  // ---------- plumbing ----------
  private get<T>(path: string, signal?: AbortSignal) { return this.client.json<T>(path, { signal }); }
  probeSupplier(v: SupplierProbe): Promise<SupplierProbeResult> {
    const { id, app, baseUrl, authType, credential } = v;
    return this.call('POST', '/api/supplier-probe', defined({ id, app, baseUrl, authType, credential }));
  }
  importCCSwitch(id: string, app: Provider, revision: string): Promise<SupplierConfigs> {
    return this.call('POST', '/api/supplier-import/cc-switch', { id, app, revision });
  }
  setCCSwitchVisibility(hidden: boolean, revision: string): Promise<SupplierConfigs> {
    return this.call('PUT', '/api/supplier-import/cc-switch/visibility', { hidden, revision });
  }
  async supplierConfigs(): Promise<SupplierConfigs | null> {
    try {
      const v = await this.get<SupplierConfigs>('/api/supplier-configs');
      return v && Array.isArray(v.profiles) && typeof v.revision === 'string' ? v : null;
    } catch (e) {
      if (e instanceof SyntaxError || e instanceof BackendError && [404, 405, 501].includes(e.status)) return null;
      throw e;
    }
  }
  saveSupplierConfig(id: string | undefined, v: SupplierConfigWrite): Promise<SupplierConfigs> {
    const { name, app, baseUrl, model, authType, credential, revision, website, notes, modelMappings, timeoutMs, codexOptions } = v;
    return this.call(id ? 'PUT' : 'POST', '/api/supplier-configs' + (id ? '/' + enc(id) : ''), defined({ name, app, baseUrl, model, authType, credential, revision, website, notes, modelMappings, timeoutMs, codexOptions }));
  }
  removeSupplierConfig(id: string, revision: string): Promise<SupplierConfigs> {
    return this.call('DELETE', '/api/supplier-configs/' + enc(id), { revision });
  }
  private call<T>(method: string, path: string, body?: unknown) { return this.client.json<T>(path, { method, body }); }
  private session(id: string) { return `/api/sessions/${enc(id)}`; }

  searchMessages(query: MessageSearchQuery, signal?: AbortSignal) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value) params.set(key, value);
    return this.client.json<MessageSearchPage>(withQuery('/api/search/messages', params.toString()), { signal });
  }

  messageContext({ sessionId, native, locator }: MessageSearchHit, signal?: AbortSignal) {
    const params = new URLSearchParams({ sessionId, locator });
    if (native) params.set('native', native);
    return this.client.json<MessageSearchContext>(withQuery('/api/search/context', params.toString()), { signal });
  }
  private t(en: string, zh: string) { return this.client.t(en, zh); }

  /** The host's features: from the last info(), fetched once if none was read yet. */
  private async features(): Promise<Set<HostFeature>> {
    const info = this.infoValue ?? await (this.infoLoad ??= this.info().finally(() => { this.infoLoad = undefined; }));
    return new Set(info.features ?? []);
  }

  /** Polls the list and the session's transcripts at once, so an action shows without waiting for a tick. */
  private refresh(id?: string) {
    if (this.disposed) return;
    this.listPoller?.now();
    if (id) for (const p of this.transcriptPollers.get(id) ?? []) p.now();
    else for (const set of this.transcriptPollers.values()) for (const p of set) p.now();
  }

  private async pending(id: string): Promise<PendingRequest[]> {
    const all = await this.get<PendingRequest[]>(`/api/requests?sessionId=${enc(id)}`);
    if (!Array.isArray(all)) return EMPTY;
    let mine = this.pendingOf.get(all);
    if (!mine) { mine = all.filter(r => r.status === 'pending'); this.pendingOf.set(all, mine); }
    return mine;
  }

  // ---------- host ----------
  async info(): Promise<HostInfo> {
    // The first check of a page decides what the user sees: answer within 15 s or fall back to the retry screen.
    const info = await this.client.json<HostInfo>('/api/info', { timeoutMs: 15_000 });
    this.infoValue = info;
    return info;
  }

  readonly componentUpdates: NonNullable<Backend['componentUpdates']> = {
    watch: (onChange, onError) => {
      if (this.disposed) return () => {};
      const controller = new AbortController();
      const watcher = poll(async () => {
        const revision = this.componentUpdateRevision;
        try {
          const snapshot = await this.get<ServerUpdateSnapshot>(COMPONENT_UPDATES, controller.signal);
          if (!controller.signal.aborted && revision === this.componentUpdateRevision)
            onChange(Array.isArray(snapshot?.components) && Array.isArray(snapshot?.history) ? snapshot : null);
        } catch (e) {
          if (controller.signal.aborted || revision !== this.componentUpdateRevision) return;
          if (e instanceof SyntaxError || e instanceof BackendError && [404, 405, 501].includes(e.status)) onChange(null);
          else onError(e);
        }
      }, this.intervals.sessions, { pauseHidden: true });
      const stop = () => {
        controller.abort();
        watcher.stop();
        this.componentUpdateWatchers.delete(stop);
      };
      this.componentUpdateWatchers.add(stop);
      return stop;
    },
    check: id => this.changeComponentUpdate(id, 'check'),
    install: (id, version) => this.changeComponentUpdate(id, 'install', defined({ version })),
  };

  private async changeComponentUpdate(id: UpdateComponentId, action: 'check' | 'install', body?: { version?: string }) {
    this.componentUpdateRevision++;
    try {
      return await this.call<ServerUpdateSnapshot>('POST', `${COMPONENT_UPDATES}/${enc(id)}/${action}`, body);
    } finally {
      this.componentUpdateRevision++;
    }
  }

  // ---------- sessions ----------
  watchSessions(onChange: (s: Session[]) => void, onError?: (e: BackendError) => void): Unsubscribe {
    const w = { onChange, onError };
    this.listWatchers.add(w);
    const known = this.list;
    if (known) queueMicrotask(() => { if (this.listWatchers.has(w) && this.list === known) onChange(known); });
    this.ensureList();
    return () => {
      this.listWatchers.delete(w);
      this.releaseList();
    };
  }

  /** Watched transcripts take their session record from the list, so it polls while any watch is held. */
  private listUsers = 0;
  private ensureList() {
    this.listUsers++;
    if (this.listPoller || this.disposed) return;
    let recovering = false;
    this.listPoller = poll(async () => {
      const reply = await this.get<Session[]>('/api/sessions');
      if (this.disposed || !Array.isArray(reply)) return;
      const previous = this.list;
      if (reply !== this.listReply) {
        this.listReply = reply;
        const byID = new Map(previous?.map(record => [record.id, record]));
        const next = reply.map(record => {
          const cached = byID.get(record.id);
          return cached && sameWireData(cached, record) ? cached : record;
        });
        if (!previous || previous.length !== next.length || next.some((record, i) => record !== previous[i])) this.list = next;
      }
      const current = this.list ?? reply;
      if (current !== previous || recovering) for (const w of [...this.listWatchers]) w.onChange(current);
      if (current !== previous) for (const follow of [...this.listFollowers]) follow();
      recovering = false;
      this.syncCompletionReads(current);
    }, this.intervals.sessions, {
      onError: e => {
        recovering = true;
        for (const w of [...this.listWatchers]) w.onError?.(asBackendError(e));
      },
    });
  }
  private releaseList() {
    if (--this.listUsers > 0) return;
    this.listUsers = 0;
    this.listPoller?.stop();
    this.listPoller = undefined;
  }

  markCompletionRead(id: string, completedAt: string) {
    if (this.disposed || this.completionReadsUnsupported || this.completionReads.get(id)?.completedAt === completedAt) return;
    const receipt: CompletionReceipt = { completedAt, state: 'queued' };
    this.completionReads.set(id, receipt);
    this.sendCompletionRead(id, receipt);
  }

  private syncCompletionReads(sessions: Session[]) {
    if (!this.completionReads.size) return;
    const byID = new Map(sessions.map(session => [session.id, session]));
    for (const [id, receipt] of this.completionReads) {
      const session = byID.get(id);
      if (!session || session.completedAt !== receipt.completedAt || session.completionReadAt === receipt.completedAt) {
        this.completionReads.delete(id);
      } else if (receipt.state === 'queued') {
        this.sendCompletionRead(id, receipt);
      }
    }
  }

  private sendCompletionRead(id: string, receipt: CompletionReceipt) {
    receipt.state = 'sending';
    void this.client.json<void>(`${this.session(id)}/completion-read`, {
      method: 'PUT', body: { completedAt: receipt.completedAt }, signal: AbortSignal.timeout(10_000),
    }).then(() => {
      receipt.state = 'sent';
      this.listPoller?.now();
    }, (error: unknown) => {
      if (error instanceof SyntaxError || error instanceof BackendError && [404, 405, 501].includes(error.status)) {
        this.completionReadsUnsupported = true;
        this.completionReads.clear();
      } else {
        // The next successful list poll retries the receipt without blocking browsing.
        receipt.state = 'queued';
      }
    });
  }

  async createSession(body: NewSessionRequest): Promise<Session> {
    const { provider, profileId, title, cwd, mode, trustFolder, resume, claudeArgs, permissionMode, model, effort, confirmDangerous } = body;
    const s = await this.call<Session>('POST', '/api/sessions', defined({
      // Claude is the default; an older host may not know the field.
      provider: provider && provider !== 'claude' ? provider : undefined,
      profileId, title, cwd, mode, trustFolder, resume, claudeArgs, permissionMode, model, effort, confirmDangerous,
    }));
    this.refresh();
    return s;
  }

  async patchSession(id: string, patch: SessionPatch): Promise<Session> {
    const { title, permissionMode, model, effort, confirmDangerous, archived, pinned } = patch;
    // Older hosts accept the same PATCH body and ignore the optional query guard.
    const path = withQuery(this.session(id), patch.skipRunningTerminal ? 'skipRunningTerminal=1' : '');
    const s = await this.call<Session>('PATCH', path, defined({ title, permissionMode, model, effort, confirmDangerous, archived, pinned }));
    this.refresh(id);
    return s;
  }

  async forkSession(id: string, body: SessionForkRequest, native?: Provider): Promise<SessionForkReply> {
    const path = providerQuery(`${this.transcriptBase(id, native)}/fork`, native);
    const reply = await this.call<SessionForkReply>('POST', path, body);
    this.refresh();
    return reply;
  }

  previewHistoryEdit(id: string, anchor: HistoryEditAnchor): Promise<HistoryEditPreview> {
    return this.call('POST', `${this.session(id)}/revert/preview`, anchor);
  }

  async resendHistoryEdit(id: string, body: HistoryEditRequest): Promise<void> {
    try {
      await this.call('POST', `${this.session(id)}/revert`, body);
    } finally {
      this.refresh(id);
    }
  }

  async deleteSession(id: string, opts?: { stop?: boolean }) {
    await this.call('DELETE', `${this.session(id)}${opts?.stop ? '?stop=1' : ''}`);
    this.refresh();
  }
  async stop(id: string) { await this.call('POST', `${this.session(id)}/stop`); this.refresh(id); }
  async exit(id: string) { await this.call('POST', `${this.session(id)}/exit`); this.refresh(id); }
  async switchProfile(id: string, profileId: string, force?: boolean): Promise<Session> {
    const s = await this.call<Session>('POST', `${this.session(id)}/profile`, { profileId, ...(force ? { force: true } : {}) });
    this.refresh(id);
    return s;
  }

  async switchMode(id: string, mode: 'managed' | 'terminal'): Promise<Session> {
    const s = await this.call<Session>('POST', `${this.session(id)}/mode`, { mode });
    this.refresh(id);
    return s;
  }

  async convertSession(id: string, body: { provider: Provider; rounds?: number }): Promise<Session> {
    const s = await this.call<Session>('POST', `${this.session(id)}/convert`, body);
    this.refresh();
    return s;
  }

  // ---------- transcript ----------
  private transcriptBase(id: string, native: Native) {
    return native ? `/api/native/sessions/${enc(id)}` : this.session(id);
  }

  watchTranscript(id: string, onUpdate: (u: TranscriptUpdate) => void, opts?: { native?: Provider; isViewing?: () => boolean; onError?: (error: unknown) => void }): Unsubscribe {
    const native = opts?.native;
    const base = this.transcriptBase(id, native);
    const q = (path: string) => providerQuery(path, native);
    // The page on screen tells the host someone is looking (terminal sessions: focus for recaps).
    const viewing = () => ((opts?.isViewing?.() ?? true) && (typeof document === 'undefined' || !document.hidden) ? '&viewing=1' : '');
    let closed = false;
    let loaded = false;
    let lastSeq = 0;
    let hasMore = false;
    let session: Session | undefined;
    let requests: PendingRequest[] = EMPTY;
    let refreshAnchors = false;
    let latestPrompt: SessionEvent | undefined;
    let supersededList: Session | undefined;
    let backgroundRevision = 0;
    let settledRevision = -1;
    let transcriptFailed = false;

    const listed = () => (native ? undefined : this.list?.find(s => s.id === id));
    const active = (s?: Session) => s?.status === 'running' || s?.status === 'waiting';
    const rememberPrompt = (events: SessionEvent[]) => {
      const prompt = events.findLast(e => e.kind === 'user' && !e.payload?.steer);
      if (prompt && (!latestPrompt || prompt.seq >= latestPrompt.seq)) latestPrompt = prompt;
    };
    const setSession = (next: Session) => {
      // The native turn may not have been durable when its message first arrived.
      if (next.canFork && !active(next) && (!session?.canFork || active(session) || next.completedAt !== session.completedAt)) refreshAnchors = true;
      session = next;
    };
    const load = async (reset = true) => {
      let listAtDetail: Session | undefined;
      const [data, pending] = await Promise.all([
        this.client.json<{ session: Session; events: SessionEvent[]; hasMore?: boolean }>(
          q(`${base}?tail=${PAGE}&compact=1${viewing()}`), { revalidate: !!native },
        ).then(data => {
          listAtDetail = listed();
          return data;
        }),
        native ? Promise.resolve(EMPTY) : this.pending(id),
      ]);
      if (closed) return;
      const events = [...(data.events ?? [])];
      if (reset) latestPrompt = undefined;
      loaded = true;
      if (reset) hasMore = !!data.hasMore;
      lastSeq = reset ? events.at(-1)?.seq ?? 0 : Math.max(lastSeq, events.at(-1)?.seq ?? 0);
      const lastPrompt = latestPrompt;
      // A long turn can push its original prompt outside the refreshed tail.
      if (!reset && lastPrompt && !lastPrompt.branchAnchor && events.length && lastPrompt.seq < events[0].seq) {
        const full = await this.fullEvent(id, lastPrompt.seq).catch(() => undefined);
        if (closed) return;
        if (full?.branchAnchor && full.kind === lastPrompt.kind && full.createdAt === lastPrompt.createdAt) events.unshift(full);
      }
      rememberPrompt(events);
      // Detail supersedes the list cached when it arrived, but a list update
      // received while waiting for pending requests must still win.
      supersededList = listAtDetail;
      session = native ? { ...data.session, provider: data.session.provider ?? native }
        : (listed() !== listAtDetail ? listed() : undefined) ?? data.session;
      requests = pending;
      onUpdate({ session, events, reset, hasMore, requests });
    };
    const tick = async () => {
      if (!loaded) { await load(); return; }
      // Fetch the final events after a status change before pausing an idle cache.
      if (!native && opts?.isViewing && !opts.isViewing() && !active(session) && settledRevision === backgroundRevision) return;
      const revision = backgroundRevision;
      let events: SessionEvent[];
      let pending: PendingRequest[];
      try {
        [events, pending] = await Promise.all([
          this.get<SessionEvent[]>(q(`${base}/events?after=${lastSeq}&compact=1${viewing()}`)),
          native ? Promise.resolve(EMPTY) : this.pending(id),
        ]);
      } catch (e) {
        // 409: the transcript was rewritten and renumbered; load it again from the end.
        if (e instanceof BackendError && e.status === 409) { loaded = false; if (!closed) await load(); return; }
        throw e;
      }
      if (closed) return;
      const fresh = (Array.isArray(events) ? events : []).filter(e => e.seq > lastSeq);
      if (fresh.length) lastSeq = fresh[fresh.length - 1].seq;
      rememberPrompt(fresh);
      const nextSession = (listed() !== supersededList ? listed() : undefined) ?? session!;
      const requestsChanged = !sameWireData(pending, requests);
      // A quiet tick delivers nothing, including when the host omits ETags.
      // The session record (status, queue, live) comes with the list: when the
      // transcript moves, poll the list now instead of up to 3 s later.
      if (!native && (fresh.length || requestsChanged)) this.listPoller?.now();
      if (fresh.length || requestsChanged || nextSession !== session || transcriptFailed) {
        setSession(nextSession);
        if (requestsChanged) requests = pending;
        onUpdate({ session: nextSession, events: fresh, hasMore, requests });
      }
      if (refreshAnchors) {
        refreshAnchors = false;
        try { await load(false); } catch (error) { refreshAnchors = true; throw error; }
      }
      settledRevision = revision;
    };
    // A new list delivers the refreshed session record right away.
    const follow = () => {
      if (closed || !loaded) return;
      const next = listed();
      if (!next || next === session || next === supersededList) return;
      const changed = next.status !== session?.status || next.updatedAt !== session?.updatedAt || next.completedAt !== session?.completedAt;
      if (changed) backgroundRevision++;
      setSession(next);
      onUpdate({ session: next, events: [], hasMore, requests });
      if (changed || refreshAnchors) poller.now();
    };
    if (!native) this.listFollowers.add(follow);

    if (!native) { this.ensureList(); this.listPoller?.now(); }
    const poller = poll(async () => {
      await tick();
      transcriptFailed = false;
    }, this.intervals.transcript, {
      pauseHidden: true,
      onError: opts?.onError && (error => {
        transcriptFailed = true;
        opts.onError?.(error);
      }),
    });
    let set = this.transcriptPollers.get(id);
    if (!set) this.transcriptPollers.set(id, (set = new Set()));
    set.add(poller);
    return () => {
      if (closed) return;
      closed = true;
      poller.stop();
      set!.delete(poller);
      if (!set!.size && this.transcriptPollers.get(id) === set) this.transcriptPollers.delete(id);
      this.listFollowers.delete(follow);
      if (!native) this.releaseList();
    };
  }

  async loadOlder(id: string, beforeSeq: number, opts?: { native?: Provider }) {
    const path = providerQuery(`${this.transcriptBase(id, opts?.native)}/events?before=${beforeSeq}&limit=${PAGE}&compact=1`, opts?.native);
    const data = await this.get<{ events: SessionEvent[]; hasMore: boolean }>(path);
    return { events: data.events ?? [], hasMore: !!data.hasMore };
  }

  fullEvent(id: string, seq: number, opts?: { native?: Provider }) {
    const native = opts?.native;
    const path = providerQuery(`${this.transcriptBase(id, native)}/events/${seq}`, native);
    return this.client.json<SessionEvent>(path, { revalidate: !!native });
  }

  // ---------- composer ----------
  async send(id: string, body: SendRequest): Promise<{ status: 'running' | 'queued'; duplicate?: boolean }> {
    const f = await this.features();
    const r = await this.call<{ status: 'running' | 'queued'; duplicate?: boolean }>('POST', `${this.session(id)}/messages`, {
      text: body.text,
      ...(body.attachmentIds?.length ? { attachmentIds: body.attachmentIds } : {}),
      // An older host refuses fields it does not know (DisallowUnknownFields).
      ...(body.defer && f.has('queueControls') ? { defer: true } : {}),
      ...(body.sendId && f.has('sendId') ? { sendId: body.sendId } : {}),
    });
    this.refresh(id);
    return r;
  }

  async steer(id: string, text: string, sendId: string) {
    const f = await this.features();
    if (!f.has('codexSteer')) throw new BackendError(this.t('This host cannot add instructions to a running turn', '此宿主不支持向运行中的轮次追加指令'), 400, 'unsupported', 'rejected');
    const r = await this.call<{ status: string; duplicate?: boolean }>('POST', `${this.session(id)}/steer`, { text, sendId });
    this.refresh(id);
    return r;
  }

  async steerStatus(id: string, sendId: string) {
    try {
      return await this.get<{ status: string }>(`${this.session(id)}/steer/${enc(sendId)}`);
    } catch (e) {
      // 409 is the answer, not a failure: the delivery is pending or unknown (or was rejected).
      if (e instanceof BackendError && e.status === 409 && e.delivery) return { status: 'unconfirmed', delivery: e.delivery };
      throw e;
    }
  }

  async commands(id: string) {
    const list = await this.get<SlashCommand[]>(`${this.session(id)}/commands`);
    return Array.isArray(list) ? list : [];
  }

  async runCommand(id: string, command: string) {
    const r = await this.call<CommandReply>('POST', `${this.session(id)}/commands`, { command });
    this.refresh(id);
    return r ?? {};
  }

  async mentions(id: string, q: string) {
    if (!(await this.features()).has('mentions')) return [];
    const r = await this.get<{ paths?: string[] }>(`${this.session(id)}/mentions?q=${enc(q)}`);
    return r?.paths ?? [];
  }

  upload(id: string, file: File, opts?: UploadOptions): Promise<Attachment> {
    const path = `${this.session(id)}/uploads`;
    const XHR = this.o.XMLHttpRequest === null ? undefined : this.o.XMLHttpRequest ?? (typeof XMLHttpRequest !== 'undefined' ? XMLHttpRequest : undefined);
    if (!XHR) return this.uploadByFetch(path, file, opts);
    return new Promise<Attachment>((resolve, reject) => {
      if (opts?.signal?.aborted) { reject(abortError()); return; }
      const xhr = new XHR();
      xhr.open('POST', this.client.url(path));
      for (const [k, v] of Object.entries(this.client.authHeaders())) xhr.setRequestHeader(k, v);
      xhr.upload.onprogress = e => { if (e.lengthComputable && e.total > 0) opts?.onProgress?.(Math.min(1, e.loaded / e.total)); };
      xhr.onload = () => {
        const response = new Response(xhr.status === 204 ? null : xhr.responseText, { status: xhr.status, headers: { 'Content-Type': 'application/json' } });
        if (xhr.status >= 200 && xhr.status < 300) {
          try { resolve(JSON.parse(xhr.responseText) as Attachment); } catch { reject(new BackendError(this.t('Invalid upload reply', '上传回复无效'), xhr.status)); }
          return;
        }
        void this.client.error(response).then(reject);
      };
      xhr.onerror = () => reject(new BackendError(this.t('Could not reach the host', '无法连接宿主'), 0));
      xhr.onabort = () => reject(abortError());
      opts?.signal?.addEventListener('abort', () => xhr.abort(), { once: true });
      const form = new FormData();
      form.append('file', file, file.name);
      xhr.send(form);
    });
  }

  private async uploadByFetch(path: string, file: File, opts?: UploadOptions): Promise<Attachment> {
    const form = new FormData();
    form.append('file', file, file.name);
    const fetchImpl = this.o.fetch ?? globalThis.fetch;
    let response: Response;
    try {
      response = await fetchImpl(this.client.url(path), { method: 'POST', headers: this.client.authHeaders(), body: form, cache: 'no-store', signal: opts?.signal });
    } catch (err) {
      if (opts?.signal?.aborted) throw err;
      throw new BackendError(this.t('Could not reach the host', '无法连接宿主'), 0);
    }
    if (!response.ok) throw await this.client.error(response);
    opts?.onProgress?.(1);
    return await response.json() as Attachment;
  }

  assetUrl(url: string): Promise<string> {
    if (!url.startsWith('/')) return Promise.resolve(url);
    let p = this.assets.get(url);
    if (!p) {
      p = this.client.raw(url).then(r => r.blob()).then(b => URL.createObjectURL(b));
      p.catch(() => this.assets.delete(url));
      this.assets.set(url, p);
      // Bounded: the oldest object URLs go first.
      while (this.assets.size > 200) {
        const [k, v] = this.assets.entries().next().value!;
        this.assets.delete(k);
        void v.then(revoke, () => {});
      }
    }
    return p;
  }

  private queuePath(id: string, messageId: string) { return `${this.session(id)}/queue/${enc(messageId)}`; }
  async editQueued(id: string, messageId: string, text: string) { await this.call('PATCH', this.queuePath(id, messageId), { text }); this.refresh(id); }
  async removeQueued(id: string, messageId: string) { await this.call('DELETE', this.queuePath(id, messageId)); this.refresh(id); }
  async sendQueuedNow(id: string, messageId: string) { await this.call('POST', `${this.queuePath(id, messageId)}/send`); this.refresh(id); }
  async interruptQueued(id: string, messageId: string) { await this.call('POST', `${this.queuePath(id, messageId)}/interrupt`); this.refresh(id); }

  // ---------- requests ----------
  async answer(requestId: string, a: RequestAnswer) {
    const { decision, answers, mode, message } = a;
    await this.call('POST', `/api/requests/${enc(requestId)}`, defined({ decision, answers, mode, message: message || undefined }));
    this.refresh();
  }

  // ---------- details ----------
  async tasks(id: string) {
    const list = await this.get<TaskInfo[]>(`${this.session(id)}/tasks`);
    return Array.isArray(list) ? list : [];
  }
  stats(id: string) { return this.get<SessionStats>(`${this.session(id)}/stats`); }

  projectFiles(id: string, path: string, signal?: AbortSignal) {
    const query = new URLSearchParams({ path });
    return this.get<ProjectFileListing>(`${this.session(id)}/project-files?${query}`, signal);
  }

  hostFiles(id: string, path: string, signal?: AbortSignal) {
    return this.get<HostFileListing>(`${this.session(id)}/host-files?${new URLSearchParams({ path })}`, signal);
  }

  createHostDirectory(path: string) {
    return this.call<{ path: string; created: boolean }>('POST', '/api/host-directories', { path });
  }

  hostDirectories(path: string, signal?: AbortSignal) {
    return this.get<HostDirectoryListing>(`/api/host-directories?${new URLSearchParams({ path })}`, signal);
  }

  searchProjectFiles(id: string, q: string, signal?: AbortSignal) {
    return this.get<ProjectFileListing>(`${this.session(id)}/project-files/search?${new URLSearchParams({ q })}`, signal);
  }

  projectGitChanges(id: string, signal?: AbortSignal) {
    return this.get<ProjectGitChanges>(`${this.session(id)}/project-git`, signal);
  }

  projectGitDiff(id: string, path: string, stage: ProjectGitStage, signal?: AbortSignal) {
    return this.get<ProjectGitDiff>(`${this.session(id)}/project-git/diff?${new URLSearchParams({ path, stage })}`, signal);
  }

  readProjectText(id: string, path: string, signal?: AbortSignal, scope?: FileScope) {
    const directory = scope === 'host' ? 'host-files' : 'project-files';
    return this.get<ProjectTextFile>(`${this.session(id)}/${directory}/text?${new URLSearchParams({ path })}`, signal);
  }

  async saveProjectText(id: string, path: string, revision: string, text: string, scope?: FileScope) {
    const directory = scope === 'host' ? 'host-files' : 'project-files';
    await this.client.raw(`${this.session(id)}/${directory}/text?${new URLSearchParams({ path, revision })}`, { method: 'PUT', textBody: text });
  }

  private fileQuery(path: string, base?: string[], scope?: FileScope) {
    const q = new URLSearchParams({ path });
    if (scope) q.set('scope', scope);
    else for (const b of base ?? []) q.append('base', b);
    return q.toString();
  }

  createProxyLink(url: string, trusted = false) { return this.call<{ path: string; expiresAt: string }>('POST', '/api/proxy/links', { url, trusted }); }

  async resolveFile(id: string, path: string, base?: string[]): Promise<ResolvedFile[]> {
    const reply = await this.client.json<{ matches: ResolvedFile[] }>(`${this.session(id)}/file/resolve?${this.fileQuery(path, base)}`);
    return reply.matches ?? [];
  }

  async readFile(id: string, path: string, base?: string[], scope?: FileScope): Promise<FileContent> {
    const route = scope === 'host'
      ? `${this.session(id)}/host-files/content?${new URLSearchParams({ path })}`
      : `${this.session(id)}/file?${this.fileQuery(path, base, scope)}&downloadOnly=1`;
    const response = await this.client.raw(route, { okStatuses: [413, 415] });
    let shown = path;
    try { shown = decodeURIComponent(response.headers.get('X-CC-Path') || '') || path; } catch { /* keep the requested path */ }
    if (response.status === 413 || response.status === 415) {
      const rawSize = response.headers.get('X-CC-File-Size');
      const size = rawSize && /^\d+$/.test(rawSize) ? Number(rawSize) : undefined;
      return { path: shown, mime: '', ...(Number.isSafeInteger(size) ? { size } : {}), ...(response.status === 413 ? { tooLarge: true } : {}) };
    }
    const mime = (response.headers.get('Content-Type') || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const blob = await response.blob();
    const svg = mime === 'image/svg+xml' || /\.svg$/i.test(shown);
    // SVG stays text: it is shown through a data: URL, never as a blob: document.
    if (svg) return { path: shown, mime: 'image/svg+xml', size: blob.size, text: await blob.text() };
    if (mime.startsWith('image/') || mime === 'application/pdf') return { path: shown, mime, size: blob.size, url: URL.createObjectURL(blob) };
    const bytes = new Uint8Array(await blob.arrayBuffer());
    // A NUL byte early on marks a binary file: offered as a download.
    if (bytes.subarray(0, 8000).includes(0)) return { path: shown, mime, size: blob.size, url: URL.createObjectURL(blob) };
    try {
      return { path: shown, mime, size: blob.size, text: new TextDecoder('utf-8', { fatal: scope === 'host' }).decode(bytes) };
    } catch {
      return { path: shown, mime, size: blob.size, url: URL.createObjectURL(blob) };
    }
  }

  async fileLink(id: string, path: string, base?: string[], scope?: FileScope) {
    const request = `${this.session(id)}/file/link?${this.fileQuery(path, base, scope)}`;
    const r = await this.call<{ url: string; name: string; size: number }>('POST', request);
    // The ticket in the path is the credential: the browser downloads it without the token.
    return { ...r, url: this.client.url(r.url), request };
  }

  // ---------- native history ----------
  async nativeSessions(provider: Provider) {
    const list = await this.get<NativeSession[]>(providerQuery('/api/native/sessions', provider));
    return Array.isArray(list) ? list : [];
  }

  async importNative(id: string, provider: Provider, profileId?: string): Promise<Session> {
    const s = await this.call<Session>('POST', providerQuery(`/api/native/sessions/${enc(id)}/import`, provider), defined({ confirmStopped: true, profileId }));
    this.refresh();
    return s;
  }

  // ---------- terminal ----------
  openTerminal(id: string, handlers: TerminalHandlers): TerminalStream {
    const Socket = this.o.WebSocket ?? (globalThis.WebSocket as unknown as WebSocketCtor | undefined);
    if (!Socket) throw new BackendError(this.t('This browser has no WebSocket', '此浏览器不支持 WebSocket'), 0);
    const streams = this.streams;
    const wrapped: TerminalHandlers = {
      onData: c => handlers.onData(c),
      onSize: s => handlers.onSize(s),
      onState: (state, detail, opts) => {
        if (state === 'exited' || state === 'failed') streams.delete(stream);
        handlers.onState(state, detail, opts);
      },
    };
    const inner = new HttpTerminalStream(this.client, id, wrapped, Socket);
    const stream: TerminalStream = {
      send: d => inner.send(d),
      resize: (c, r) => inner.resize(c, r),
      redraw: () => inner.redraw(),
      close: () => { streams.delete(stream); inner.close(); },
    };
    streams.add(stream);
    return stream;
  }

  projectShells(signal?: AbortSignal) {
    return this.client.json<ProjectShell[]>(projectShellsPath, { signal });
  }

  watchProjectShells(onChange: (shells: ProjectShell[]) => void, onError?: (error: unknown) => void): Unsubscribe {
    if (this.disposed) return () => {};
    const abort = new AbortController();
    let previous: ProjectShell[] | undefined;
    const watcher = poll(async () => {
      const shells = await this.projectShells(abort.signal);
      if (!abort.signal.aborted && shells !== previous) {
        previous = shells;
        onChange(shells);
      }
    }, this.intervals.projectShells, { pauseHidden: true, onError: error => {
      previous = undefined;
      onError?.(error);
    } });
    const stop = () => {
      abort.abort();
      watcher.stop();
      this.projectShellWatchers.delete(stop);
    };
    this.projectShellWatchers.set(stop, watcher.now);
    return stop;
  }

  startProjectShell(body: ProjectShellStart, signal?: AbortSignal) {
    return this.client.json<ProjectShell>(projectShellsPath, { method: 'POST', body, signal });
  }

  renameProjectShell(shellId: string, name: string, signal?: AbortSignal) {
    return this.client.json<ProjectShell>(`${projectShellsPath}/${encodeURIComponent(shellId)}`, { method: 'PATCH', body: { name }, signal });
  }

  reorientProjectShell(shellId: string, splitDirection: NonNullable<ProjectShell['splitDirection']>) {
    return this.client.json<ProjectShell>(`${projectShellsPath}/${encodeURIComponent(shellId)}`, { method: 'PATCH', body: { splitDirection } });
  }

  async dismissProjectShell(shellId: string) {
    try {
      await this.client.json<void>(`${projectShellsPath}/${encodeURIComponent(shellId)}`, { method: 'DELETE' });
    } finally {
      for (const refresh of this.projectShellWatchers.values()) refresh();
    }
  }

  async stopProjectShell(shellId: string, runId: string) {
    try {
      await this.client.json<void>(projectShellRunPath(shellId, runId), { method: 'DELETE' });
    } finally {
      for (const refresh of this.projectShellWatchers.values()) refresh();
    }
  }

  openProjectShell(shellId: string, runId: string, after: number, handlers: ProjectShellHandlers): ProjectShellStream {
    const Socket = this.o.WebSocket ?? (globalThis.WebSocket as unknown as WebSocketCtor | undefined);
    if (!Socket) throw new BackendError(this.t('This browser has no WebSocket', '此浏览器不支持 WebSocket'), 0);
    const inner = new HttpProjectShellStream(this.client, {
      ...handlers,
      onState: (state, detail, opts) => {
        if (state !== 'connecting') this.streams.delete(stream);
        handlers.onState(state, detail, opts);
      },
    }, Socket, projectShellRunPath(shellId, runId), after);
    const stream: ProjectShellStream = {
      send: data => inner.send(data),
      ack: seq => inner.ack(seq),
      resize: (cols, rows) => inner.resize(cols, rows),
      redraw: () => inner.redraw(),
      take: () => inner.take(),
      close: () => { this.streams.delete(stream); inner.close(); },
    };
    this.streams.add(stream);
    return stream;
  }

  // ---------- configuration ----------
  models(opts: ModelContext & { provider: Provider; refresh?: boolean }) {
    const q = new URLSearchParams();
    if (opts.sessionId) q.set('sessionId', opts.sessionId);
    else {
      if (opts.profileId !== undefined) q.set('profileId', opts.profileId);
      if (opts.cwd) q.set('cwd', opts.cwd);
      if (opts.mode) q.set('mode', opts.mode);
    }
    if (opts.refresh) q.set('refresh', '1');
    return this.get<ModelList>(providerQuery(withQuery('/api/models', q.toString()), opts.provider));
  }

  profiles() { return this.get<ProfileCatalog>('/api/profiles'); }

  async supplierSwitchWarning() {
    try {
      const reply = await this.get<{ enabled: boolean }>(SUPPLIER_SWITCH_WARNING, AbortSignal.timeout(5_000));
      return typeof reply?.enabled === 'boolean' ? reply.enabled : undefined;
    } catch (e) {
      if (e instanceof SyntaxError || e instanceof BackendError && [404, 405, 501].includes(e.status)) return undefined;
      throw e;
    }
  }

  setSupplierSwitchWarning(enabled: boolean) {
    return this.client.json<void>(SUPPLIER_SWITCH_WARNING, {
      method: 'PUT', body: { enabled }, signal: AbortSignal.timeout(5_000),
    });
  }

  async setDefaultProfile(app: Provider, profileId: string) {
    await this.call('PUT', '/api/profiles/default', { app, profileId });
  }

  preferences(provider: Provider) { return this.get<Preferences>(providerQuery('/api/preferences', provider)); }

  savePreferences(provider: Provider, p: Preferences & { confirmDangerous?: boolean }) {
    const { permissionMode, model, effort, revision, confirmDangerous } = p;
    return this.call<Preferences>('PUT', providerQuery('/api/preferences', provider), defined({ permissionMode, model, effort, revision, confirmDangerous }));
  }

  async claudeSettings(): Promise<ClaudeSettings> {
    return withPath(await this.get<ClaudeSettings>('/api/claude/settings'));
  }

  async statusline(): Promise<StatuslineSettings | null> {
    try {
      const v = await this.get<StatuslineSettings>('/api/statusline');
      // Older hosts can return their HTML shell or an older response shape.
      return v && typeof v.installed === 'boolean' && typeof v.revision === 'string' ? v : null;
    } catch (e) {
      if (e instanceof SyntaxError) return null;
      if (e instanceof BackendError && [404, 405, 501].includes(e.status)) return null;
      throw e;
    }
  }

  async saveStatusline(v: { style: StatuslineStyle; revision: string; options?: StatuslineOptions }): Promise<StatuslineSettings> {
    return this.call('PUT', '/api/statusline', defined({ style: v.style, revision: v.revision, options: v.options }));
  }

  async removeStatusline(v: { revision: string }): Promise<StatuslineSettings> {
    return this.call('DELETE', '/api/statusline', { revision: v.revision });
  }

  async saveClaudeSettings(v: Omit<ClaudeSettings, 'path'> & { confirmDangerous?: boolean }): Promise<ClaudeSettings> {
    const { model, effortLevel, permissionMode, revision, confirmDangerous, document, editDocument } = v;
    return withPath(await this.call<ClaudeSettings>('PUT', '/api/claude/settings', defined({ model, effortLevel, permissionMode, revision, confirmDangerous, document, editDocument })));
  }

  async hostSettings(): Promise<HostSettings | undefined> {
    try {
      const v = await this.get<HostSettings>('/api/host-settings');
      return v?.proxy ? v : undefined;
    } catch (e) {
      if (e instanceof SyntaxError || e instanceof BackendError && [404, 405, 501].includes(e.status)) return undefined;
      throw e;
    }
  }
  saveHostSettings(v: HostSettingsWrite) { return this.call<HostSettings>('PUT', '/api/host-settings', defined({ ...v })); }
  restartHost(when: 'idle' | 'now', busy: string[]) { return this.call<HostRestartResult>('POST', '/api/host-settings/restart', { when, busy }); }
  async testHostProxy(v: HostProxy) { return (await this.call<{ results: ProxyTestResult[] }>('POST', '/api/host-settings/proxy-test', v)).results; }

  async setEngineHidden(engine: Provider, hidden: boolean) { return (await this.call<{ hidden: Provider[] }>('PUT', '/api/settings/engines', { engine, hidden })).hidden; }

  async uploadLimit(): Promise<UploadLimit | undefined> {
    try {
      const limit = await this.get<UploadLimit>(UPLOAD_LIMIT, AbortSignal.timeout(5_000));
      return Number.isInteger(limit?.limitMiB) && Number.isInteger(limit?.maxMiB) && limit.limitMiB >= 1 && limit.limitMiB <= limit.maxMiB ? limit : undefined;
    } catch (e) {
      if (e instanceof SyntaxError || e instanceof BackendError && [404, 405, 501].includes(e.status)) return undefined;
      throw e;
    }
  }

  setUploadLimit(limitMiB: number) {
    return this.client.json<UploadLimit>(UPLOAD_LIMIT, { method: 'PUT', body: { limitMiB }, signal: AbortSignal.timeout(5_000) });
  }

  async imageStorage(): Promise<ImageStorage | undefined> {
    try {
      const usage = await this.get<ImageStorage>(IMAGE_STORAGE, AbortSignal.timeout(30_000));
      return Number.isInteger(usage?.limitMiB) && Number.isInteger(usage?.bytes) ? usage : undefined;
    } catch (e) {
      if (e instanceof SyntaxError || e instanceof BackendError && [404, 405, 501].includes(e.status)) return undefined;
      throw e;
    }
  }

  setImageStorageLimit(limitMiB: number) {
    return this.client.json<ImageStorage>(IMAGE_STORAGE, { method: 'PUT', body: { limitMiB }, signal: AbortSignal.timeout(60_000) });
  }

  cleanImages(olderThanDays: number) {
    return this.client.json<ImageStorage>(`${IMAGE_STORAGE}/clean`, { method: 'POST', body: { olderThanDays }, signal: AbortSignal.timeout(60_000) });
  }

  // ---------- voice input ----------
  voiceStatus() { return this.client.json<VoiceStatus>('/api/voice', { signal: AbortSignal.timeout(10_000) }); }
  saveVoiceSettings(v: VoiceSettingsWrite) { return this.client.json<VoiceStatus>('/api/voice/settings', { method: 'PUT', body: v, signal: AbortSignal.timeout(10_000) }); }
  async installVoice(tier: VoiceTier) { await this.client.json(`/api/voice/install/${enc(tier)}`, { method: 'POST' }); }
  async cancelVoiceInstall() { await this.client.raw('/api/voice/install', { method: 'DELETE' }); }
  removeVoiceModel(tier: VoiceTier) { return this.client.json<VoiceStatus>(`/api/voice/models/${enc(tier)}`, { method: 'DELETE' }); }
  async warmVoice() { await this.client.raw('/api/voice/warm', { method: 'POST' }).catch(() => {}); }
  async releaseVoice() { await this.client.raw('/api/voice/release', { method: 'POST' }); }
  async transcribeVoice(wav: Blob, signal?: AbortSignal) {
    const response = await this.client.raw('/api/voice/transcribe', { method: 'POST', blobBody: wav, signal });
    return await response.json() as VoiceTranscript;
  }
  openVoiceStream(handlers: VoiceStreamHandlers) {
    const Socket = this.o.WebSocket ?? (globalThis.WebSocket as unknown as WebSocketCtor | undefined);
    if (!Socket) throw new BackendError(this.t('This browser has no WebSocket', '此浏览器不支持 WebSocket'), 0);
    return openVoiceStream(this.client, Socket, handlers);
  }
  polishVoice(text: string, signal?: AbortSignal) {
    return this.client.json<{ text: string; ms: number }>('/api/voice/polish', { method: 'POST', body: { text }, signal: signal ?? AbortSignal.timeout(70_000) });
  }

  async identity() { return withIdentity(await this.get<HostIdentity>('/api/identity')); }

  async saveIdentity(v: { name: string; color: string; icon: string }) {
    return withIdentity(await this.call<HostIdentity>('PUT', '/api/identity', { name: v.name, color: v.color, icon: v.icon }));
  }

  async oauthProfiles() {
    const r = await this.get<{ profiles?: { id: string; name: string; notes?: string; baseUrl?: string }[] }>('/api/profiles/oauth');
    return (r?.profiles ?? []).map(p => ({ id: p.id, name: p.name, notes: p.notes, ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}) }));
  }
  async profileUsage(provider: Provider): Promise<ProfileUsageReply | null> {
    if (provider !== 'claude') return null;
    try {
      const value = await this.get<ProfileUsageReply>('/api/profiles/usage?app=claude');
      return value && value.profiles && typeof value.profiles === 'object' && !Array.isArray(value.profiles) ? value : null;
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof BackendError && [404, 405, 501].includes(error.status)) return null;
      throw error;
    }
  }
  // The list names entries "oauth:<id>"; the paths take the bare id.
  private oauthPath(id: string) { return `/api/profiles/oauth/${enc(id.replace(/^oauth:/, ''))}`; }
  async addOAuthProfile(name: string, token: string, notes?: string, baseUrl?: string) { await this.call('POST', '/api/profiles/oauth', defined({ name, token, notes, baseUrl })); }
  async editOAuthProfile(id: string, patch: { name: string; token?: string; notes?: string; baseUrl?: string }) { await this.call('PATCH', this.oauthPath(id), defined({ name: patch.name, token: patch.token, notes: patch.notes, baseUrl: patch.baseUrl })); }
  async removeOAuthProfile(id: string) { await this.call('DELETE', this.oauthPath(id)); }

  readonly codexAccounts: CodexAccountsAPI = {
    list: async signal => (await this.get<{ profiles: CodexAccount[] | null }>(CODEX_ACCOUNTS, signal)).profiles ?? [],
    begin: name => this.call('POST', `${CODEX_ACCOUNTS}/login`, { name }),
    watch: (id, onChange, onError) => {
      const controller = new AbortController();
      const watcher = poll(async () => {
        const value = await this.get<CodexAccountLoginStatus>(`${CODEX_ACCOUNTS}/login/${enc(id)}`, controller.signal);
        if (controller.signal.aborted) return;
        if (value.status !== 'pending') stop();
        onChange(value);
      }, 2500, { pauseHidden: true, onError });
      const stop = () => {
        controller.abort();
        watcher.stop();
        this.codexLoginWatchers.delete(stop);
      };
      this.codexLoginWatchers.add(stop);
      return stop;
    },
    cancel: id => this.call('DELETE', `${CODEX_ACCOUNTS}/login/${enc(id)}`),
    rename: (id, name) => this.call('PATCH', `${CODEX_ACCOUNTS}/${enc(id)}`, { name }),
    remove: id => this.call('DELETE', `${CODEX_ACCOUNTS}/${enc(id)}`),
  };

  // ---------- usage and status ----------
  watchUsage(opts: { provider: Provider; sessionId?: string }, onChange: (u: UsageReply) => void): Unsubscribe {
    const path = providerQuery(opts.sessionId ? `/api/usage?sessionId=${enc(opts.sessionId)}` : '/api/usage', opts.provider);
    let closed = false;
    let last: UsageReply | undefined;
    let shown: UsageReply | undefined;
    const deliver = (u: UsageReply) => { if (!closed && u !== shown) { shown = u; onChange(u); } };
    const poller = poll(async () => {
      let usage: UsageReply;
      try {
        usage = await this.get<UsageReply>(path);
      } catch (e) {
        if (closed) return;
        // Keep showing the last reading, marked out of date.
        deliver({ ...(last ?? { available: true }), stale: true, error: 'request-failed' });
        throw e;
      }
      if (closed) return;
      last = usage;
      deliver(usage);
    }, this.intervals.usage, { pauseHidden: true });
    this.usagePollers.add(poller);
    return () => { closed = true; poller.stop(); this.usagePollers.delete(poller); };
  }

  usageHistory(hours: number) { return this.get<UsageHistory>(`/api/usage/history?hours=${hours}`); }

  watchUsageMonitor(onChange: (v: UsageMonitor) => void, onError: (e: unknown) => void): Unsubscribe {
    let live = true;
    const p = poll(async () => {
      const v = await this.get<UsageMonitor>('/api/usage/monitor');
      if (live) onChange(v);
    }, 30_000, { pauseHidden: true, onError });
    this.usagePollers.add(p);
    return () => { live = false; p.stop(); this.usagePollers.delete(p); };
  }
  refreshUsageMonitor() { return this.client.json<UsageMonitor>('/api/usage/monitor/refresh', { method: 'POST' }); }
  usageMonitor() { return this.get<UsageMonitor>('/api/usage/monitor'); }
  saveUsageMonitor(patch: Partial<UsageQuery>) { return this.client.json<UsageMonitor>('/api/usage/monitor/settings', { method: 'PUT', body: patch }); }
  monitorHistory(account: string, hours: number) { return this.get<MonitorHistory>(`/api/usage/monitor/history?account=${enc(account)}&hours=${hours}`); }

  status() { return this.get<HostStatus>('/api/status'); }

  statusSummary() { return this.get<HostStatus>('/api/status/summary'); }
}

function asBackendError(e: unknown): BackendError {
  return e instanceof BackendError ? e : new BackendError(e instanceof Error ? e.message : String(e), 0);
}

function abortError() {
  return typeof DOMException !== 'undefined' ? new DOMException('Upload cancelled', 'AbortError') : Object.assign(new Error('Upload cancelled'), { name: 'AbortError' });
}

function revoke(url: string) { if (url.startsWith('blob:')) URL.revokeObjectURL(url); }

/** path is left out when the host does not know it. */
function withPath(v: ClaudeSettings): ClaudeSettings { return { ...v, path: v.path ?? '' }; }

/** Unset name, colour and icon are left out of the host's reply. */
function withIdentity(v: HostIdentity): HostIdentity {
  return { ...v, name: v.name ?? '', color: v.color ?? '', icon: v.icon ?? '', palette: v.palette ?? [] };
}
