// Where the host accepts connections: one port, and the addresses it listens on.
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/components/lib/utils';
import { useBackend } from '@/backend/backend';
import type { HostListener, HostSettings } from '@/backend/types';
import { STANDALONE, apiBase } from '@/lib/hosts';
import { t } from '@/lib/i18n';
import { ConfirmDialog, ErrorText, errorMessage } from '@/features/dialogs/common';
import { GroupCard, Row } from '@/features/dialogs/SurfaceShell';
import { GroupTitle, useReportDirty } from './parts';
import { listenChanged, listenDraft, listenExposed, listenHosts, listenImpact, listenPort, type ListenDraft, type ListenMode } from './listenState';

const kindText = (kind: string) => ({ lan: t('Private network', '局域网'), vpn: 'Tailscale / VPN', public: t('Public', '公网') }[kind] ?? kind);

const modes = (): [ListenMode, string, string][] => [
  ['local', t('This machine only', '仅本机'), '127.0.0.1'],
  ['lan', t('Local network', '局域网'), t('Every private IPv4 address, found when the host starts', '所有私有 IPv4 地址，宿主启动时自动识别')],
  ['pick', t('Selected addresses', '指定地址'), t('Choose from the network interfaces of the host', '从宿主的网卡地址中选择')],
  ['all4', t('All IPv4 addresses', '所有 IPv4 地址'), '0.0.0.0'],
  ['all6', t('All IPv4 and IPv6 addresses', '所有 IPv4 和 IPv6 地址'), '::'],
];

export function ListenGroup({ settings, listener, mobile, onSettings }: { settings: HostSettings; listener: HostListener; mobile: boolean; onSettings(v: HostSettings): void }) {
  const backend = useBackend();
  const [draft, setDraft] = useState<ListenDraft>(() => listenDraft(listener));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [saved, setSaved] = useState<{ moved?: string }>();

  const editable = settings.editable && listener.editable;
  const dirty = editable && listenChanged(draft, listener);
  useReportDirty('listen', dirty);
  const port = listenPort(draft);
  const portMoves = port !== listener.activePort;
  const exposed = listenExposed(draft, listener);
  const base = new URL(apiBase || location.origin, location.href).href;
  const impact = port ? listenImpact(base, draft, listener) : { kind: 'same' as const };
  const locked = !editable || busy;

  const edit = (patch: Partial<ListenDraft>) => { setDraft({ ...draft, ...patch }); setSaved(undefined); setError(''); };
  const toggle = (host: string, on: boolean) => edit({ picked: on ? [...draft.picked, host] : draft.picked.filter(h => h !== host) });
  const save = async () => {
    if (!port) return;
    setConfirm(false); setBusy(true); setError(''); setSaved(undefined);
    try {
      const v = await backend.saveHostSettings({ revision: settings.revision ?? '', listen: { port, hosts: listenHosts(draft), confirmExposure: exposed } });
      onSettings(v);
      if (v.listener) setDraft(listenDraft(v.listener));
      setSaved(impact.kind === 'moved' ? { moved: impact.url } : {});
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };

  const item = (host: string, label: string, detail: string) => (
    <label key={host} className={cn('flex min-h-9 items-center gap-3 py-1', mobile && 'min-h-11', !locked && 'cursor-pointer')}>
      <Checkbox disabled={locked} checked={draft.picked.includes(host)} onCheckedChange={on => toggle(host, on === true)} />
      <span className="min-w-0 flex-1 text-ui-sm [overflow-wrap:anywhere]">{label}</span>
      <span className="shrink-0 text-ui-xs text-foreground-subtle">{detail}</span>
    </label>
  );
  const interfaces = [...new Set(listener.addresses.map(a => a.interface))];
  const away = listenDraft(listener).picked.filter(h => h !== 'lan' && !listener.addresses.some(a => a.ip === h));

  return <>
    <GroupTitle>{t('Listening', '监听')}</GroupTitle>
    <p className="mb-2 px-1 text-ui-sm text-foreground-subtle [overflow-wrap:anywhere]">{t('In use: ', '正在监听：')}<span className="font-mono">{settings.listen.join(', ')}</span></p>
    {listener.activePort !== listener.port && listener.activePort > 0 && listener.editable && <p className="mb-2 px-1 text-ui-sm text-warning">{t(`Port ${listener.port} was taken when the host started, so it went back to ${listener.activePort}. Free the port and restart the host, or choose another one.`, `宿主启动时端口 ${listener.port} 已被占用，已退回到端口 ${listener.activePort}。请释放该端口后重启宿主，或改用其他端口。`)}</p>}
    {settings.editable && !listener.editable && <p className="mb-2 px-1 text-ui-sm text-foreground-subtle">{t('These addresses were set on the command line in a way this page cannot edit (several ports or host names). Change them on the host with ccr service config --listen.', '这些地址由命令行设置，包含多个端口或主机名等，无法在此修改。请在宿主机上用 ccr service config --listen 修改。')}</p>}
    {listener.editable && <GroupCard>
      <Row label={t('Port', '端口')} description={t('Used by every address below.', '下面所有地址共用。')}
        control={<Input size="lg" className={cn('w-32 font-mono max-sm:w-full', mobile && 'h-10 text-mobile-input-safe')} aria-label={t('Port', '端口')} aria-invalid={!port} inputMode="numeric" autoComplete="off" maxLength={5} disabled={locked} value={draft.port} onChange={e => edit({ port: e.target.value.replace(/\D/g, '') })} />}>
        {!port && <p className="text-ui-sm text-destructive">{t('Enter a port from 1 to 65535.', '请输入 1 到 65535 之间的端口。')}</p>}
      </Row>
      <Row stack label={t('Accept connections from', '监听范围')} description={t('This machine can always connect.', '本机始终可以连接。')}>
        <RadioGroup aria-label={t('Accept connections from', '监听范围')} className="gap-0" disabled={locked} value={draft.mode} onValueChange={mode => edit({ mode: mode as ListenMode })}>
          {modes().map(([mode, label, detail]) => <div key={mode}>
            <label className={cn('flex min-h-10 items-center gap-3 py-1.5', mobile && 'min-h-11', !locked && 'cursor-pointer')}>
              <RadioGroupItem value={mode} className="shrink-0" />
              <span className="min-w-0 flex-1"><span className="text-ui-base">{label}</span><span className="ml-2 text-ui-sm text-foreground-subtle">{detail}</span></span>
            </label>
            {mode === 'pick' && draft.mode === 'pick' && <div className="mb-2 ml-7 border-l border-border/60 pl-4">
              {item('lan', t('All private IPv4 addresses', '所有私有 IPv4 地址'), t('Automatic', '自动'))}
              {interfaces.map(name => <div key={name} role="group" aria-label={name}>
                <p className="mt-2 text-ui-xs text-foreground-subtle [overflow-wrap:anywhere]">{name}</p>
                {listener.addresses.filter(a => a.interface === name).map(a => item(a.ip, a.ip, kindText(a.kind)))}
              </div>)}
              {away.length > 0 && <div role="group" aria-label={t('Not available now', '当前不可用')}>
                <p className="mt-2 text-ui-xs text-foreground-subtle">{t('Saved, but the host does not have these addresses now', '已保存，但宿主当前没有这些地址')}</p>
                {away.map(ip => item(ip, ip, t('Not available now', '当前不可用')))}
              </div>}
              {!draft.picked.length && <p className="mt-1 text-ui-sm text-warning">{t('Select at least one address.', '请至少选择一个地址。')}</p>}
              {draft.picked.some(h => h.includes(':')) && <p className="mt-1 text-ui-sm text-foreground-subtle">{t('Public IPv6 addresses may change over time; the host then stops being reachable there.', '公网 IPv6 地址可能会定期变化，变化后将无法再通过原地址连接。')}</p>}
            </div>}
          </div>)}
        </RadioGroup>
      </Row>
    </GroupCard>}
    {listener.retained.length > 0 && <p className="mt-2 px-1 text-ui-sm text-foreground-subtle">{t(`${listener.retained.join(', ')} stays open on this machine until the host restarts, for terminals already attached.`, `${listener.retained.join('、')} 会在本机保留到宿主重启，供已接入的终端使用。`)}</p>}
    {editable && <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
      {saved && !dirty && <p role="status" className="mr-auto text-ui-sm text-success [overflow-wrap:anywhere]">{saved.moved
        ? STANDALONE ? t(`Saved and in use. Change this host's address to ${saved.moved} in the host list.`, `已保存并生效。请在宿主列表中把此宿主的地址改为 ${saved.moved}。`)
          : <>{t('Saved and in use. ', '已保存并生效。')}<a className="underline" href={saved.moved}>{t(`Open ${saved.moved}`, `打开 ${saved.moved}`)}</a></>
        : t('Saved and in use.', '已保存并生效。')}</p>}
      <Button variant="ghost" size="lg" disabled={!dirty || busy} onClick={() => { setDraft(listenDraft(listener)); setError(''); }}>{t('Revert', '还原')}</Button>
      <Button size="lg" disabled={!dirty || busy || !port || draft.mode === 'pick' && !draft.picked.length} onClick={() => setConfirm(true)}>{busy && <Spinner className="size-3.5" />}{t('Save', '保存')}</Button>
    </div>}
    {error && <div className="mt-2"><ErrorText>{error}</ErrorText></div>}

    <ConfirmDialog open={confirm} onOpenChange={setConfirm} destructive={exposed || portMoves || impact.kind === 'lost'}
      title={portMoves ? t(`Change the port to ${port}?`, `把端口改为 ${port}？`) : t('Change the listen addresses?', '修改监听地址？')}
      description={t('This takes effect at once, without restarting the host. If the host cannot listen as chosen, nothing changes.', '立即生效，无需重启宿主。如果端口被占用或地址无法监听，则保持原设置不变。')}
      confirmLabel={t('Save', '保存')} onConfirm={() => void save()}>
      <ul className="list-disc space-y-2 pl-5 text-ui-sm [overflow-wrap:anywhere]">
        {portMoves && <li>{t(`You may be unable to connect afterwards. Every device that uses port ${listener.activePort} has to change the host's address, and a firewall may block the new port.`, `修改后可能无法连接：使用端口 ${listener.activePort} 的所有设备都要更新宿主地址，防火墙也可能拦截新端口。`)}</li>}
        {impact.kind === 'moved' && <li>{t('This page will be disconnected. The new address is ', '此页面会断开连接，新地址是 ')}<span className="select-all font-mono">{impact.url}</span>{!STANDALONE && t('; you may have to enter the access token again there', '，在新地址可能需要重新输入访问令牌')}{t('.', '。')}</li>}
        {impact.kind === 'relayed' && <li>{t('You are connected through a proxy, tunnel or port forwarding. Point it at the new port, or this page stays disconnected.', '当前通过反向代理、隧道或端口转发连接，需要把它改为指向新端口，否则此页面将无法连接。')}</li>}
        {impact.kind === 'lost' && <li className="text-destructive">{t('The address you are using now is no longer listened on: this page will be disconnected. To undo it you need the host machine or another address.', '新设置不再监听你当前使用的地址，此页面会断开。之后只能在宿主机上或通过其他地址改回来。')}</li>}
        {exposed && <li>{t('The host becomes reachable from beyond private networks over unencrypted HTTP. The access token gives full control of this computer; use this only behind a firewall you trust.', '宿主可能被局域网以外的设备访问，且使用不加密的 HTTP。访问令牌等同于这台电脑的控制权，请只在防火墙可靠时使用。')}</li>}
        {!exposed && listenHosts(draft).length > 0 && <li>{t('Connections use unencrypted HTTP: only allow networks you trust.', '连接使用不加密的 HTTP，请只在可信网络中开放。')}</li>}
      </ul>
    </ConfirmDialog>
  </>;
}
