// Start settings that only a restart applies, and the restart itself.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Plus, RotateCw, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/components/lib/utils';
import { useBackend } from '@/backend/backend';
import type { HostLanguage, HostSettings, HostSettingsWrite } from '@/backend/types';
import { t } from '@/lib/i18n';
import { ConfirmDialog, ErrorText, SimpleSelect, errorMessage, errorStatus } from '@/features/dialogs/common';
import { GroupCard, Row } from '@/features/dialogs/SurfaceShell';
import { GroupTitle, useReportDirty } from './parts';
import { envNameLocked, envNameProblem } from './hostConfigState';

const neededText = (name: string) => ({
  lang: t('language', '宿主语言'), 'project-shell': t('project terminals', '项目终端'), env: t('environment variables', '环境变量'),
  claude: 'Claude Code', codex: 'Codex', 'claude-config-dir': t('Claude directory', 'Claude 配置目录'), 'codex-home': t('Codex directory', 'Codex 主目录'),
}[name] ?? name);

export function HostStartGroup({ settings, mobile, save }: { settings: HostSettings; mobile: boolean; save(change: Omit<HostSettingsWrite, 'revision'>): Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ at: 'start' | 'env'; text: string }>();
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState('');
  useReportDirty('host-env', editing && !!(name || value));

  const run = async (at: 'start' | 'env', change: Omit<HostSettingsWrite, 'revision'>) => {
    setBusy(true); setError(undefined);
    try { await save(change); return true; }
    catch (e) { setError({ at, text: errorMessage(e) }); return false; }
    finally { setBusy(false); }
  };
  const close = () => { setEditing(false); setName(''); setValue(''); setError(undefined); };
  const problem = name ? envNameProblem(name) : undefined;
  const problemText = problem === 'proxy' ? t('Set proxies under Network & access.', '代理请在「网络与访问」中设置。')
    : problem === 'host' ? t('CC_REMOTE_ variables can only be changed on the host machine.', 'CC_REMOTE_ 开头的变量只能在宿主机上修改。')
      : problem === 'invalid' ? t('Use letters, digits and underscores, not starting with a digit.', '只能使用字母、数字和下划线，且不能以数字开头。') : '';
  const field = cn('w-full font-mono', mobile && 'h-10 text-mobile-input-safe');

  return <>
    <GroupTitle>{t('Language and terminals', '语言与终端')}</GroupTitle>
    <p className="mb-2 px-1 text-ui-sm text-foreground-subtle">{t('Changes here and to environment variables apply when the host restarts.', '此处和环境变量的修改在宿主重启后生效。')}</p>
    <GroupCard>
      <Row label={t('Host language', '宿主语言')} description={t('For the host, the command line and pages that have not chosen a language of their own.', '用于宿主、命令行，以及没有单独选择语言的网页。')}
        control={<SimpleSelect ariaLabel={t('Host language', '宿主语言')} disabled={busy} value={settings.language ?? 'auto'} onChange={v => void run('start', { language: v as HostLanguage })}
          options={[{ value: 'auto', label: t('System language', '跟随系统') }, { value: 'zh', label: '简体中文' }, { value: 'en', label: 'English' }]} />} />
      <Row inline label={t('Project terminals', '项目终端')} description={settings.projectShellLocked
        ? t('Turned off on the host machine and can only be turned on there.', '已在宿主机上关闭，只能在宿主机上开启。')
        : t('Terminals in project folders and ccr run.', '在项目目录中打开终端，以及 ccr run。')}
        control={<Switch aria-label={t('Project terminals', '项目终端')} disabled={busy || settings.projectShellLocked} checked={!!settings.projectShell} onCheckedChange={projectShell => void run('start', { projectShell })} />} />
    </GroupCard>
    {error?.at === 'start' && <div className="mt-2"><ErrorText>{error.text}</ErrorText></div>}

    <GroupTitle>{t('Environment variables', '环境变量')}</GroupTitle>
    <p className="mb-2 px-1 text-ui-sm text-foreground-subtle">{t('Passed to the host and the sessions and terminals it starts. Saved values are never shown.', '传给宿主及其启动的会话和终端。已保存的值不会显示。')}</p>
    <GroupCard>
      {settings.envNames.map(n => <div key={n} className="flex min-h-12 items-center gap-2 border-t border-border/60 px-4 py-2 first:border-t-0">
        <span className="min-w-0 flex-1 font-mono text-ui-sm [overflow-wrap:anywhere]">{n}</span>
        {envNameLocked(n) ? <span className="text-ui-xs text-foreground-subtlest">{t('Host machine only', '仅宿主机可改')}</span> : <>
          <Button variant="ghost" size="sm" disabled={busy} aria-label={t(`Replace the value of ${n}`, `更换 ${n} 的值`)} onClick={() => { setEditing(true); setName(n); setValue(''); setError(undefined); }}>{t('Replace', '更换')}</Button>
          <Button variant="ghost" size="icon-sm" disabled={busy} aria-label={t(`Remove ${n}`, `删除 ${n}`)} onClick={() => setRemoving(n)}><Trash2 className="size-4" /></Button>
        </>}
      </div>)}
      {editing ? <form className="flex flex-col gap-2 border-t border-border/60 px-4 py-3 first:border-t-0" onSubmit={e => {
        e.preventDefault();
        if (name && value && !problem) void run('env', { env: { set: { [name]: value } } }).then(ok => { if (ok) close(); });
      }}>
        <Input size="lg" className={field} aria-label={t('Variable name', '变量名')} placeholder="NAME" autoComplete="off" autoCapitalize="off" spellCheck={false} disabled={busy} readOnly={settings.envNames.includes(name)} value={name} onChange={e => setName(e.target.value.trim())} />
        <Input size="lg" className={field} type="password" aria-label={t('Value', '值')} placeholder={t('Value', '值')} autoComplete="new-password" disabled={busy} value={value} onChange={e => setValue(e.target.value)} />
        {problemText && <p className="text-ui-sm text-warning">{problemText}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="lg" disabled={busy} onClick={close}>{t('Cancel', '取消')}</Button>
          <Button type="submit" size="lg" disabled={busy || !name || !value || !!problem}>{busy && <Spinner className="size-3.5" />}{t('Save', '保存')}</Button>
        </div>
      </form> : <button type="button" disabled={busy} onClick={() => setEditing(true)} className="flex w-full items-center gap-2 border-t border-border/60 px-4 py-3 text-left text-ui-base first:border-t-0 hover:bg-surface-hover">
        <Plus className="size-4 text-foreground-subtle" />{t('Add a variable', '添加变量')}
      </button>}
    </GroupCard>
    {error?.at === 'env' && <div className="mt-2"><ErrorText>{error.text}</ErrorText></div>}
    <ConfirmDialog open={!!removing} onOpenChange={o => { if (!o) setRemoving(''); }} destructive busy={busy} title={t(`Remove ${removing}?`, `删除 ${removing}？`)}
      description={t('Its value cannot be recovered here. It stops being passed on after the host restarts.', '删除后无法在此找回它的值。宿主重启后不再传给会话。')}
      confirmLabel={t('Remove', '删除')} onConfirm={() => { const n = removing; void run('env', { env: { remove: [n] } }).finally(() => setRemoving('')); }} />
  </>;
}

/** onlyWhenNeeded: stays away until something waits for a restart. */
export function HostRestartGroup({ settings, onSettings, onlyWhenNeeded, children }: { settings: HostSettings; onSettings(v: HostSettings): void; onlyWhenNeeded?: boolean; children?: ReactNode }) {
  const backend = useBackend();
  const restart = settings.restart;
  const [phase, setPhase] = useState<'' | 'asking' | 'waiting' | 'restarting' | 'done' | 'slow'>('');
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState('');
  const before = useRef('');
  const show = useRef(onSettings);
  show.current = onSettings;
  const polling = phase === 'waiting' || phase === 'restarting' || phase === 'slow' || phase === '' && !!restart?.pending;

  useEffect(() => {
    if (!polling) return;
    before.current ||= restart?.startedAt ?? '';
    let live = true, timer = 0;
    const began = Date.now();
    const tick = async () => {
      try {
        const v = await backend.hostSettings();
        if (!live) return;
        if (v?.restart) {
          show.current(v);
          if (v.restart.startedAt !== before.current) { before.current = ''; setPhase('done'); return; }
        }
      } catch { /* The host is down while it restarts. */ }
      if (!live) return;
      if (phase === 'restarting' && Date.now() - began > 90_000) { setPhase('slow'); return; }
      timer = window.setTimeout(tick, phase === 'restarting' ? 1500 : 5000);
    };
    timer = window.setTimeout(tick, 1500);
    return () => { live = false; window.clearTimeout(timer); };
  }, [backend, polling, phase]);

  if (!restart?.available || !backend.restartHost) return null;
  if (onlyWhenNeeded && !restart.needed.length && !restart.pending && !phase) return null;
  const refresh = async () => { const v = await backend.hostSettings(); if (v) onSettings(v); return v; };
  const ask = async (when: 'idle' | 'now') => {
    const old = phase;
    setPhase('asking'); setError(''); before.current = restart.startedAt;
    try {
      const r = await backend.restartHost!(when, restart.busy);
      setConfirm(false);
      setPhase(r.status);
    } catch (e) {
      setPhase(old); setError(errorMessage(e));
      // More sessions became busy: show them and let the user decide again.
      if (errorStatus(e) === 409) await refresh().catch(() => {});
    }
  };
  const openNow = async () => { setError(''); await refresh().catch(() => {}); setConfirm(true); };
  const waiting = phase === 'waiting' || phase === '' && restart.pending;
  const working = phase === 'asking' || phase === 'restarting';
  const text = phase === 'restarting' ? t('Restarting… This page reconnects by itself.', '正在重启…完成后此页面会自动重新连接。')
    : phase === 'slow' ? t('The host has not come back yet. Check it on the host machine if this lasts.', '宿主还没有恢复。如果一直连不上，请到宿主机上检查。')
      : waiting ? t('Restarts by itself once no session is busy.', '没有忙碌的会话时会自动重启。')
        : restart.needed.length ? t(`Waiting for a restart: ${restart.needed.map(neededText).join(', ')}.`, `等待重启后生效：${restart.needed.map(neededText).join('、')}。`)
          : phase === 'done' ? t('Restarted.', '已重启。') : t('Terminal sessions come back by themselves afterwards.', '重启后终端会话会自动恢复。');

  return <>
    <GroupTitle>{children ? t('Service', '宿主服务') : t('Restart', '重启')}</GroupTitle>
    <GroupCard>
      <Row label={<span className="inline-flex items-center gap-2">{(working || waiting) && <Spinner className="size-3.5" />}{t('Restart the host', '重启宿主')}</span>}
        description={<span role="status" className={cn(!working && !waiting && (restart.needed.length > 0 || phase === 'slow') && 'text-warning')}>{text}</span>}
        control={<div className="flex flex-wrap justify-end gap-2">
          {!waiting && <Button variant="outline" size="lg" disabled={working} onClick={() => void ask('idle')}><RotateCw className="size-3.5" />{t('Restart when idle', '空闲后重启')}</Button>}
          <Button variant="ghost" size="lg" disabled={working} onClick={() => void openNow()}>{t('Restart now', '立即重启')}</Button>
        </div>} />
      {children}
    </GroupCard>
    {error && !confirm && <div className="mt-2"><ErrorText>{error}</ErrorText></div>}
    <ConfirmDialog open={confirm} onOpenChange={o => { if (!o && phase !== 'asking') { setConfirm(false); setError(''); } }} destructive busy={phase === 'asking'} title={t('Restart now?', '立即重启？')}
      description={restart.busy.length ? t('These sessions are working and will be interrupted. Open project terminals close too.', '以下会话正在运行，将被中断。打开的项目终端也会关闭。') : t('No session is working. Open project terminals will close.', '没有正在运行的会话。打开的项目终端会关闭。')}
      confirmLabel={t('Restart now', '立即重启')} onConfirm={() => void ask('now')}>
      {restart.busy.length > 0 && <ul className="max-h-48 list-disc space-y-1 overflow-y-auto pl-5 text-ui-sm">{restart.busy.map((title, i) => <li key={i} className="[overflow-wrap:anywhere]">{title}</li>)}</ul>}
      <ErrorText>{error}</ErrorText>
    </ConfirmDialog>
  </>;
}
