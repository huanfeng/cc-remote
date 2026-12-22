// How the host was started: its outbound proxy and allowed web frontends can be
// changed here, the rest is shown with where each value comes from.
import { useEffect, useState } from 'react';
import { CircleCheck, CircleX } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/components/lib/utils';
import { useBackend } from '@/backend/backend';
import type { HostSettings, HostSettingsWrite, ProxyTestResult } from '@/backend/types';
import { t } from '@/lib/i18n';
import { ConfirmDialog, ErrorText, errorMessage } from '@/features/dialogs/common';
import { GroupCard, InfoRow, Row } from '@/features/dialogs/SurfaceShell';
import { UsageQueryGroup } from './UsageQueryGroup';
import { HostRestartGroup, HostStartGroup } from './HostStartGroup';
import { GroupTitle, SectionHeader, useReportDirty } from './parts';
import { originList, proxyActive, proxyChanged, proxyDraft, proxyValues, usesSocks, type ProxyDraft } from './hostConfigState';

const sourceText = (source: string) => ({
  service: t('Saved', '已保存'), flag: t('Command line', '命令行'), environment: t('Environment', '环境变量'), default: t('Automatic', '自动'),
}[source] ?? source);

const factLabel = (key: string) => ({
  dataDir: t('Data directory', '数据目录'), logFile: t('Log file', '日志文件'),
  claude: 'Claude Code', claudeConfigDir: t('Claude directory', 'Claude 配置目录'),
  codex: 'Codex', codexHome: t('Codex directory', 'Codex 主目录'), agy: 'Antigravity', ccSwitchDb: t('CC-Switch database', 'CC-Switch 数据库'),
  language: t('Host language', '宿主语言'), projectShell: t('Project terminals', '项目终端'), allowInsecureRemote: t('All interfaces', '允许所有网卡'),
}[key] ?? key);

const factValue = (key: string, value: string) => key === 'language' ? ({ zh: '简体中文', en: 'English' }[value] ?? value)
  : value === 'on' ? t('On', '开启') : value === 'off' ? t('Off', '关闭') : value;

export function HostConfigSection({ mobile }: { mobile: boolean }) {
  const backend = useBackend();
  const [settings, setSettings] = useState<HostSettings | null>();
  const [proxy, setProxy] = useState<ProxyDraft>();
  const [origins, setOrigins] = useState('');
  const [busy, setBusy] = useState<'' | 'proxy' | 'origins' | 'test'>('');
  const [error, setError] = useState<{ at: 'load' | 'proxy' | 'origins'; text: string }>();
  const [notice, setNotice] = useState<'' | 'proxy' | 'origins'>('');
  const [confirm, setConfirm] = useState<'' | 'proxy' | 'origins'>('');
  const [results, setResults] = useState<ProxyTestResult[]>();

  useEffect(() => {
    let live = true;
    backend.hostSettings().then(v => {
      if (!live) return;
      setSettings(v ?? null);
      if (v) { setProxy(proxyDraft(v.proxy)); setOrigins(v.allowOrigins.join('\n')); }
    }, e => { if (live) setError({ at: 'load', text: errorMessage(e) }); });
    return () => { live = false; };
  }, [backend]);

  const proxyDirty = !!settings && !!proxy && proxyChanged(proxy, settings.proxy);
  const originsDirty = !!settings && originList(origins).join('\n') !== settings.allowOrigins.join('\n');
  useReportDirty('host-config', proxyDirty || originsDirty);

  const save = async (part: 'proxy' | 'origins') => {
    if (!settings || !proxy) return;
    setConfirm(''); setBusy(part); setError(undefined); setNotice('');
    try {
      const v = await backend.saveHostSettings({ revision: settings.revision ?? '', ...(part === 'proxy' ? { proxy: proxyValues(proxy) } : { allowOrigins: originList(origins) }) });
      setSettings(v);
      // The other group may hold edits of its own.
      if (part === 'proxy') setProxy(proxyDraft(v.proxy)); else setOrigins(v.allowOrigins.join('\n'));
      setNotice(part);
    } catch (e) { setError({ at: part, text: errorMessage(e) }); }
    finally { setBusy(''); }
  };
  // Rethrows: the group that asked shows the error next to its control.
  const saveNow = async (change: Omit<HostSettingsWrite, 'revision'>) => { setSettings(await backend.saveHostSettings({ revision: settings?.revision ?? '', ...change })); };
  const test = async () => {
    if (!proxy) return;
    setBusy('test'); setError(undefined); setResults(undefined);
    try { setResults(await backend.testHostProxy(proxyValues(proxy))); }
    catch (e) { setError({ at: 'proxy', text: errorMessage(e) }); }
    finally { setBusy(''); }
  };
  const edit = (patch: Partial<ProxyDraft>) => { if (proxy) { setProxy({ ...proxy, ...patch }); setResults(undefined); setNotice(''); } };

  const header = !mobile && <SectionHeader title={t('Host configuration', '宿主配置')} description={t('How the connected host reaches the internet and how it was started. Changes apply to everyone using it. The access token is only available on the host machine.', '所连接宿主的网络代理与启动参数，修改对所有使用者生效。访问令牌只能在宿主机上获取。')} />;
  if (settings === undefined) return <div>{header}{error ? <ErrorText>{error.text}</ErrorText> : <div className="flex h-24 items-center justify-center"><Spinner className="size-4 text-foreground-subtle" /></div>}</div>;
  if (!settings || !proxy) return <div>{header}<p className="text-ui-sm text-foreground-subtle">{t('Update the host to view and change its configuration here.', '请升级宿主后在此查看和修改配置。')}</p></div>;

  const editsStart = settings.editable && !!settings.restart;
  const locked = !settings.editable || !!busy;
  const values = proxyValues(proxy);
  const field = cn('w-72 font-mono max-sm:w-full', mobile && 'h-10 text-mobile-input-safe');
  const address = (key: 'https' | 'http' | 'all', label: string, description?: string) => (
    <Row label={label} description={description} control={<Input size="lg" className={field} aria-label={label} inputMode="url" autoComplete="off" spellCheck={false} disabled={locked}
      placeholder="http://127.0.0.1:7890" value={proxy[key]} onChange={e => edit({ [key]: e.target.value })} />} />
  );
  const status = settings.proxy.source === 'none' ? t('No proxy: the host connects directly.', '未设置代理，宿主直接连接。')
    : settings.proxy.source === 'service' ? t('In use, from the saved host configuration.', '正在使用，来自已保存的宿主配置。')
      : t('In use, inherited from the environment the host was started in.', '正在使用，继承自宿主启动时的环境变量。');

  return (
    <div>
      {header}
      {!settings.editable && <p className="mb-4 rounded-lg bg-surface px-3 py-2 text-ui-sm text-foreground-subtle">{t('Read-only: this host was started from a command line, not by the background service. Change its flags or environment instead.', '只读：此宿主由命令行启动，不是后台服务。请修改启动它的参数或环境变量。')}</p>}

      <HostRestartGroup settings={settings} onSettings={setSettings} />

      <GroupTitle>{t('Network proxy', '网络代理')}</GroupTitle>
      <p className="mb-2 px-1 text-ui-sm text-foreground-subtle">{status}</p>
      <GroupCard>
        {address('https', proxy.separate ? t('HTTPS proxy', 'HTTPS 代理') : t('Proxy address', '代理地址'), t('Used by the host and by Claude Code, Codex and terminals it starts. Empty connects directly.', '宿主及其启动的 Claude Code、Codex 和终端都使用它。留空则直接连接。'))}
        {proxy.separate && address('http', t('HTTP proxy', 'HTTP 代理'))}
        {proxy.separate && address('all', t('Fallback proxy', '备用代理'), t('ALL_PROXY: used where the two above are empty.', 'ALL_PROXY：上面两项为空时使用。'))}
        <Row label={t('Exceptions', '代理例外')} description={t('Addresses reached directly, separated by commas. This machine is always included.', '直接连接的地址，用逗号分隔。本机地址会自动加入。')}
          control={<Input size="lg" className={field} aria-label={t('Exceptions', '代理例外')} autoComplete="off" spellCheck={false} disabled={locked} placeholder="localhost,192.168.0.0/16,.lan" value={proxy.no} onChange={e => edit({ no: e.target.value })} />} />
        <Row inline label={t('Set HTTP and HTTPS separately', '分别设置 HTTP 与 HTTPS')} control={<Switch aria-label={t('Set HTTP and HTTPS separately', '分别设置 HTTP 与 HTTPS')} disabled={locked} checked={proxy.separate} onCheckedChange={separate => edit(separate ? { separate, http: proxy.https } : { separate })} />} />
      </GroupCard>
      {usesSocks(values) && <p className="mt-2 px-1 text-ui-sm text-warning">{t('Claude Code does not support SOCKS proxies. Use the HTTP port of your proxy program for its sessions.', 'Claude Code 不支持 SOCKS 代理，其会话请使用代理软件的 HTTP 端口。')}</p>}
      {settings.proxy.claudeOverrides.length > 0 && <p className="mt-2 px-1 text-ui-sm text-warning">{t(`Claude Code's own settings.json also sets ${settings.proxy.claudeOverrides.join(', ')}; its sessions use that value.`, `Claude Code 自己的 settings.json 也设置了 ${settings.proxy.claudeOverrides.join('、')}，其会话以那里的值为准。`)}</p>}
      {results && <ul aria-label={t('Connection test', '连接测试')} className="mt-3 space-y-1.5 px-1 text-ui-sm">
        {results.map(r => <li key={r.id} className="flex items-start gap-2">
          {r.ok ? <CircleCheck className="mt-0.5 size-4 shrink-0 text-success" /> : <CircleX className="mt-0.5 size-4 shrink-0 text-destructive" />}
          <span className="min-w-0 [overflow-wrap:anywhere]"><span className="font-medium">{r.name}</span>
            <span className="ml-2 text-foreground-subtle">{r.proxied ? t('via proxy', '经代理') : t('direct', '直连')} · {r.ok ? `${r.latencyMs} ms` : r.error}</span></span>
        </li>)}
      </ul>}
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        {notice === 'proxy' && !proxyDirty && <p role="status" className="mr-auto text-ui-sm text-success">{t('Saved and in use. Managed sessions switch on their next message, terminals when they next start.', '已保存并生效。托管会话在下一条消息时切换，终端在下次启动时切换。')}</p>}
        <Button variant="outline" size="lg" disabled={!!busy} onClick={() => void test()}>{busy === 'test' && <Spinner className="size-3.5" />}{t('Test connection', '测试连接')}</Button>
        <Button variant="ghost" size="lg" disabled={!proxyDirty || !!busy} onClick={() => { setProxy(proxyDraft(settings.proxy)); setResults(undefined); }}>{t('Revert', '还原')}</Button>
        <Button size="lg" disabled={!proxyDirty || locked} onClick={() => { if (proxyActive(values)) setConfirm('proxy'); else void save('proxy'); }}>{busy === 'proxy' && <Spinner className="size-3.5" />}{t('Save', '保存')}</Button>
      </div>
      {error?.at === 'proxy' && <div className="mt-2"><ErrorText>{error.text}</ErrorText></div>}

      <GroupTitle>{t('Allowed web frontends', '允许的网页前端')}</GroupTitle>
      <GroupCard>
        <Row stack label={t('Web addresses', '网页地址')} description={t('Separately deployed frontends that may use this host, one per line. The page served by the host itself needs no entry.', '允许使用此宿主的独立网页前端，每行一个。宿主自带的网页无需填写。')}>
          <textarea aria-label={t('Web addresses', '网页地址')} rows={3} spellCheck={false} disabled={locked} value={origins} placeholder="https://ccr.example.com"
            className={cn('w-full rounded-md border border-border bg-transparent px-3 py-2 font-mono text-ui-sm', mobile && 'text-mobile-input-safe')} onChange={e => { setOrigins(e.target.value); setNotice(''); }} />
          {settings.envOrigins.length > 0 && <p className="mt-2 text-ui-sm text-foreground-subtle">{t(`Also allowed by CC_REMOTE_ALLOW_ORIGINS: ${settings.envOrigins.join(', ')}`, `环境变量 CC_REMOTE_ALLOW_ORIGINS 另外允许：${settings.envOrigins.join('、')}`)}</p>}
        </Row>
      </GroupCard>
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        {notice === 'origins' && !originsDirty && <p role="status" className="mr-auto text-ui-sm text-success">{t('Saved and in use.', '已保存并生效。')}</p>}
        <Button variant="ghost" size="lg" disabled={!originsDirty || !!busy} onClick={() => setOrigins(settings.allowOrigins.join('\n'))}>{t('Revert', '还原')}</Button>
        <Button size="lg" disabled={!originsDirty || locked} onClick={() => setConfirm('origins')}>{busy === 'origins' && <Spinner className="size-3.5" />}{t('Save', '保存')}</Button>
      </div>
      {error?.at === 'origins' && <div className="mt-2"><ErrorText>{error.text}</ErrorText></div>}

      <UsageQueryGroup />

      {editsStart && <HostStartGroup settings={settings} mobile={mobile} save={saveNow} />}

      <GroupTitle>{t('Start settings', '启动参数')}</GroupTitle>
      <GroupCard>
        <InfoRow label={t('Listening on', '监听地址')} mono>{settings.listen.join(', ')}</InfoRow>
        {settings.facts.filter(f => !editsStart || f.key !== 'language' && f.key !== 'projectShell').map(f => <InfoRow key={f.key} label={factLabel(f.key)}>
          <span className={cn('[overflow-wrap:anywhere]', /[\\/]/.test(f.value) && 'font-mono text-ui-sm')}>{factValue(f.key, f.value)}</span>
          <span className="ml-2 whitespace-nowrap text-ui-xs text-foreground-subtlest">{sourceText(f.source)}</span>
        </InfoRow>)}
        {!editsStart && settings.envNames.length > 0 && <InfoRow label={t('Other variables', '其他环境变量')} mono>{settings.envNames.join(', ')}</InfoRow>}
      </GroupCard>

      <ConfirmDialog open={confirm === 'proxy'} onOpenChange={o => { if (!o) setConfirm(''); }} title={t('Use this proxy?', '使用此代理？')}
        description={t('The host and every new session will send their traffic through it. If it does not work, sessions cannot reach their service; this page stays reachable.', '宿主和之后启动的会话都会经由它访问网络。代理不可用时会话将无法连接服务，但此页面仍可访问。')}
        confirmLabel={t('Save', '保存')} onConfirm={() => void save('proxy')} />
      <ConfirmDialog open={confirm === 'origins'} onOpenChange={o => { if (!o) setConfirm(''); }} title={t('Change the allowed frontends?', '修改允许的网页前端？')}
        description={t('A listed site can use this host with the access token entered there; list only sites you control. Pages on removed sites lose their connection.', '列出的网站可以用在其中输入的访问令牌使用此宿主，请只填写你自己控制的网站。被移除网站上的页面会断开连接。')}
        confirmLabel={t('Save', '保存')} onConfirm={() => void save('origins')} />
    </div>
  );
}
