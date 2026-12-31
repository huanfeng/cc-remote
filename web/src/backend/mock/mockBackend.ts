// An in-memory host. It behaves like the real one closely enough to design
// against: replies stream in as assistant_delta events, tools run and finish,
// approvals unblock the turn, queued messages are delivered after it, and the
// terminal is a small fake TUI that echoes and answers.
import { nanoid } from 'nanoid';
import { BackendError, type Backend, type ClaudeSettings, type StatuslineOptions, type StatuslineSettings, type StatuslineStyle, type TranscriptUpdate, type Unsubscribe, type UploadOptions } from '../backend';
import type { HostProxy, HostSettings, HostSettingsWrite, HostRestartResult, ProxyTestResult, UsageQuery, UsageMonitor,
  Attachment, FileContent, ModelContext, NewSessionRequest, PendingRequest, Preferences, Provider, RequestAnswer, SendRequest,
  HostDirectoryListing, HostFileListing, ProjectFileListing, ProjectTextFile, ProjectGitChanges, ProjectGitDiff, ProjectGitStage, ProjectShell, ProjectShellStream,
  Session, SessionEvent, SessionForkReply, SessionForkRequest, SessionPatch, TerminalHandlers, TerminalStream, UsageReply, ProfileUsageReply,
  MessageSearchQuery, MessageSearchHit, VoiceSettingsWrite, VoiceStatus, VoiceStream, VoiceStreamHandlers, VoiceTier,
} from '../types';
import * as fx from './fixtures';
import { dangerousPermission } from '@/domain/providers';
import { t } from '@/lib/i18n';
import { basename, dirname, hostDirectoryParent, projectRelativeFile } from '@/domain/filePaths';
import type { SupplierConfigs, SupplierConfigWrite } from '../supplierConfig';

const clone = <T,>(v: T): T => structuredClone(v);
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const latency = () => wait(120 + Math.random() * 180);
const now = () => new Date().toISOString();
const earlierMessages: SessionEvent[] = [
  { seq: 1, kind: 'user', text: '（更早的消息）先确认一下 ConPTY 在 Windows 10 上的可用性。', createdAt: fx.ago(30 * 60) },
  { seq: 2, kind: 'assistant', text: 'ConPTY 需要 Windows 10 1809 及以上，cc-remote 启动时会检测版本。', createdAt: fx.ago(30 * 60 - 1) },
];
const nativeMessages: SessionEvent[] = [
  { seq: 1, kind: 'user', text: '（原生历史）这是一段只读记录。', createdAt: fx.ago(300) },
  { seq: 2, kind: 'assistant', text: '原生历史会话只能查看；可以**以终端会话继续**，或**导入为托管会话**。', createdAt: fx.ago(299) },
];

function withBranchAnchor(event: SessionEvent): SessionEvent {
  if ((event.kind !== 'user' && event.kind !== 'assistant') || event.payload?.steer) return event;
  return { ...event, branchable: true, editableInBranch: event.kind === 'user', branchAnchor: `mock:${event.seq}:${event.createdAt}` };
}

type Watcher = (u: TranscriptUpdate) => void;

const SETTING_KEYS = [['model', 'model'], ['effort', 'effort'], ['permissionMode', 'permission-mode']] as const;

export class MockBackend implements Backend {
  readonly kind = 'mock' as const;
  private sessions: Session[] = clone(fx.sessions).map(s => ({ ...s, canFork: s.mode !== 'terminal' || s.provider !== 'codex' }));
  private events: Record<string, SessionEvent[]> = Object.fromEntries(Object.entries(clone(fx.transcripts)).map(([id, events]) => [id, events.map(withBranchAnchor)]));
  private forked = new Map<string, SessionForkReply>();
  private requests: PendingRequest[] = clone(fx.requests);
  private listWatchers = new Set<(s: Session[]) => void>();
  private watchers = new Map<string, Set<Watcher>>();
  private prefs: Record<Provider, Preferences> = {
    claude: { provider: 'claude', permissionMode: 'default', model: '', effort: '', revision: 'r1' },
    codex: { provider: 'codex', permissionMode: 'workspace-write', model: '', effort: '', revision: 'r1' },
    agy: { provider: 'agy', permissionMode: 'default', model: '', effort: '', revision: 'r1' },
  };
  private oauth: { id: string; name: string; notes?: string; baseUrl?: string }[] = [{ id: 'oauth:demo', name: 'demo', notes: '' }];
  private suppliers: SupplierConfigs = { revision: 'mock', ccSwitchHidden: false, profiles: [], capabilities: { advanced: true, modelNames: true, ccSwitchImport: true } };
  private identityValue = {
    name: 'Demo 工作站', color: '#3b82f6', icon: 'laptop', shownName: 'Demo 工作站', shownColor: '#3b82f6',
    defaultName: 'DEMO-PC', defaultColor: 'c0',
    palette: ['#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#14b8a6', '#64748b'].map((hex, i) => ({ key: `c${i}`, hex })),
  };

  constructor() {
    // s1 is mid-turn: its test run finishes shortly after the page opens.
    setTimeout(() => this.finishS1(), 6000);
  }

  // ---------- plumbing ----------
  private session(id: string): Session {
    const s = this.sessions.find(x => x.id === id);
    if (!s) throw new BackendError(`session ${id} not found`, 404);
    return s;
  }
  private nextSeq(id: string) { return (this.events[id]?.at(-1)?.seq ?? 0) + 1; }
  private emitList() { const list = clone(this.sessions); for (const w of this.listWatchers) w(list); }
  private emit(id: string, events: SessionEvent[], reset = false) {
    const ws = this.watchers.get(id);
    if (!ws?.size) return;
    const u: TranscriptUpdate = {
      session: clone(this.session(id)), events: clone(events), reset, hasMore: false,
      requests: clone(this.requests.filter(r => r.sessionId === id && r.status === 'pending')),
    };
    for (const w of ws) w(u);
  }
  private append(id: string, kind: string, fields: Partial<SessionEvent> = {}): SessionEvent {
    const event = withBranchAnchor({ seq: this.nextSeq(id), kind, createdAt: now(), ...fields });
    (this.events[id] ??= []).push(event);
    const s = this.session(id);
    s.updatedAt = event.createdAt;
    if (kind === 'user' || kind === 'assistant') s.lastConversationAt = event.createdAt;
    this.emit(id, [event]);
    return event;
  }
  private setStatus(id: string, status: Session['status'], activity?: string) {
    const s = this.session(id);
    if (status === 'completed' && s.status !== 'completed') {
      s.completedAt = now();
      s.completionEventSeq = this.events[id]?.at(-1)?.seq ?? 0;
    }
    s.status = status;
    if (s.live) s.live.activity = activity;
    this.emitList();
    this.emit(id, []);
  }

  /** Streams a reply in chunks, as the host does with assistant_delta. */
  private async stream(id: string, text: string) {
    const parts = text.match(/[\s\S]{1,6}/g) ?? [];
    let acc = '';
    for (const p of parts) {
      acc += p;
      this.append(id, 'assistant_delta', { text: p });
      await wait(35);
    }
    this.append(id, 'assistant', { text: acc });
  }

  private async runTurn(id: string, prompt: string) {
    const s = this.session(id);
    this.setStatus(id, 'running', '正在思考…');
    await wait(900);
    if (/测试|test|构建|build/i.test(prompt)) {
      const tid = nanoid(6);
      this.setStatus(id, 'running', '正在运行 Bash');
      this.append(id, 'tool', { payload: { type: 'tool_use', id: tid, name: 'Bash', input: { command: 'pnpm test', description: '运行测试' } } });
      await wait(2200);
      this.append(id, 'tool_result', { payload: { tool_use_id: tid, content: '# tests 54\n# pass 54\n# fail 0', is_error: false } });
    } else {
      const tid = nanoid(6);
      this.append(id, 'tool', { payload: { type: 'tool_use', id: tid, name: 'Grep', input: { pattern: prompt.slice(0, 12) || 'TODO', path: '.' } } });
      await wait(700);
      this.append(id, 'tool_result', { payload: { tool_use_id: tid, content: 'src/App.tsx:12\nsrc/lib/i18n.ts:4', is_error: false } });
    }
    await this.stream(id, `收到：「${prompt.slice(0, 40)}」。这是模拟后端的回复，用来检查**流式渲染**、\`行内代码\`和列表：\n\n- 第一点\n- 第二点\n\n完成。`);
    if (s.live) { s.live.costUSD += 0.12; s.live.contextTokens += 3200; s.live.contextPercent = Math.min(100, s.live.contextTokens / (s.live.contextSize || 200000) * 100); }
    this.setStatus(id, 'completed');
    // Deliver what was queued during the turn.
    const next = s.queued?.shift();
    if (next) { this.emitList(); this.append(id, 'user', { text: next.text }); void this.runTurn(id, next.text); }
  }

  private async finishS1() {
    if (this.session('s1').status !== 'running') return;
    this.append('s1', 'tool_result', { payload: { tool_use_id: 't7', content: '✓ typecheck\n# tests 6\n# pass 6\n# fail 0', is_error: false } });
    await this.stream('s1', '类型检查和用量测试都通过了。改动要点：\n\n1. 页面隐藏时轮询间隔放宽到 5 分钟；\n2. 下一次成功读取会清除 `stale` 标记。');
    this.setStatus('s1', 'completed');
    const next = this.session('s1').queued?.shift();
    if (next) { this.emitList(); this.append('s1', 'user', { text: next.text }); void this.runTurn('s1', next.text); }
  }

  // ---------- Backend ----------
  // ?missing=codex,agy marks those as not installed.
  private missingEngines = new URLSearchParams(location.search).get('missing')?.split(',') ?? [];
  private hiddenEngines: Provider[] = [];
  async info() {
    await latency();
    const has = (p: Provider) => !this.missingEngines.includes(p);
    return { ...clone(fx.hostInfo), claudeAvailable: has('claude'), codexAvailable: has('codex'), agyAvailable: has('agy'), hiddenEngines: [...this.hiddenEngines] };
  }
  async setEngineHidden(engine: Provider, hidden: boolean) {
    await latency();
    this.hiddenEngines = [...this.hiddenEngines.filter(p => p !== engine), ...(hidden ? [engine] : [])];
    return [...this.hiddenEngines];
  }

  watchSessions(onChange: (s: Session[]) => void): Unsubscribe {
    this.listWatchers.add(onChange);
    queueMicrotask(() => onChange(clone(this.sessions)));
    return () => this.listWatchers.delete(onChange);
  }

  async createSession(body: NewSessionRequest): Promise<Session> {
    await latency();
    if (body.mode === 'terminal' && body.provider !== 'codex' && !body.trustFolder) {
      throw new BackendError('该文件夹尚未被 Claude Code 信任，请勾选「信任此文件夹」。', 428, 'trust-required');
    }
    const id = nanoid(8);
    const s: Session = {
      id, provider: body.provider ?? 'claude', title: body.title || body.cwd.split(/[\\/]/).filter(Boolean).pop() || '新会话',
      cwd: body.cwd, status: 'idle', mode: body.mode ?? 'managed', online: true, createdAt: now(), updatedAt: now(),
      canFork: body.mode !== 'terminal' || body.provider !== 'codex',
      permissionMode: body.permissionMode, model: body.model, effort: body.effort,
      live: { costUSD: 0, durationMs: 0, contextTokens: 0, contextSize: 200_000, contextPercent: 0 },
    };
    this.sessions.unshift(s);
    this.events[id] = [];
    this.emitList();
    return clone(s);
  }

  async forkSession(id: string, body: SessionForkRequest, native?: Provider) {
    await latency();
    const key = `${native ?? 'managed'}:${id}:${body.requestId}`;
    const prior = this.forked.get(key);
    if (prior) return clone(prior);
    const source = native ? [...fx.nativeClaude, ...fx.nativeCodex].find(s => s.id === id) : this.session(id);
    if (!source) throw new BackendError('Conversation not found', 404);
    const history = native ? nativeMessages.map(withBranchAnchor) : this.history(id);
    const index = body.anchorSeq === undefined ? history.length : history.findIndex(e => e.seq === body.anchorSeq && e.branchAnchor === body.anchorToken);
    if (index < 0 || (body.before && history[index]?.kind !== 'user')) throw new BackendError('This message cannot be used as a branch point', 409);
    const selected = (body.attachmentIds ?? []).map(a => this.uploads.get(a));
    const attachments = selected.map(a => {
      if (!a) throw new BackendError('Attachment not found', 404);
      return { ...a, id: nanoid(8) };
    });
    const session = await this.createSession({ provider: native ?? source.provider, title: source.title, cwd: source.cwd });
    this.events[session.id] = clone(history.slice(0, body.anchorSeq === undefined || body.before ? index : index + 1));
    for (const a of attachments) this.uploads.set(a.id, a);
    const reply = { session, attachments, attachmentIds: attachments.map(a => a.id) };
    this.forked.set(key, reply);
    return clone(reply);
  }

  private history(id: string) {
    return id === 's5' ? [...earlierMessages.map(withBranchAnchor), ...(this.events[id] ?? [])] : this.events[id] ?? [];
  }

  async patchSession(id: string, patch: SessionPatch) {
    await latency();
    const s = this.session(id);
    const { title, archived, pinned, skipRunningTerminal, ...settings } = patch;
    if (archived && skipRunningTerminal && s.mode === 'terminal' && s.online) {
      throw new BackendError(t('This session still has an open terminal.', '此会话的终端仍在运行。'), 409);
    }
    const name = title?.trim();
    if (name !== undefined && (!name || new TextEncoder().encode(name).length > 300)) {
      throw new BackendError(t('Session name must contain between 1 and 300 UTF-8 bytes', '会话名称不能为空，且不能超过 300 个 UTF-8 字节'), 400);
    }
    if (archived && (pinned ?? s.pinned)) {
      throw new BackendError(t('Unpin this session before archiving it.', '请先取消置顶，再归档此会话。'), 409);
    }
    if (archived && (s.status === 'running' || s.status === 'waiting' || (s.activeTasks ?? 0) > 0)) {
      throw new BackendError(t('Wait for the session to finish before archiving it', '请等待会话完成后再归档'), 409);
    }
    if (archived && s.mode === 'terminal') s.online = false;
    const changed = SETTING_KEYS.filter(([key]) => settings[key] !== undefined && (settings[key] || '') !== (s[key] || ''))
      .map(([key, setting]) => ({ name: setting, from: s[key] || '', to: settings[key] || '' }));
    Object.assign(s, { ...settings, ...(name !== undefined ? { title: name } : {}), confirmDangerous: undefined });
    for (const setting of changed) this.append(id, 'setting', { payload: { setting } });
    if (pinned !== undefined) s.pinned = pinned;
    if (pinned) s.archived = false;
    else if (archived !== undefined) s.archived = archived;
    this.emitList(); this.emit(id, []);
    return clone(s);
  }
  async deleteSession(id: string, opts?: { stop?: boolean }) {
    await latency();
    if (this.session(id).status === 'running' && !opts?.stop) throw new BackendError('会话正在运行，请先停止。', 409);
    this.sessions = this.sessions.filter(s => s.id !== id);
    delete this.events[id];
    this.emitList();
  }
  async stop(id: string) { await latency(); this.append(id, 'error', { text: '已被用户中断' }); this.setStatus(id, 'interrupted'); }
  async exit(id: string) { await latency(); this.session(id).online = false; this.setStatus(id, 'idle'); }
  async switchProfile(id: string, profileId: string, force?: boolean) {
    await latency();
    const s = this.session(id);
    if ((s.status === 'running' || (s.activeTasks ?? 0) > 0) && !force) throw new BackendError('会话正在运行，需要确认后中断。', 409);
    s.profileId = profileId; s.profileName = fx.profiles.profiles.find(p => p.id === profileId)?.name;
    this.emitList(); return clone(s);
  }

  async switchMode(id: string, mode: 'managed' | 'terminal') {
    await latency();
    const s = this.session(id);
    if (s.status === 'running') throw new BackendError('会话正在运行，请先停止。', 409);
    s.mode = mode;
    this.emitList(); return clone(s);
  }

  async convertSession(id: string, body: { provider: Provider; rounds?: number }) {
    await latency();
    const src = this.session(id);
    if (src.provider === body.provider) throw new BackendError('会话已经是该引擎。', 400);
    return this.createSession({ title: `${src.title}（转自 ${src.provider ?? 'claude'}）`, cwd: src.cwd ?? '', provider: body.provider });
  }

  watchTranscript(id: string, onUpdate: Watcher, opts?: { native?: Provider }): Unsubscribe {
    if (opts?.native) {
      const native = [...fx.nativeClaude, ...fx.nativeCodex].find(n => n.id === id);
      const session: Session = { id, title: native?.title ?? id, cwd: native?.cwd ?? '', provider: opts.native, updatedAt: native?.updatedAt ?? now(), canFork: !!native };
      setTimeout(() => onUpdate({ session, events: clone(nativeMessages.map(withBranchAnchor)), hasMore: false, requests: [] }), 150);
      return () => {};
    }
    let set = this.watchers.get(id);
    if (!set) this.watchers.set(id, (set = new Set()));
    set.add(onUpdate);
    setTimeout(() => {
      onUpdate({
        session: clone(this.session(id)), events: clone(this.events[id] ?? []), reset: true, hasMore: id === 's5',
        requests: clone(this.requests.filter(r => r.sessionId === id && r.status === 'pending')),
      });
    }, 180);
    return () => { set!.delete(onUpdate); };
  }

  async loadOlder(id: string, beforeSeq: number) {
    await wait(500);
    const events = id === 's5' ? earlierMessages.filter(event => event.seq < beforeSeq).map(withBranchAnchor) : [];
    return { events, hasMore: false };
  }

  private searchableMessages(id: string, native?: Provider) {
    if (native) return nativeMessages;
    return [...(id === 's5' ? earlierMessages : []), ...(this.events[id] ?? [])]
      .filter(event => (event.kind === 'user' || event.kind === 'assistant') && event.text);
  }

  async searchMessages(query: MessageSearchQuery, signal?: AbortSignal) {
    await latency();
    signal?.throwIfAborted();
    const hits: MessageSearchHit[] = [];
    const phrase = query.q.trim();
    if (!phrase) return { hits };
    const pattern = new RegExp(phrase.replace(/[$.*+?^{}()|[\]\\]/g, '\\$&'), 'iu');
    const sources = [
      ...this.sessions.map(session => ({ ...session, provider: session.provider ?? 'claude' as const, native: undefined })),
      ...fx.nativeClaude.map(session => ({ ...session, provider: 'claude' as const, native: 'claude' as const })),
      ...fx.nativeCodex.map(session => ({ ...session, provider: 'codex' as const, native: 'codex' as const })),
    ];
    for (const source of sources) {
      if (query.sessionId && (source.id !== query.sessionId || source.native !== query.native)) continue;
      if (query.provider && source.provider !== query.provider || query.cwd && source.cwd !== query.cwd) continue;
      for (const event of this.searchableMessages(source.id, source.native)) {
        if (event.kind !== 'user' && event.kind !== 'assistant') continue;
        if (query.since && Date.parse(event.createdAt) < Date.parse(query.since)) continue;
        const text = event.text ?? '';
        const match = pattern.exec(text);
        if (!match) continue;
        const left = Math.max(0, match.index - 70);
        const right = Math.min(text.length, match.index + match[0].length + 100);
        const matchStart = match.index - left + Number(left > 0);
        hits.push({
          sessionId: source.id, title: source.title, cwd: source.cwd, native: source.native, provider: source.provider,
          kind: event.kind, createdAt: event.createdAt, locator: String(event.seq),
          snippet: (left > 0 ? '…' : '') + text.slice(left, right) + (right < text.length ? '…' : ''),
          matchStart, matchEnd: matchStart + match[0].length,
        });
      }
    }
    hits.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const start = Number(query.before) || 0;
    const end = start + 30;
    return { hits: hits.slice(start, end), next: end < hits.length ? String(end) : undefined };
  }

  async messageContext(hit: MessageSearchHit, signal?: AbortSignal) {
    await latency();
    signal?.throwIfAborted();
    const messages = this.searchableMessages(hit.sessionId, hit.native);
    const position = messages.findIndex(event => String(event.seq) === hit.locator);
    if (position < 0) throw new BackendError('Message not found', 404);
    return { events: clone(messages.slice(Math.max(0, position - 10), position + 11)), matchSeq: messages[position].seq };
  }

  async fullEvent(id: string, seq: number, opts?: { native?: Provider }) {
    await latency();
    const e = (opts?.native ? nativeMessages.map(withBranchAnchor) : this.history(id)).find(x => x.seq === seq);
    if (!e) throw new BackendError('event not found', 404);
    return clone({ ...e, truncated: false });
  }

  async send(id: string, body: SendRequest) {
    await latency();
    const s = this.session(id);
    if (s.status === 'running' || s.status === 'waiting') {
      (s.queued ??= []).push({ id: nanoid(6), text: body.text, editable: true, canSendNow: true, canInterrupt: true, delivery: 'pending' });
      this.emitList(); this.emit(id, []);
      return { status: 'queued' as const };
    }
    const attachments = (body.attachmentIds ?? []).map(a => this.uploads.get(a)).filter(Boolean);
    this.append(id, 'user', { text: body.text, payload: attachments.length ? { attachments } : undefined });
    void this.runTurn(id, body.text);
    return { status: 'running' as const };
  }

  private steered = new Set<string>();
  async steer(id: string, text: string, sendId: string) {
    await latency();
    if (this.steered.has(sendId)) return { status: 'steered', duplicate: true };
    this.steered.add(sendId);
    this.append(id, 'user', { text, payload: { steer: true } });
    return { status: 'steered' };
  }
  async steerStatus(_id: string, sendId: string) {
    await latency();
    return this.steered.has(sendId) ? { status: 'steered' } : { status: 'unknown', delivery: 'unknown' as const };
  }

  async commands() {
    await latency();
    return [
      { name: '/compact', description: '压缩对话上下文', source: 'web' as const },
      { name: '/clear', description: '清空对话', source: 'web' as const },
      { name: '/model', description: '切换模型', source: 'web' as const },
      { name: '/effort', description: '调整推理强度', source: 'web' as const },
      { name: '/status', description: '查看会话状态', source: 'web' as const },
      { name: '/config', description: '打开设置', source: 'web' as const },
      { name: '/resume', description: '恢复其它会话', terminalOnly: true, source: 'web' as const },
      { name: '/goal', description: '设定目标，持续工作直到条件达成', source: 'claude' as const },
      { name: '/review', description: '审查当前改动', source: 'claude' as const },
      { name: '/init', description: '生成 CLAUDE.md', source: 'claude' as const },
      { name: '/doctor', description: '诊断安装问题', terminalOnly: true, source: 'claude' as const },
      { name: '/tdd', description: '测试驱动开发', source: 'skill' as const },
      { name: '/commit-commands:commit', description: '创建 git 提交', source: 'plugin' as const },
    ];
  }

  async runCommand(id: string, command: string) {
    await latency();
    if (command.startsWith('/config')) return { openSettings: true };
    if (command.startsWith('/status')) return { message: `会话 ${id}：${this.session(id).status}` };
    if (command.startsWith('/compact')) {
      this.append(id, 'user', { text: command });
      setTimeout(() => this.append(id, 'compact', { payload: { compact_metadata: { trigger: 'manual', pre_tokens: 96_400, post_tokens: 18_200 } } }), 2500);
      return { sendMessage: false };
    }
    if (/^\/(clear|new|reset)\b/.test(command)) {
      this.append(id, 'compact', { payload: { clear: true } });
      return { message: '已重置上下文，网页历史已保留。' };
    }
    const setting = /^\/(model|effort|permission-mode)\s+(\S+)$/.exec(command.trim());
    if (setting) {
      const key = SETTING_KEYS.find(([, name]) => name === setting[1])![0];
      const s = this.session(id), to = setting[2] === 'inherit' ? '' : setting[2];
      if ((s[key] || '') !== to) this.append(id, 'setting', { payload: { setting: { name: setting[1], from: s[key] || '', to } } });
      s[key] = to;
      return { message: `当前会话已设为：${to || '默认'}，下次发送时生效。` };
    }
    if (/^\/goal\s+clear$/.test(command.trim())) {
      this.append(id, 'user', { text: command });
      this.append(id, 'assistant', { text: 'Goal cleared.', payload: { local_command: { command: 'goal', args: 'clear' } } });
      this.append(id, 'status', { text: 'active_goal', payload: { type: 'system', subtype: 'active_goal', value: null } });
      return { sendMessage: false };
    }
    const goal = /^\/goal\s+(\S[\s\S]*)$/.exec(command.trim());
    if (goal) {
      this.append(id, 'user', { text: command });
      this.append(id, 'assistant', { text: `Goal set: ${goal[1]}`, payload: { local_command: { command: 'goal', args: goal[1] } } });
      void this.runTurn(id, goal[1]);
      return { sendMessage: false };
    }
    this.append(id, 'user', { text: command });
    void this.runTurn(id, command);
    return { sendMessage: false };
  }

  private paths = [
    'web/', 'web/src/', 'web/src/App.tsx', 'web/src/Usage.tsx', 'web/src/TerminalView.tsx', 'web-next/', 'web-next/src/App.tsx',
    'internal/', 'internal/server/server.go', 'internal/server/terminal.go', 'internal/store/store.go', 'docs/architecture.md',
    'docs/redesign-plan.md', 'README.md', 'go.mod',
  ];
  async mentions(_id: string, q: string) {
    await wait(80);
    const needle = q.toLowerCase();
    return this.paths.filter(p => p.toLowerCase().includes(needle)).slice(0, 8);
  }

  private uploads = new Map<string, Attachment>();
  async upload(_id: string, file: File, opts?: UploadOptions): Promise<Attachment> {
    if (file.size > this.uploadLimitMiB * 1024 * 1024) throw new BackendError(`A file cannot be larger than ${this.uploadLimitMiB} MiB`, 400);
    for (const f of [0.25, 0.5, 0.75, 1]) {
      if (opts?.signal?.aborted) throw new DOMException('Upload cancelled', 'AbortError');
      await wait(150);
      opts?.onProgress?.(f);
    }
    const a: Attachment = {
      id: nanoid(8), kind: file.type.startsWith('image/') ? 'image' : 'file', name: file.name, mime: file.type, size: file.size,
      url: URL.createObjectURL(file),
    };
    this.uploads.set(a.id, a);
    return a;
  }

  async assetUrl(url: string) { return url; }

  async editQueued(id: string, mid: string, text: string) {
    await latency();
    const m = this.session(id).queued?.find(q => q.id === mid);
    if (m) m.text = text;
    this.emitList(); this.emit(id, []);
  }
  async removeQueued(id: string, mid: string) {
    await latency();
    const s = this.session(id);
    s.queued = s.queued?.filter(q => q.id !== mid);
    this.emitList(); this.emit(id, []);
  }
  async sendQueuedNow(id: string, mid: string) {
    await latency();
    const s = this.session(id);
    const m = s.queued?.find(q => q.id === mid);
    if (!m) return;
    s.queued = s.queued?.filter(q => q.id !== mid);
    this.append(id, 'user', { text: m.text, payload: { steer: true } });
    this.emitList();
  }
  async interruptQueued(id: string, mid: string) {
    await latency();
    const s = this.session(id);
    const m = s.queued?.find(q => q.id === mid);
    if (!m) return;
    s.queued = s.queued?.filter(q => q.id !== mid);
    this.append(id, 'status', { text: 'interrupted' });
    this.append(id, 'user', { text: m.text });
    this.emitList();
  }

  async answer(requestId: string, a: RequestAnswer) {
    await latency();
    const r = this.requests.find(x => x.id === requestId);
    if (!r || r.status !== 'pending') throw new BackendError('该请求已处理', 409);
    r.status = 'resolved';
    const id = r.sessionId!;
    const call = [...(this.events[id] ?? [])].reverse().find(e => e.kind === 'tool' && e.payload?.name === r.toolName);
    const callId = call?.payload?.id;
    this.append(id, 'interaction', { payload: { id: r.id, toolName: r.toolName, outcome: a.decision === 'terminal' ? 'handoff' : 'web', decision: a.decision, answers: a.answers, mode: a.mode } });
    if (a.decision === 'terminal') { this.emit(id, []); return; }
    if (r.kind === 'question' && callId) {
      const text = Object.entries(a.answers ?? {}).map(([q, v]) => `"${q}"="${v}"`).join(', ');
      this.append(id, 'tool_result', { payload: { tool_use_id: callId, content: a.decision === 'allow' ? `User has answered your questions: ${text}. You can now continue with the user's answers in mind.` : a.message || 'User declined to answer.', is_error: a.decision !== 'allow' } });
    } else if (callId) {
      this.append(id, 'tool_result', { payload: { tool_use_id: callId, content: a.decision === 'allow' ? '' : `The user doesn't want to proceed with this tool use. ${a.message ?? ''}`, is_error: a.decision !== 'allow' } });
    }
    if (a.decision === 'allow') void this.continueAfterAnswer(id);
    else this.setStatus(id, 'idle');
  }
  private async continueAfterAnswer(id: string) {
    this.setStatus(id, 'running', '继续执行…');
    await wait(800);
    await this.stream(id, '好的，已按你的选择继续。');
    this.setStatus(id, 'completed');
  }

  async tasks(id: string) { await latency(); return clone(fx.tasks[id] ?? []); }
  async stats(id: string) {
    await latency();
    const s = this.session(id);
    return {
      sessionId: id, turns: 14, results: 14, costUSD: s.live?.costUSD ?? 0, costKnown: s.live?.costUSD != null,
      costReported: s.live?.costUSD != null, inputTokens: 412_000, outputTokens: 38_100,
      cacheReadTokens: 1_820_000, cacheCreationTokens: 96_000, durationMs: s.live?.durationMs ?? 0, toolCalls: 63, errors: 2, lastActivityAt: s.updatedAt,
    };
  }

  async projectFiles(id: string, path: string, signal?: AbortSignal): Promise<ProjectFileListing> {
    this.session(id);
    await latency();
    signal?.throwIfAborted();
    if (!path) return { entries: [
      { name: 'docs', path: 'docs', kind: 'directory' },
      { name: 'src', path: 'src', kind: 'directory' },
      { name: 'README.md', path: 'README.md', kind: 'file' },
      { name: 'release.zip', path: 'release.zip', kind: 'file' },
    ] };
    const name = path === 'docs' ? 'guide.md' : 'index.ts';
    return { entries: [{ name, path: `${path}/${name}`, kind: 'file' }] };
  }

  async hostFiles(id: string, path: string, signal?: AbortSignal): Promise<HostFileListing> {
    const cwd = this.session(id).cwd.replace(/\\/g, '/');
    const normalized = (path || cwd).replace(/\\/g, '/');
    if (!/^(?:[A-Za-z]:)?\//.test(normalized)) {
      throw new BackendError(t('Enter an absolute directory path', '请输入绝对目录路径'), 400);
    }
    const directory = /^(?:[A-Za-z]:)?\/$/.test(normalized) ? normalized : normalized.replace(/\/+$/, '');
    const parent = dirname(directory);
    const prefix = directory.endsWith('/') ? directory : `${directory}/`;
    if (directory === cwd) {
      const { entries } = await this.projectFiles(id, '', signal);
      return { path: directory, parent, entries: entries.map(entry => ({ ...entry, path: prefix + entry.path })) };
    }
    await latency();
    signal?.throwIfAborted();
    const child = cwd.startsWith(prefix) ? cwd.slice(prefix.length).split('/')[0] : 'examples';
    const name = 'host-notes.txt';
    return { path: directory, parent: parent === directory ? undefined : parent, entries: [
      ...(child ? [{ name: basename(child), path: prefix + child, kind: 'directory' as const }] : []),
      { name, path: prefix + name, kind: 'file' },
    ] };
  }

  async createHostDirectory(path: string) {
    await latency();
    return { path: path.replace(/\\/g, '/').replace(/\/+$/, ''), created: true };
  }

  async hostDirectories(path: string, signal?: AbortSignal): Promise<HostDirectoryListing> {
    await latency();
    signal?.throwIfAborted();
    const normalized = (path || fx.hostInfo.cwd).replace(/\\/g, '/');
    const directory = /^(?:[A-Za-z]:)?\/$/.test(normalized) ? normalized : normalized.replace(/\/+$/, '');
    const prefix = directory.endsWith('/') ? directory : directory + '/';
    const names = fx.hostInfo.cwd.startsWith(prefix) ? [fx.hostInfo.cwd.slice(prefix.length).split('/')[0]] : ['docs', 'src'];
    return {
      path: directory, parent: hostDirectoryParent(directory), roots: ['C:/', 'D:/'],
      entries: names.map(name => ({ name, path: prefix + name, kind: 'directory' })),
    };
  }

  async searchProjectFiles(id: string, query: string, signal?: AbortSignal): Promise<ProjectFileListing> {
    this.session(id);
    await latency();
    signal?.throwIfAborted();
    const q = query.trim().toLowerCase();
    return { entries: ['README.md', 'docs/guide.md', 'src/index.ts'].filter(path => path.toLowerCase().includes(q))
      .map(path => ({ path, name: path.split('/').at(-1)!, kind: 'file' })) };
  }

  async projectGitChanges(id: string, signal?: AbortSignal): Promise<ProjectGitChanges> {
    this.session(id);
    await latency();
    signal?.throwIfAborted();
    return { repository: true, entries: [
      { path: 'src/index.ts', stage: 'working', status: 'modified' },
      { path: 'README.md', stage: 'staged', status: 'modified' },
      { path: 'docs/guide.md', stage: 'untracked', status: 'untracked' },
    ] };
  }

  async projectGitDiff(id: string, path: string, stage: ProjectGitStage, signal?: AbortSignal): Promise<ProjectGitDiff> {
    this.session(id);
    await latency();
    signal?.throwIfAborted();
    const body = stage === 'untracked' ? '@@ -0,0 +1,2 @@\n+# Project guide\n+Setup instructions' : '@@ -1,2 +1,2 @@\n-old value\n+new value\n unchanged';
    const from = stage === 'untracked' ? '/dev/null' : `a/${path}`;
    return { text: `diff --git a/${path} b/${path}\n--- ${from}\n+++ b/${path}\n${body}\n` };
  }

  private editedFiles = new Map<string, ProjectTextFile>();

  private projectTextKey(id: string, path: string) {
    const cwd = this.sessions.find(session => session.id === id)?.cwd ?? '';
    return JSON.stringify([cwd || id, projectRelativeFile(cwd, path) ?? path]);
  }

  async readProjectText(id: string, path: string, signal?: AbortSignal): Promise<ProjectTextFile> {
    const file = await this.readFile(id, path);
    signal?.throwIfAborted();
    if (file.text === undefined) throw new BackendError(t('Only UTF-8 text files can be edited', '仅支持编辑 UTF-8 文本文件'), 415);
    return this.editedFiles.get(this.projectTextKey(id, path)) ?? { text: file.text, revision: 'initial' };
  }

  async saveProjectText(id: string, path: string, revision: string, text: string) {
    const current = await this.readProjectText(id, path);
    if (current.revision !== revision) throw new BackendError(t('The file changed on disk.', '磁盘上的文件已变更。'), 409);
    this.editedFiles.set(this.projectTextKey(id, path), { text, revision: nanoid() });
  }

  async createProxyLink(url: string): Promise<{ path: string; expiresAt: string }> {
    await wait(150);
    return { path: `/p/demo/${url.replace(/^https?:\/\//, '')}`, expiresAt: new Date(Date.now() + 12 * 3600_000).toISOString() };
  }

  async readFile(id: string, path: string): Promise<FileContent> {
    await wait(250);
    const edited = this.editedFiles.get(this.projectTextKey(id, path));
    if (edited) return { path, mime: 'text/plain', text: edited.text, size: new TextEncoder().encode(edited.text).length };
    const name = path.split(/[\\/]/).pop() ?? path;
    if (/\.(zip|apk|exe)$/i.test(name)) return { path, mime: '', size: 22_000_000 };
    if (/\.(png|jpe?g|gif|webp|svg)$/i.test(name)) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="100%" height="100%" fill="#e5e7eb"/><text x="50%" y="50%" font-size="28" text-anchor="middle" fill="#6b7280" font-family="sans-serif">${name}</text></svg>`;
      return { path, mime: 'image/svg+xml', size: svg.length, url: `data:image/svg+xml;utf8,${encodeURIComponent(svg)}` };
    }
    if (/\.md$/i.test(name)) return { path, mime: 'text/markdown', size: 900, text: `# ${name}\n\n这是模拟的 Markdown 文件内容。\n\n- 支持**渲染**与源码切换\n- 代码高亮：\n\n\`\`\`go\nfunc main() { fmt.Println("hi") }\n\`\`\`\n` };
    const text = Array.from({ length: 80 }, (_, i) => i === 40 ? `export function useUsage(sessionId?: string) { // line ${i + 1}` : `// ${name} line ${i + 1}`).join('\n');
    return { path, mime: 'text/plain', size: text.length, text };
  }

  async fileLink(_id: string, path: string) {
    await latency();
    const name = path.split(/[\\/]/).pop() ?? path;
    const blob = new Blob([`mock download of ${path}\n`], { type: 'application/octet-stream' });
    return { url: URL.createObjectURL(blob), name, size: blob.size };
  }

  async nativeSessions(provider: Provider) { await latency(); return clone(provider === 'codex' ? fx.nativeCodex : fx.nativeClaude); }
  async importNative(id: string, provider: Provider) {
    const n = [...fx.nativeClaude, ...fx.nativeCodex].find(x => x.id === id);
    return this.createSession({ provider, title: n?.title ?? id, cwd: n?.cwd ?? '' });
  }

  openTerminal(id: string, h: TerminalHandlers): TerminalStream {
    return new FakeTerminal(this.session(id), h);
  }

  async projectShells(): Promise<ProjectShell[]> { return []; }
  watchProjectShells(): Unsubscribe { return () => {}; }
  async startProjectShell(): Promise<ProjectShell> { throw new BackendError('演示宿主未启用项目终端。', 403); }
  async renameProjectShell(): Promise<ProjectShell> { throw new BackendError('演示宿主未启用项目终端。', 403); }
  async reorientProjectShell(): Promise<ProjectShell> { throw new BackendError('演示宿主未启用项目终端。', 403); }
  async stopProjectShell(): Promise<void> { throw new BackendError('演示宿主未启用项目终端。', 403); }
  async dismissProjectShell(): Promise<void> { throw new BackendError('演示宿主未启用项目终端。', 403); }
  openProjectShell(): ProjectShellStream { throw new BackendError('演示宿主未启用项目终端。', 403); }

  async models({ provider, sessionId, profileId }: ModelContext & { provider: Provider }) {
    await latency();
    const list = clone(fx.models[provider]);
    if (!sessionId && profileId === undefined) return list;
    const selected = sessionId ? this.session(sessionId).profileId : profileId || fx.profiles.defaultProfiles[provider];
    const supplier = this.suppliers.profiles.find(p => p.id === selected);
    const prefs = this.prefs[provider];
    return {
      ...list,
      defaultModel: supplier?.model || (!supplier ? prefs.model : '') ||
        (provider === 'claude' ? this.claude.model : list.models.find(m => m.isDefault)?.id),
      defaultPermission: prefs.permissionMode || (provider === 'claude' ? this.claude.permissionMode : undefined),
      aliasModels: supplier?.modelMappings,
    };
  }
  async profiles() { await latency(); const catalog = clone(fx.profiles); catalog.profiles = [...catalog.profiles.filter(p => !this.suppliers.ccSwitchHidden || !p.id.startsWith('ccswitch:')), ...this.suppliers.profiles]; for (const [app, id] of Object.entries(this.defaults) as [Provider, string][]) { catalog.configuredDefaults = { ...catalog.configuredDefaults, [app]: id }; if (id) catalog.defaultProfiles[app] = id; } return catalog; }
  private warnBeforeSupplierSwitch = true;
  async supplierSwitchWarning() { return this.warnBeforeSupplierSwitch; }
  async setSupplierSwitchWarning(enabled: boolean) { this.warnBeforeSupplierSwitch = enabled; }
  async supplierConfigs() { await latency(); return clone(this.suppliers); }
  async setCCSwitchVisibility(hidden: boolean) { await latency(); this.suppliers.ccSwitchHidden = hidden; return clone(this.suppliers); }
  async importCCSwitch(id: string, app: Provider) {
    await latency();
    const source = fx.profiles.profiles.find(p => p.id === id && p.app === app);
    if (!source) throw new BackendError('Supplier not found', 404);
    this.suppliers.profiles.push({ id: `local:${nanoid(4)}`, sourceId: id, app, name: source.name, baseUrl: 'https://example.com', model: '', authType: 'apiKey', hasCredential: true, revision: 'mock' });
    return clone(this.suppliers);
  }
  async saveSupplierConfig(id: string | undefined, value: SupplierConfigWrite) {
    await latency();
    const existing = this.suppliers.profiles.find(p => p.id === id);
    const { credential, ...config } = value;
    const entry = { ...existing, ...config, id: id ?? `local:${nanoid(4)}`, hasCredential: !!credential || !!existing?.hasCredential };
    this.suppliers.profiles = [...this.suppliers.profiles.filter(p => p.id !== id), entry];
    return clone(this.suppliers);
  }
  async removeSupplierConfig(id: string) { await latency(); this.suppliers.profiles = this.suppliers.profiles.filter(p => p.id !== id); return clone(this.suppliers); }
  private defaults: Partial<Record<Provider, string>> = {};
  async setDefaultProfile(app: Provider, id: string) { await latency(); this.defaults[app] = id; }
  async preferences(provider: Provider) { await latency(); return clone(this.prefs[provider]); }
  async savePreferences(provider: Provider, p: Preferences & { confirmDangerous?: boolean }) {
    await latency();
    if (p.revision !== this.prefs[provider].revision) throw new BackendError('默认值已在别处修改，请刷新后重试。', 409);
    // Like the host: a dangerous mode is refused unless the request confirms it.
    if (dangerousPermission(p.permissionMode, provider) && !p.confirmDangerous) throw new BackendError('危险权限模式需要确认。', 400, 'confirm-dangerous');
    this.prefs[provider] = { ...p, revision: `r${Number(p.revision.slice(1)) + 1}`, confirmDangerous: undefined } as Preferences;
    return clone(this.prefs[provider]);
  }
  private claude: ClaudeSettings = { model: 'opus', effortLevel: 'high', permissionMode: 'default', revision: 'r3', path: 'C:/Users/Demo/.claude/settings.json' };
  async claudeSettings() { await latency(); return clone(this.claude); }
  private statuslineValue: StatuslineSettings = { installed: false, style: '', revision: 's1', capabilities: { customize: true, shortLabels: true } };
  async statusline() { await latency(); return clone(this.statuslineValue); }
  async saveStatusline(v: { style: StatuslineStyle; revision: string; options?: StatuslineOptions }) {
    await latency();
    if (v.revision !== this.statuslineValue.revision) throw new BackendError('Settings changed elsewhere', 409);
    this.statuslineValue = { ...this.statuslineValue, installed: true, style: v.style, options: v.options, revision: `${v.revision}+` };
    return clone(this.statuslineValue);
  }
  async removeStatusline(v: { revision: string }) {
    await latency();
    if (v.revision !== this.statuslineValue.revision) throw new BackendError('Settings changed elsewhere', 409);
    this.statuslineValue = { ...this.statuslineValue, installed: false, style: '', options: undefined, revision: `${v.revision}+` };
    return clone(this.statuslineValue);
  }
  async saveClaudeSettings(v: Omit<ClaudeSettings, 'path'> & { confirmDangerous?: boolean }) {
    await latency();
    if (v.revision !== this.claude.revision) throw new BackendError('settings.json 已在别处修改，请刷新后重试。', 409);
    if (dangerousPermission(v.permissionMode, 'claude') && !v.confirmDangerous) throw new BackendError('危险权限模式需要确认。', 400, 'confirm-dangerous');
    this.claude = { ...this.claude, model: v.model, effortLevel: v.effortLevel, permissionMode: v.permissionMode, revision: `r${Number(v.revision.slice(1)) + 1}` };
    return clone(this.claude);
  }
  private usageQueryValue: UsageQuery = { hosts: 3, intervalMinutes: 0, minGapMinutes: 0 };
  async usageMonitor(): Promise<UsageMonitor> {
    await latency();
    const query = this.usageQueryValue;
    const recommended = { intervalMinutes: [10, 20, 30].find(n => n >= query.hosts * 10) ?? 60, minGapMinutes: [1, 2, 3, 5, 10, 15].find(n => n >= query.hosts) ?? 30 };
    const intervalMinutes = query.intervalMinutes || recommended.intervalMinutes;
    return { intervalMinutes, minGapMinutes: Math.min(query.minGapMinutes || recommended.minGapMinutes, intervalMinutes), query: clone(query), recommended, accounts: [] };
  }
  async saveUsageMonitor(patch: Partial<UsageQuery>) {
    this.usageQueryValue = { ...this.usageQueryValue, ...patch };
    return this.usageMonitor();
  }
  private hostSettingsValue: HostSettings = {
    language: 'auto', projectShell: true, restart: { available: true, pending: false, needed: [], busy: ['重构用量面板', '修复登录超时'], startedAt: '2026-01-01T00:00:00Z' },
    editable: true, revision: '1', proxy: { https: 'http://127.0.0.1:7890', http: 'http://127.0.0.1:7890', all: '', no: 'localhost,127.0.0.1,::1', source: 'service', claudeOverrides: [] },
    allowOrigins: ['https://ccr.example.com'], envOrigins: [], envNames: ['MY_TOKEN'], listen: ['127.0.0.1:8787'],
    listener: { editable: true, port: 8787, activePort: 8787, hosts: ['127.0.0.1'], retained: [], addresses: [
      { interface: 'Ethernet', ip: '192.168.1.20', kind: 'lan' }, { interface: 'Ethernet', ip: '2001:db8::20', kind: 'public' },
      { interface: 'Tailscale', ip: '100.64.0.20', kind: 'vpn' },
    ] },
    facts: [
      { key: 'dataDir', value: '/home/me/.config/cc-remote', source: 'service' }, { key: 'claude', value: '/home/me/.local/bin/claude', source: 'service' },
      { key: 'claudeConfigDir', value: '/home/me/.claude', source: 'default' }, { key: 'codex', value: '/home/me/.local/bin/codex', source: 'default' },
      { key: 'codexHome', value: '/home/me/.codex', source: 'default' }, { key: 'language', value: 'zh', source: 'default' },
      { key: 'projectShell', value: 'on', source: 'default' }, { key: 'allowInsecureRemote', value: 'off', source: 'default' },
    ],
  };
  async hostSettings() { await latency(); return clone(this.hostSettingsValue); }
  async saveHostSettings(v: HostSettingsWrite) {
    await latency();
    const old = this.hostSettingsValue;
    if (v.revision !== old.revision) throw new BackendError('宿主配置已在别处修改，请刷新后重试', 409);
    let { listen, listener } = old;
    if (v.listen && listener) {
      const { port } = v.listen, before = listener.activePort;
      if (port === 8080) throw new BackendError('未作任何修改：127.0.0.1:8080 已被其它程序占用', 409);
      const hosts = v.listen.hosts.some(h => h === '::' || h === '0.0.0.0') ? v.listen.hosts : ['127.0.0.1', ...v.listen.hosts];
      const retained = port === before ? listener.retained : [`127.0.0.1:${before}`];
      listener = { ...listener, port, activePort: port, hosts, retained };
      listen = [...hosts.flatMap(h => h === 'lan' ? ['192.168.1.20'] : [h]).map(h => h.includes(':') ? `[${h}]:${port}` : `${h}:${port}`), ...retained];
    }
    const names = new Set(old.envNames);
    for (const n of v.env?.remove ?? []) names.delete(n);
    for (const n of Object.keys(v.env?.set ?? {})) names.add(n);
    const needed = new Set(old.restart?.needed);
    if (v.env) needed.add('env');
    if (v.language) needed.add('lang');
    if (v.projectShell !== undefined) needed.add('project-shell');
    this.hostSettingsValue = { ...old, listen, listener, language: v.language ?? old.language, projectShell: v.projectShell ?? old.projectShell, envNames: [...names].sort(), restart: old.restart && { ...old.restart, needed: [...needed] }, revision: String(Number(old.revision) + 1), allowOrigins: v.allowOrigins ?? old.allowOrigins,
      proxy: v.proxy ? { ...old.proxy, ...v.proxy, source: v.proxy.https || v.proxy.http || v.proxy.all ? 'service' : 'none' } : old.proxy };
    return clone(this.hostSettingsValue);
  }
  async restartHost(when: 'idle' | 'now'): Promise<HostRestartResult> {
    await latency();
    const restart = this.hostSettingsValue.restart!;
    const wait = when === 'idle' && restart.busy.length > 0;
    this.hostSettingsValue.restart = { ...restart, pending: true };
    setTimeout(() => { this.hostSettingsValue.restart = { ...restart, pending: false, needed: [], busy: [], startedAt: new Date().toISOString() }; }, wait ? 15_000 : 3000);
    return { status: wait ? 'waiting' : 'restarting', busy: restart.busy };
  }
  async testHostProxy(v: HostProxy): Promise<ProxyTestResult[]> {
    await latency();
    const proxied = !!(v.https || v.all);
    return [{ id: 'anthropic', name: 'Anthropic', ok: proxied, proxied, latencyMs: 182, ...(proxied ? { status: 401 } : { error: '连接超时' }) },
      { id: 'openai', name: 'OpenAI', ok: proxied, proxied, latencyMs: 240, ...(proxied ? { status: 401 } : { error: '连接超时' }) },
      { id: 'github', name: 'GitHub', ok: true, proxied, latencyMs: 96, status: 200 }];
  }
  private images = { count: 128, bytes: 86 * 1024 * 1024, limitMiB: 2048, minMiB: 100, maxMiB: 102400 };
  async imageStorage() { return { ...this.images }; }
  async setImageStorageLimit(limitMiB: number) {
    this.images.limitMiB = limitMiB;
    return this.imageStorage();
  }
  async cleanImages(olderThanDays: number) {
    if (olderThanDays === 0) this.images = { ...this.images, count: 0, bytes: 0 };
    return this.imageStorage();
  }

  private uploadLimitMiB = 20;
  async uploadLimit() { return { limitMiB: this.uploadLimitMiB, maxMiB: 256 }; }
  async setUploadLimit(limitMiB: number) {
    this.uploadLimitMiB = limitMiB;
    return this.uploadLimit();
  }

  // ---------- voice input ----------
  private voice: VoiceStatus = {
    supported: true,
    tiers: [
      { tier: 'accurate', installed: false, size: 986_948_347, need: 986_948_347, ramMiB: 1600, worker: 'stopped' },
      { tier: 'light', installed: false, size: 237_431_441, need: 237_431_441, ramMiB: 450, worker: 'stopped' },
    ],
    install: null, tier: 'accurate', hotwords: '', builtinHotwords: 'Claude Code,Codex,GitHub,React,pnpm', idleMinutes: 10, clean: true, live: true,
    polish: { baseUrl: '', model: '', hasKey: false },
  };
  private voiceKey = '';
  private voiceTimer?: ReturnType<typeof setInterval>;
  async voiceStatus() { await latency(); return clone(this.voice); }
  async saveVoiceSettings(v: VoiceSettingsWrite) {
    await latency();
    if (v.polish.apiKey !== undefined) this.voiceKey = v.polish.apiKey;
    this.voice = { ...this.voice, tier: v.tier, hotwords: v.hotwords, idleMinutes: v.idleMinutes, clean: v.clean, live: v.live, polish: { baseUrl: v.polish.baseUrl, model: v.polish.model, hasKey: !!this.voiceKey } };
    return clone(this.voice);
  }
  async installVoice(tier: VoiceTier) {
    await latency();
    if (this.voice.install?.active) throw new BackendError(t('A download is already running', '已有下载正在进行'), 409);
    const entry = this.voice.tiers.find(x => x.tier === tier)!;
    const install = { tier, active: true, done: 0, total: entry.need };
    this.voice.install = install;
    this.voiceTimer = setInterval(() => {
      install.done = Math.min(install.total, install.done + install.total / 12);
      if (install.done >= install.total) {
        clearInterval(this.voiceTimer);
        install.active = false;
        entry.installed = true;
        entry.need = 0;
      }
    }, 500);
  }
  async cancelVoiceInstall() {
    clearInterval(this.voiceTimer);
    if (this.voice.install?.active) this.voice.install = { ...this.voice.install, active: false, cancelled: true };
  }
  async removeVoiceModel(tier: VoiceTier) {
    const entry = this.voice.tiers.find(x => x.tier === tier)!;
    entry.installed = false; entry.need = entry.size; entry.worker = 'stopped';
    return clone(this.voice);
  }
  async warmVoice() {
    const entry = this.voice.tiers.find(x => x.tier === this.voice.tier)!;
    if (entry.installed && entry.worker === 'stopped') { entry.worker = 'loading'; setTimeout(() => { entry.worker = 'ready'; }, 1500); }
  }
  /** Pretends to hear three utterances, one every 3 s of audio, previewed word by word. */
  openVoiceStream(h: VoiceStreamHandlers): VoiceStream {
    const said = ['帮我看一下这个 React 组件', '为什么会重复渲染', '顺便检查一下 useEffect 的依赖'];
    const entry = this.voice.tiers.find(x => x.tier === this.voice.tier)!;
    let samples = 0, seg = 0, ended = false;
    const finals: string[] = [];
    const finish = (n: number) => { const text = said[n % said.length]; finals.push(text); h.final(n, text); };
    const timer = setTimeout(() => {
      if (!entry.installed) { ended = true; h.error(t('The speech model is not downloaded yet', '语音模型还没有下载'), 'not-installed'); }
      else h.open();
    }, 80);
    return {
      send: pcm => {
        if (ended) return;
        samples += pcm.length;
        const at = samples / 16000 - seg * 3;
        if (at >= 3) { finish(seg); seg++; return; }
        const words = said[seg % said.length];
        if (this.voice.live) h.preview(seg, words.slice(0, Math.ceil(words.length * at / 2.5)));
      },
      stop: () => {
        if (ended) return;
        ended = true;
        setTimeout(() => {
          if (samples / 16000 - seg * 3 > 0.3) finish(seg);
          const text = finals.join('，');
          h.done({ text, raw: text, tier: this.voice.tier, ms: 400, audioMs: Math.round(samples / 16), coldStart: false });
        }, 400);
      },
      close: () => { ended = true; clearTimeout(timer); },
    };
  }
  async releaseVoice() { for (const entry of this.voice.tiers) entry.worker = 'stopped'; }
  async transcribeVoice(wav: Blob) {
    const entry = this.voice.tiers.find(x => x.tier === this.voice.tier)!;
    if (!entry.installed) throw new BackendError(t('The speech model is not downloaded yet', '语音模型还没有下载'), 409, 'not-installed');
    const coldStart = entry.worker !== 'ready';
    await new Promise(r => setTimeout(r, coldStart ? 1500 : 600));
    entry.worker = 'ready';
    const raw = '嗯，帮我看一下这个react组件为什么会重复渲染';
    const text = this.voice.clean ? '帮我看一下这个 React 组件为什么会重复渲染' : raw;
    return { text, raw, tier: this.voice.tier, ms: 600, audioMs: Math.round((wav.size - 44) / 32), coldStart };
  }
  async polishVoice(text: string) {
    if (!this.voice.polish.hasKey) throw new BackendError(t('Set up the AI rewrite in Settings first', '请先在设置里配置 AI 润色'), 409, 'not-configured');
    await new Promise(r => setTimeout(r, 900));
    return { text: text.replace(/[，。]?$/, '？'), ms: 900 };
  }

  async identity() { await latency(); return clone(this.identityValue); }
  async saveIdentity(v: { name: string; color: string; icon: string }) {
    await latency();
    const autoColor = this.identityValue.palette.find(color => color.key === this.identityValue.defaultColor)?.hex;
    Object.assign(this.identityValue, v, { shownName: v.name || this.identityValue.defaultName, shownColor: v.color || autoColor });
    return clone(this.identityValue);
  }
  async oauthProfiles() { await latency(); return clone(this.oauth); }
  async profileUsage(provider: Provider): Promise<ProfileUsageReply | null> {
    if (provider !== 'claude') return null;
    await latency();
    const usage = fx.usage.claude;
    const windows = [
      { ...usage.usage?.fiveHour, name: '5h', windowMinutes: 300 },
      { ...usage.usage?.weekly, name: '7d', windowMinutes: 10080 },
    ].filter((window): window is typeof window & { percent: number } => typeof window.percent === 'number');
    const summary = { available: true, identityKnown: true, windows, fetchedAt: now() };
    return { profiles: Object.fromEntries(['@native', ...this.oauth.map(entry => entry.id)].map(id => [id, clone(summary)])) };
  }
  async addOAuthProfile(name: string, _token: string, notes?: string, baseUrl?: string) { await latency(); this.oauth.push({ id: `oauth:${nanoid(4)}`, name, notes, baseUrl }); }
  async editOAuthProfile(id: string, patch: { name: string; token?: string; notes?: string; baseUrl?: string }) {
    await latency();
    const entry = this.oauth.find(o => o.id === id);
    if (!entry) throw new BackendError('token not found', 404);
    entry.name = patch.name;
    if (patch.notes !== undefined) entry.notes = patch.notes;
    if (patch.baseUrl !== undefined) entry.baseUrl = patch.baseUrl;
  }
  async removeOAuthProfile(id: string) { await latency(); this.oauth = this.oauth.filter(o => o.id !== id); }

  watchUsage({ provider }: { provider: Provider }, onChange: (u: UsageReply) => void): Unsubscribe {
    const t = setTimeout(() => onChange(clone(fx.usage[provider])), 300);
    return () => clearTimeout(t);
  }
  async usageHistory(hours: number) {
    await latency();
    const n = Math.min(hours, 48);
    return {
      hours,
      points: Array.from({ length: n }, (_, i) => ({
        at: new Date(Date.now() - (n - i) * (hours / n) * 3600_000).toISOString(),
        fiveHour: Math.round(20 + 18 * Math.sin(i / 3) + i % 7),
        weekly: Math.round(30 + i * (34 / n)),
      })),
    };
  }
  async status() { await latency(); return clone(fx.hostStatus); }
}

// ---------- A fake Claude Code TUI for terminal mode ----------
const ESC = '\x1b[';
class FakeTerminal implements TerminalStream {
  private line = '';
  private cols = 100;
  private rows = 30;
  private closed = false;
  private held: boolean;
  constructor(private session: Session, private h: TerminalHandlers) {
    this.held = (session.attached ?? 0) > 0;
    h.onState('connecting');
    setTimeout(() => {
      if (this.closed) return;
      h.onState('open');
      h.onSize({ cols: this.cols, rows: this.rows, held: this.held });
      this.banner();
    }, 400);
  }
  private out(s: string) { if (!this.closed) this.h.onData(s.replace(/\n/g, '\r\n')); }
  private banner() {
    const w = Math.min(this.cols - 2, 72);
    const edge = (s: string) => `${ESC}38;5;209m${s}${ESC}0m`;
    // Pads by visible width; the styled text is wrapped after padding.
    const row = (plain: string, style: string) => `${edge('│')}${style}${plain}${ESC}0m${' '.repeat(Math.max(0, w - plain.length))}${edge('│')}\n`;
    this.out(`${ESC}2J${ESC}H`);
    this.out(`${edge(`╭${'─'.repeat(w)}╮`)}\n`);
    this.out(row(' ✻ Welcome to Claude Code', `${ESC}1m`));
    this.out(row(`   cwd: ${this.session.cwd}`, `${ESC}2m`));
    this.out(`${edge(`╰${'─'.repeat(w)}╯`)}\n\n`);
    this.out(`${ESC}2m> 试试输入 /help，或者任意文字后回车（这是模拟终端）${ESC}0m\n\n`);
    this.prompt();
  }
  private prompt() { this.out(`${ESC}1;36m❯${ESC}0m `); }
  send(data: string) {
    for (const ch of data) {
      if (ch === '\r') { this.submit(); continue; }
      if (ch === '\x7f') { if (this.line) { this.line = this.line.slice(0, -1); this.out('\b \b'); } continue; }
      if (ch === '\x03') { this.line = ''; this.out(`^C\n`); this.prompt(); continue; }
      if (ch === '\x1b') continue;
      if (ch >= ' ') { this.line += ch; this.out(ch); }
    }
  }
  private submit() {
    const text = this.line.trim();
    this.line = '';
    this.out('\n');
    if (!text) { this.prompt(); return; }
    if (text === '/exit') {
      // Claude Code exiting: the host closes the stream with 4001.
      this.out(`${ESC}2mBye!${ESC}0m\n`);
      setTimeout(() => { if (!this.closed) { this.closed = true; this.h.onState('exited'); } }, 300);
      return;
    }
    if (text === '/drop') {
      // A dropped connection: the view should back off and reconnect.
      setTimeout(() => { if (!this.closed) { this.closed = true; this.h.onState('failed', 'connection lost'); } }, 200);
      return;
    }
    if (text === '/help') {
      this.out(`${ESC}1mCommands${ESC}0m\n  /compact   压缩上下文\n  /model     切换模型\n  /resume    恢复会话\n  /exit      退出（模拟 4001）\n  /drop      断开连接（模拟断线）\n\n`);
      this.prompt(); return;
    }
    const steps = ['✻ Thinking…', '● Read(web/src/App.tsx)', `  ⎿  Read 1040 lines`];
    let i = 0;
    const tick = () => {
      if (this.closed) return;
      if (i < steps.length) { this.out(`${ESC}38;5;209m${steps[i]}${ESC}0m\n`); i++; setTimeout(tick, 450); return; }
      this.out(`\n${ESC}1m●${ESC}0m 收到「${text}」。这是模拟终端的回复。\n\n`);
      this.prompt();
    };
    tick();
  }
  resize(cols: number, rows: number) {
    if (this.held) return; // a local ccr owns the size
    this.cols = cols; this.rows = rows;
    setTimeout(() => this.h.onSize({ cols, rows, held: false }), 60);
  }
  redraw() { setTimeout(() => this.banner(), 150); }
  close() { this.closed = true; }
}
