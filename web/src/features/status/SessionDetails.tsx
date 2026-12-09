// Session details: identifiers, where and when, what is running, the supplier,
// configuration (reported vs configured, with source), per-session overrides,
// statistics, and deletion.
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ExternalLink, RotateCcw, SquareTerminal, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Kbd } from '@/components/ui/kbd';
import { cn } from '@/components/lib/utils';
import { useBackend } from '@/backend/backend';
import type { Preferences, Session, SessionStats } from '@/backend/types';
import { useApp } from '@/store/app';
import { t, lang, locale } from '@/lib/i18n';
import { browserSessionUrl } from '@/lib/sessionLinks';
import { DESKTOP } from '@/platform/desktop';
import { useSupplierUsage } from '@/features/pickers/useSupplierUsage';
import { changesSupplier, currentSupplierValue, hasLockedCodexAccount, supplierSwitchOptions, switchSupplier } from '@/features/pickers/supplierSwitch';
import { useSupplierSwitchConfirmation } from '@/features/pickers/useSupplierSwitchConfirmation';
import { dangerousPermission, providerName, providerOf } from '@/domain/providers';
import { useModels } from '@/features/pickers/useModels';
import { conversationTime } from '@/domain/conversationTime';
import { modeLabel, sessionStatusLabel, statusTone, tonePill } from '@/features/session/status';
import { permissionLabel } from '@/features/pickers';
import { GroupCard, InfoRow, Section, SurfaceShell } from '@/features/dialogs/SurfaceShell';
import {
  ConfirmDialog, CopyButton, CopyField, ErrorText, SimpleSelect, errorMessage, profileLabel, profilesFor, useProfileCatalog,
} from '@/features/dialogs/common';
import { EffortField, ModelField, PermissionField } from '@/features/dialogs/pickers';
import { DeleteSessionDialog } from '@/features/dialogs/DeleteSessionDialog';
import { PathMenu } from '@/features/files/PathMenu';
import { compactNumber, costText, durationText, agoText, hasRecordedCost } from './usageMath';

type Overrides = { model: string; effort: string; permissionMode: string };
const overridesOf = (s: Session): Overrides => ({ model: s.model ?? '', effort: s.effort ?? '', permissionMode: s.permissionMode ?? '' });
const same = (a: Overrides, b: Overrides) => a.model === b.model && a.effort === b.effort && a.permissionMode === b.permissionMode;

export function SessionDetails({ open, onOpenChange, mobile, id }: { open: boolean; onOpenChange: (o: boolean) => void; mobile: boolean; id: string }) {
  const session = useApp(s => s.sessions.find(x => x.id === id));
  const [dirty, setDirty] = useState(false);
  const [guard, setGuard] = useState(false);
  const request = (o: boolean) => {
    if (!o && dirty) { setGuard(true); return; }
    onOpenChange(o);
  };
  return (
    <SurfaceShell
      open={open}
      onOpenChange={request}
      mobile={mobile}
      title={session?.title || t('Session details', '会话详情')}
      description={t('Session details', '会话详情')}
      className="sm:max-w-[680px]"
    >
      {session ? <Details session={session} onDirty={setDirty} onDeleted={() => onOpenChange(false)} /> : (
        <p className="py-10 text-center text-ui-sm text-foreground-subtle">{t('This session no longer exists.', '此会话已不存在。')}</p>
      )}
      <ConfirmDialog
        open={guard}
        onOpenChange={setGuard}
        title={t('Discard unsaved changes?', '放弃未保存的修改？')}
        description={t('The session overrides you edited have not been saved.', '你修改的会话覆盖尚未保存。')}
        confirmLabel={t('Discard', '放弃')}
        destructive
        onConfirm={() => { setGuard(false); setDirty(false); onOpenChange(false); }}
      />
    </SurfaceShell>
  );
}

function Details({ session: s, onDirty, onDeleted }: { session: Session; onDirty: (d: boolean) => void; onDeleted: () => void }) {
  const backend = useBackend();
  const provider = providerOf(s);
  const sessionUrl = browserSessionUrl({ kind: 'session', id: s.id });
  const [stats, setStats] = useState<SessionStats | null>();
  const [prefs, setPrefs] = useState<Preferences>();
  useEffect(() => {
    let live = true;
    backend.stats(s.id).then(v => { if (live) setStats(v); }, () => { if (live) setStats(null); });
    return () => { live = false; };
  }, [backend, s.id, s.updatedAt]);
  useEffect(() => {
    let live = true;
    backend.preferences(provider).then(p => { if (live) setPrefs(p); }, () => {});
    return () => { live = false; };
  }, [backend, provider]);

  const tone = statusTone(s);
  const time = conversationTime(s, Date.now(), lang);
  const when = (iso?: string) => (iso && Number.isFinite(Date.parse(iso)) ? `${new Date(iso).toLocaleString(locale)} · ${agoText(iso)}` : t('Unknown', '未知'));

  return (
    <div className="flex flex-col gap-6">
      <Section title={t('Overview', '概况')}>
        <GroupCard>
          <InfoRow label={t('Status', '状态')}>
            <span className={cn('inline-flex h-5 items-center rounded-full px-2 text-ui-xs font-medium', tonePill[tone])}>{sessionStatusLabel(s)}</span>
            {s.mode === 'terminal' && <span className="ml-2 text-ui-sm text-foreground-subtle">{s.online ? t('Process running', '进程运行中') : t('Process exited', '进程已退出')}{s.attached ? t(` · ${s.attached} terminal attached`, ` · ${s.attached} 个终端接入`) : ''}</span>}
          </InfoRow>
          <InfoRow label={t('Engine', '引擎')}>{providerName(provider)} · {modeLabel(s)}</InfoRow>
          <InfoRow label={t('Project directory', '项目目录')} mono>
            <span className="flex items-start gap-1"><span className="min-w-0 flex-1 break-all">{s.cwd}</span><span className="-my-1 shrink-0"><PathMenu path={s.cwd} kind="directory" /></span></span>
          </InfoRow>
          <InfoRow label={t('Created', '创建时间')}>{when(s.createdAt)}</InfoRow>
          <InfoRow label={t('Last conversation', '最后对话')} title={time.title}>
            {when(s.lastConversationAt)}{s.conversationTimeEstimated && <span className="ml-1 text-foreground-subtlest">{t('(estimated)', '（估算）')}</span>}
          </InfoRow>
        </GroupCard>
        {s.mode === 'terminal' && <LocalTerminalAttach id={s.id} />}
      </Section>

      <Section title={t('Identifiers', '标识')}>
        <GroupCard>
          <InfoRow label={t('Session title', '会话标题')}>
            <span className="flex items-center gap-1">
              <span className="min-w-0 flex-1 break-all">{s.title}</span>
              <CopyButton text={s.title} label={t('Copy session title', '复制会话标题')} className="-my-1" />
            </span>
          </InfoRow>
          <IdRow label={t('Session ID', '会话 ID')} value={s.id} copyLabel={t('Copy session ID', '复制会话 ID')} />
          {s.claudeSessionId && <IdRow label={provider === 'codex' ? t('Codex thread ID', 'Codex 线程 ID') : provider === 'agy' ? t('Antigravity session ID', 'Antigravity 会话 ID') : t('Claude session ID', 'Claude 会话 ID')} value={s.claudeSessionId} />}
          {sessionUrl && (
            <InfoRow label={t('Session link', '会话链接')}>
              <span className="flex items-center gap-1">
                <span className="min-w-0 flex-1 select-all truncate text-ui-sm" title={sessionUrl}>{sessionUrl}</span>
                <CopyButton text={sessionUrl} label={t('Copy session link', '复制会话链接')} className="-my-1" />
                {DESKTOP && (
                  <Button type="button" variant="ghost" size="icon-sm" className="-my-1 text-foreground-subtle"
                    title={t('Open session in browser', '在浏览器中打开会话')}
                    aria-label={t('Open session in browser', '在浏览器中打开会话')}
                    onClick={() => window.open(sessionUrl, '_blank', 'noopener,noreferrer')}>
                    <ExternalLink className="size-3.5" />
                  </Button>
                )}
              </span>
            </InfoRow>
          )}
        </GroupCard>
      </Section>

      <Section title={t('Current execution', '当前执行')}>
        <GroupCard>
          <InfoRow label={t('Activity', '当前活动')}>{s.live?.activity || <Muted>{t('Not reported', '未报告')}</Muted>}</InfoRow>
          <InfoRow label={t('Queued messages', '排队消息')}>{s.queued?.filter(m => !m.sending).length ?? 0}</InfoRow>
          <InfoRow label={t('Background tasks', '后台任务')}>{s.activeTasks ?? 0}</InfoRow>
          {s.live && s.live.contextSize > 0 && (
            <InfoRow label={t('Context', '上下文')}>
              {compactNumber(s.live.contextTokens)} / {compactNumber(s.live.contextSize)} · {Math.round(s.live.contextPercent)}%
            </InfoRow>
          )}
        </GroupCard>
      </Section>

      {s.mode === 'terminal' && providerOf(s) === 'codex' ? (
        <Section title={t('Supplier', '供应商')}>
          <GroupCard>
            <InfoRow label={t('Current', '当前')}>{s.profileName || s.profileId || t('Native configuration', '原生配置')}</InfoRow>
          </GroupCard>
        </Section>
      ) : <SupplierSection session={s} />}
      <ConfigSection session={s} prefs={prefs} onDirty={onDirty} />
      <StatsSection stats={stats} session={s} />
      <ManageSection session={s} onDeleted={onDeleted} />
    </div>
  );
}

const Muted = ({ children }: { children: ReactNode }) => <span className="text-foreground-subtlest">{children}</span>;

function LocalTerminalAttach({ id }: { id: string }) {
  const command = useApp(s => s.info?.attachCommand) || 'ccr session attach';
  return (
    <details className="rounded-xl border border-border/60 px-4 py-2">
      <summary className="cursor-pointer py-1 text-ui-sm font-medium">{t('Attach from a local terminal', '从本地终端接入')}</summary>
      <div className="flex flex-col gap-2 py-2">
        <p className="text-ui-sm text-foreground-subtle">{t('Run this command on the host to continue in a local terminal.', '在宿主上运行下面的命令，即可在本地终端继续此会话。')}</p>
        <div className="flex items-center gap-2">
          <SquareTerminal className="size-4 shrink-0 text-foreground-subtle" />
          <CopyField value={`${command} ${id}`} className="min-w-0 flex-1" />
        </div>
        <p className="text-ui-sm text-foreground-subtle">
          <Kbd>Ctrl ]</Kbd> {t('detaches while the session continues running.', '可断开连接，会话继续运行。')}
        </p>
      </div>
    </details>
  );
}

function IdRow({ label, value, copyLabel }: { label: string; value: string; copyLabel?: string }) {
  return (
    <InfoRow label={label}>
      <span className="flex items-center gap-1"><code className="min-w-0 flex-1 truncate font-mono text-ui-sm" title={value}>{value}</code><CopyButton text={value} label={copyLabel} className="-my-1" /></span>
    </InfoRow>
  );
}

function SupplierSection({ session: s }: { session: Session }) {
  const backend = useBackend();
  const provider = providerOf(s);
  const supplierUsage = useSupplierUsage(provider);
  const { catalog, error: catalogError } = useProfileCatalog();
  const currentValue = currentSupplierValue(s);
  const accountLocked = hasLockedCodexAccount(s);
  const [chosen, setChosen] = useState(currentValue);
  const { start, busy, error, clearError, dialog } = useSupplierSwitchConfirmation();
  const [notice, setNotice] = useState('');
  useEffect(() => { setChosen(currentValue); }, [currentValue]);

  if (!accountLocked && (catalogError || (catalog && !catalog.capabilities?.switchSupplier))) return null;
  const current = profilesFor(catalog, provider).find(p => p.id === s.profileId);
  const options = supplierSwitchOptions(catalog, provider, supplierUsage, s);
  if (!accountLocked && currentValue !== '@native' && !current) options.push({ value: currentValue, label: t(`Unavailable · ${currentValue}`, `不可用 · ${currentValue}`) });
  const selected = options.some(option => option.value === chosen);
  const canSwitch = !!catalog && selected && chosen !== currentValue;

  const run = () => {
    if (!canSwitch) return;
    setNotice('');
    start({
      label: options.find(option => option.value === chosen)?.label ?? chosen,
      apply: async force => {
        const result = await switchSupplier(backend, s, chosen, force);
        if (result.status === 'confirmation') return result;
        return { status: 'switched', finish: () => {
          const app = useApp.getState();
          app.setSessions(app.sessions.map(session => session.id === result.session.id ? { ...session, ...result.session } : session));
          setNotice(t('Supplier switched. Interrupted requests are not resent; continue when ready.', '供应商已切换。被中断的请求不会自动重发，准备好后可继续对话。'));
        } };
      },
    }, changesSupplier(s, chosen || catalog?.defaultProfiles[provider] || ''));
  };

  return (
    <Section title={t('Supplier', '供应商')} description={accountLocked
      ? t('This session is bound to its original ChatGPT account. Start a new session to choose another supplier.', '此会话绑定了原 ChatGPT 账号。要使用其他供应商，请新建会话。')
      : t('Switching restarts the session process with its saved context; file changes stay.', '切换会重启会话进程并恢复已有上下文，已经完成的文件修改会保留。')}>
      <GroupCard>
        <InfoRow label={t('Current', '当前')}>{s.profileName || (current && profileLabel(current)) || s.profileId || t('Native configuration', '原生配置')}</InfoRow>
        {!accountLocked && <div className="flex flex-wrap items-center gap-2 border-t border-border/60 px-4 py-3">
          <SimpleSelect value={selected ? chosen : null} onChange={v => { setChosen(v); clearError(); setNotice(''); }} options={options} disabled={!catalog || busy || !options.length} placeholder={options.length ? t('Choose supplier', '选择供应商') : t('No suppliers available', '暂无可用供应商')} className="min-w-0 flex-1 sm:w-auto" ariaLabel={t('Supplier', '供应商')} />
          <Button variant="outline" size="lg" disabled={busy || !canSwitch} onClick={run}>
            {busy && <Spinner className="size-3.5" />}
            {t('Switch', '切换')}
          </Button>
        </div>}
      </GroupCard>
      <ErrorText>{error}</ErrorText>
      {notice && <p role="status" className="text-ui-sm text-success">{notice}</p>}
      {dialog}
    </Section>
  );
}

function ConfigSection({ session: s, prefs, onDirty }: { session: Session; prefs?: Preferences; onDirty: (d: boolean) => void }) {
  const backend = useBackend();
  const provider = providerOf(s);
  const { list } = useModels(provider, { sessionId: s.id });
  const saved = useMemo(() => overridesOf(s), [s.model, s.effort, s.permissionMode]);
  const [draft, setDraft] = useState(saved);
  const [base, setBase] = useState(saved);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const dirty = !same(draft, saved);
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  // A change from elsewhere (header chips, another tab) carries over to an untouched draft.
  if (!same(base, saved)) {
    setBase(saved);
    if (same(draft, base)) setDraft(saved);
  }

  const source = (key: keyof Overrides) => {
    if (s[key]) return { value: s[key]!, from: t('Session override', '本会话覆盖') };
    const d = prefs?.[key];
    if (d) return { value: d, from: t('CC Remote default', 'CC Remote 默认') };
    return { value: '', from: t(`${providerName(provider)} configuration`, `${providerName(provider)} 原生配置`) };
  };
  const reported = { model: s.live?.model || s.live?.modelId, effort: s.live?.effort, permissionMode: s.live?.permissionMode };
  const show = (key: keyof Overrides, v?: string) => (!v ? undefined : key === 'permissionMode' ? permissionLabel(v, provider) : v);

  const save = async () => {
    setBusy(true); setError(''); setNotice('');
    try {
      await backend.patchSession(s.id, { ...draft, ...(dangerousPermission(draft.permissionMode, provider) ? { confirmDangerous: true } : {}) });
      setNotice(s.mode === 'terminal'
        ? t('Saved. It applies the next time the process can safely restart.', '已保存，进程可安全重启时生效。')
        : t('Saved. Model and effort apply next turn; permissions after a safe restart.', '已保存。模型和推理强度下一轮生效；权限在进程可安全重启时生效。'));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const rows: { key: keyof Overrides; label: string }[] = [
    { key: 'model', label: t('Model', '模型') },
    { key: 'effort', label: t('Effort', '推理强度') },
    { key: 'permissionMode', label: provider === 'codex' ? t('Sandbox', '沙箱权限') : t('Permission', '权限') },
  ];

  return (
    <Section title={t('Configuration', '配置')} description={t('Reported is what the CLI says it runs with; configured is what the next turn or restart uses.', '「已报告」是 CLI 实际运行的值；「已配置」是下一轮或下次启动使用的值。')}>
      <GroupCard>
        <div className="grid grid-cols-[minmax(0,7rem)_minmax(0,1fr)_minmax(0,1fr)] gap-3 border-b border-border/60 px-4 py-2 text-ui-xs text-foreground-subtlest max-sm:grid-cols-[minmax(0,5rem)_minmax(0,1fr)_minmax(0,1fr)]">
          <span />
          <span>{t('Reported', '已报告')}</span>
          <span>{t('Configured', '已配置')}</span>
        </div>
        {rows.map(({ key, label }) => {
          const src = source(key);
          return (
            <div key={key} className="grid grid-cols-[minmax(0,7rem)_minmax(0,1fr)_minmax(0,1fr)] items-start gap-3 border-t border-border/60 px-4 py-2.5 first:border-t-0 max-sm:grid-cols-[minmax(0,5rem)_minmax(0,1fr)_minmax(0,1fr)]">
              <span className="text-ui-sm text-foreground-subtle">{label}</span>
              <span className="truncate text-ui-sm">{show(key, reported[key]) ?? <Muted>{t('Not reported', '未报告')}</Muted>}</span>
              <span className="min-w-0">
                <span className="block truncate text-ui-sm">{show(key, src.value) ?? <Muted>{t('Inherited (unknown)', '继承（值未知）')}</Muted>}</span>
                <span className="block truncate text-ui-xs text-foreground-subtlest">{src.from}</span>
              </span>
            </div>
          );
        })}
      </GroupCard>

      <div className="mt-2 flex flex-col gap-3 rounded-xl border border-border/70 p-4">
        <div className="text-ui-base font-medium">{t('Session overrides', '本会话覆盖')}</div>
        <OverrideRow label={t('Model', '模型')}>
          <ModelField provider={provider} sessionId={s.id} value={draft.model} onChange={model => setDraft(d => ({ ...d, model }))} inheritLabel={t('Inherit', '继承默认')} />
        </OverrideRow>
        <OverrideRow label={t('Effort', '推理强度')}>
          <EffortField provider={provider} sessionId={s.id} model={draft.model} value={draft.effort} onChange={effort => setDraft(d => ({ ...d, effort }))} inheritLabel={t('Inherit', '继承默认')} />
        </OverrideRow>
        <OverrideRow label={provider === 'codex' ? t('Sandbox', '沙箱权限') : t('Permission mode', '权限模式')}>
          <PermissionField provider={provider} value={draft.permissionMode} effective={list?.defaultPermission} onChange={permissionMode => setDraft(d => ({ ...d, permissionMode }))} inheritLabel={t('Inherit', '继承默认')} />
        </OverrideRow>
        <ErrorText>{error}</ErrorText>
        {notice && !dirty && <p role="status" className="text-ui-sm text-success">{notice}</p>}
        <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
          <Button variant="ghost" size="lg" disabled={busy || (!draft.model && !draft.effort && !draft.permissionMode)} onClick={() => setDraft({ model: '', effort: '', permissionMode: '' })}>
            <RotateCcw className="size-3.5" /> {t('Restore inheritance', '恢复继承')}
          </Button>
          <div className="flex-1" />
          <Button variant="ghost" size="lg" disabled={busy || !dirty} onClick={() => setDraft(saved)}>{t('Cancel', '取消')}</Button>
          <Button size="lg" disabled={busy || !dirty} onClick={() => void save()}>
            {busy && <Spinner className="size-3.5" />}
            {busy ? t('Saving…', '保存中…') : t('Save', '保存')}
          </Button>
        </div>
      </div>
    </Section>
  );
}

function OverrideRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-3 max-sm:flex-col max-sm:items-stretch max-sm:gap-1.5">
      <span className="flex-1 text-ui-sm text-foreground-subtle">{label}</span>
      {children}
    </div>
  );
}

function StatsSection({ stats, session: s }: { stats?: SessionStats | null; session: Session }) {
  return (
    <Section title={t('Statistics', '统计')} description={t('Events CC Remote recorded for this session; subscription quotas are separate.', '此会话在 CC Remote 记录的事件；订阅额度另计。')}>
      {stats === undefined ? (
        <div className="flex h-20 items-center justify-center"><Spinner className="size-4 text-foreground-subtle" /></div>
      ) : stats === null ? (
        <p className="text-ui-sm text-foreground-subtle">{t('Statistics unavailable.', '统计暂不可用。')}</p>
      ) : (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Tile label={t('Turns', '轮次')} value={compactNumber(stats.turns)} />
          <Tile label={t('Cost (est.)', '费用（估算）')} value={hasRecordedCost(stats) ? costText(stats) : <span className="text-ui-sm font-normal text-foreground-subtle">{costText(stats)}</span>} />
          <Tile label={t('Run time', '执行耗时')} value={durationText(stats.durationMs / 1000)} />
          <Tile label={t('Tool calls', '工具调用')} value={compactNumber(stats.toolCalls)} />
          <Tile label={t('Input tokens', '输入 tokens')} value={compactNumber(stats.inputTokens)} />
          <Tile label={t('Output tokens', '输出 tokens')} value={compactNumber(stats.outputTokens)} />
          <Tile label={t('Cache read', '缓存读取')} value={compactNumber(stats.cacheReadTokens)} />
          <Tile label={t('Errors', '错误')} value={compactNumber(stats.errors)} tone={stats.errors > 0 ? 'bad' : undefined} />
          <p className="col-span-full text-ui-xs text-foreground-subtlest">
            {t(`Last recorded event ${agoText(stats.lastActivityAt || s.updatedAt)}`, `最后记录事件：${agoText(stats.lastActivityAt || s.updatedAt)}`)}
          </p>
        </div>
      )}
    </Section>
  );
}

function Tile({ label, value, tone }: { label: string; value: ReactNode; tone?: 'bad' }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 rounded-xl border border-border/70 bg-card px-3 py-2">
      <span className="truncate text-ui-xs text-foreground-subtle">{label}</span>
      <span className={cn('text-ui-lg font-semibold tabular-nums', tone === 'bad' && 'text-destructive')}>{value}</span>
    </div>
  );
}

function ManageSection({ session: s, onDeleted }: { session: Session; onDeleted: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <Section title={t('Manage', '管理')}>
      <GroupCard className="border-destructive/25">
        <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center">
          <div className="min-w-0 flex-1">
            <div className="text-ui-base font-medium">{t('Delete session', '删除会话')}</div>
            <div className="text-ui-sm text-foreground-subtle">{t("Removes it from CC Remote. Project files and the provider's own history stay.", '从 CC Remote 中移除。项目文件和提供方自己的历史记录会保留。')}</div>
          </div>
          <Button variant="destructive" size="lg" onClick={() => setOpen(true)}><Trash2 className="size-3.5" /> {t('Delete…', '删除…')}</Button>
        </div>
      </GroupCard>
      <DeleteSessionDialog session={s} open={open} onOpenChange={setOpen} onDeleted={onDeleted} />
    </Section>
  );
}
