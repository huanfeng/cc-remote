// The standalone page while it is not connected: what the page is, with a
// button to add a host, or the current host's connection state. It never opens
// the add form by itself: on an unsteady network the page would sit on a form
// asking for the token again. An unreachable host is tried again every 10 s.
import { useState } from 'react';
import { ArrowRight, Pencil, Plus, RefreshCw, Wifi } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/components/lib/utils';
import { useIsMobile } from '@/lib/hooks';
import { currentHost, loadHosts, shownAddress, shownColor, shownIcon, shownName, switchHost } from '@/lib/hosts';
import { t } from '@/lib/i18n';
import { ErrorText } from '@/features/dialogs/common';
import { HostGlyph } from '@/features/settings/parts';
import { AuthFrame } from '@/features/auth/AuthFrame';
import { SafetyNotice, useSafetyAck } from '@/features/auth/SafetyNotice';
import { useConnection } from '@/features/auth/connection';
import { HostFormDialog } from './HostForm';
import { MobileServerManagerButton } from './MobileServerManagerButton';
import { ConnectionLogPanel, ConnectionSteps } from './ConnectionLogPanel';
import { ConnectionAddresses } from '@/features/settings/ConnectionAddresses';
import { requestLocalNetwork, useLocalNetwork } from '@/platform/mobileLocalNetwork';
import { AllowHint, HideAddressesButton, useHiddenAddresses } from './parts';
import { DESKTOP } from '@/platform/desktop';
import { NATIVE } from '@/platform/runtime';
import { LocalServicePanel } from '@/features/desktop/LocalService';
import { openDesktopAbout } from '@/platform/desktopUpdate';

/** The desktop app's card for the service on this computer. */
function ThisComputer() {
  return (
    <div className="rounded-xl border border-border/70 bg-surface px-4 py-3">
      <div className="mb-2 text-ui-sm font-medium">{t('This computer', '本机服务')}</div>
      <LocalServicePanel connectLabel={t('Connect to this computer', '连接本机宿主')} />
    </div>
  );
}

export function StandaloneHome({ choose = false }: { choose?: boolean }) {
  const [form, setForm] = useState<'' | 'add' | 'edit'>('');
  const safety = useSafetyAck();
  const [hidden, setHidden] = useHiddenAddresses();
  const mobile = useIsMobile();
  const phase = useConnection(s => s.phase);
  const error = useConnection(s => s.error);
  const retrying = useConnection(s => s.retrying);
  const token = useConnection(s => s.token);
  const retry = useConnection(s => s.retry);
  const lanBlocked = useLocalNetwork(s => s.blocked);
  const lanState = useLocalNetwork(s => s.state);
  const host = choose ? undefined : currentHost;
  const others = loadHosts().hosts.filter(x => x.id !== host?.id);
  const big = cn(mobile && 'h-10');

  const dialog = (
    <HostFormDialog open={!!form} onOpenChange={open => { if (!open) setForm(''); }} editing={form === 'edit' ? host : undefined} mobile={mobile} />
  );

  if (!host) {
    return (
      <AuthFrame wide>
        <div className="flex flex-col gap-5">
          <div className="pr-20">
            <HostGlyph icon="logo" color="#293c2e" className="size-11 rounded-xl [&_svg]:size-5" />
            <h1 className="mt-3 text-ui-xl font-semibold tracking-tight">CC Remote</h1>
            <p className="mt-1 text-ui-sm leading-5 text-foreground-subtle">
              {DESKTOP
                ? t('Use Claude Code and Codex on your computers: follow sessions, send messages, answer approvals and questions. Connect to the cc-remote host on this computer, or add hosts elsewhere.', '使用你电脑上的 Claude Code 与 Codex：查看会话、发送消息、回答审批和提问。可以连接本机的 cc-remote 宿主，也可以添加其它电脑上的宿主。')
                : t('Use Claude Code on your computer from this browser: follow sessions, send messages, answer approvals and questions. This page is only the frontend; it keeps the hosts you add and their tokens on this device.', '在这个浏览器里使用你电脑上的 Claude Code：查看会话、发送消息、回答审批和提问。此页面只是前端，你添加的宿主和令牌只保存在本设备。')}
            </p>
          </div>
          {DESKTOP && <ThisComputer />}
          {choose && others.length > 0 && <div className="flex flex-col gap-1">
            <span className="mb-1 text-ui-xs font-medium text-foreground-subtlest">{t('Open a host in a tab', '在标签页中打开宿主')}</span>
            {others.map(x => <button key={x.id} type="button" onClick={() => switchHost(x.id)} className="flex items-center gap-2.5 rounded-lg px-2 py-2 text-left hover:bg-surface-hover">
              <HostGlyph icon={shownIcon(x) || 'logo'} color={shownColor(x)} className="size-6 rounded-md [&_svg]:size-3.5" />
              <span className="min-w-0 flex-1 truncate text-ui-sm">{shownName(x)}</span><ArrowRight className="size-3.5 text-foreground-subtle" />
            </button>)}
          </div>}
          {DESKTOP && <Button variant="ghost" className="self-start" onClick={openDesktopAbout}>{t('About & updates', '关于与更新')}</Button>}
          {!DESKTOP && <ol className="flex flex-col gap-2 text-ui-sm">
            {[
              t('Run a cc-remote host on the computer with Claude Code.', '在装有 Claude Code 的电脑上运行 cc-remote 宿主。'),
              ...(!NATIVE ? [t('Let this page in on the host (below).', '在宿主上允许本页面访问（见下方）。')] : []),
              t('Add the host here with its address and access token.', '在这里添加宿主，填写地址和访问令牌。'),
            ].map((step, i) => (
              <li key={step} className="flex items-start gap-2.5">
                <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-surface text-ui-xs font-medium text-foreground-subtle">{i + 1}</span>
                <span className="leading-5">{step}</span>
              </li>
            ))}
          </ol>}
          {safety.show && <SafetyNotice checked={safety.ack} onChange={safety.setAck} />}
          <Button size="lg" variant={DESKTOP ? 'outline' : 'default'} className={cn('w-full', big)} disabled={!safety.ack} onClick={() => setForm('add')}>
            {DESKTOP ? t('Add a host by address', '按地址添加宿主') : t('Add a host', '添加宿主')}<ArrowRight className="size-4" />
          </Button>
          {!NATIVE && <AllowHint />}
        </div>
        {dialog}
      </AuthFrame>
    );
  }

  const connecting = phase === 'connecting' && !error;
  // A host whose token was refused (or cleared): only editing it helps.
  const noToken = !token;
  return (
    <AuthFrame wide>
      <div className="flex flex-col gap-5">
        {/* The card's language switch sits in its top-right corner: keep the server button clear of it. */}
        <div className="flex items-center justify-between pr-28">
          <span className="text-ui-xs font-medium text-foreground-subtlest">CC Remote</span>
          <MobileServerManagerButton />
        </div>
        <div className="flex items-center gap-3">
          <HostGlyph icon={shownIcon(host) || 'logo'} color={shownColor(host)} className="size-10 rounded-xl" />
          <div className="min-w-0 flex-1">
            <div className="truncate text-ui-lg font-semibold">{shownName(host)}</div>
            <div className="truncate text-ui-sm text-foreground-subtlest">{shownAddress(host.entry || host.url, hidden)}</div>
          </div>
          <HideAddressesButton hidden={hidden} set={setHidden} />
        </div>

        {lanBlocked && (
          <div role="alert" className="flex flex-col gap-2 rounded-lg border border-warning/40 bg-warning-surface px-3 py-2.5 text-ui-sm">
            <p className="leading-5">{t(
              'Android has not allowed this app on the local network, so a host at a local address (192.168.x.x, 10.x.x.x, .local) never answers here, even though a browser reaches it.',
              '系统未允许本应用访问局域网，所以局域网地址（192.168.x.x、10.x.x.x、.local 等）上的宿主在这里会一直连接超时，即使浏览器能打开。')}</p>
            <Button size="sm" className="self-start" onClick={() => void requestLocalNetwork().then(ok => { if (ok) retry(); })}>
              <Wifi className="size-4" />{lanState === 'denied' ? t('Allow in app settings', '去应用设置中允许') : t('Allow local network access', '允许访问局域网')}
            </Button>
          </div>
        )}

        {connecting ? (
          <ConnectionSteps />
        ) : (
          <div className="flex flex-col gap-1.5">
            <ErrorText>{error || (noToken ? t('Signed out of this host. Edit it to enter its access token.', '已退出此宿主。编辑宿主以重新输入访问令牌。') : '')}</ErrorText>
            {retrying && <p className="text-ui-xs text-foreground-subtlest">{t('Trying again every 10 seconds; the page opens by itself once the host answers.', '每 10 秒自动重试，宿主恢复后自动进入。')}</p>}
            <ConnectionSteps header={false} />
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          {!noToken && (
            <Button size="lg" className={big} disabled={phase === 'connecting'} onClick={retry}>
              {phase === 'connecting' ? <Spinner className="size-3.5" /> : <RefreshCw className="size-4" />}{t('Try again now', '立即重试')}
            </Button>
          )}
          <Button variant={noToken ? 'default' : 'outline'} size="lg" className={big} onClick={() => setForm('edit')}>
            <Pencil className="size-4" />{t('Edit host', '编辑宿主')}
          </Button>
        </div>

        {/* Choosing an address by hand matters most while the automatic choice is not getting through. */}
        <div><ConnectionAddresses /></div>

        <ConnectionLogPanel />

        {DESKTOP && <ThisComputer />}
        {DESKTOP && <Button variant="ghost" className="self-start" onClick={openDesktopAbout}>{t('About & updates', '关于与更新')}</Button>}

        {others.length > 0 && (
          <div className="flex flex-col gap-1">
            <span className="text-ui-xs font-medium text-foreground-subtlest">{t('Other hosts', '其他宿主')}</span>
            {others.map(x => (
              <button key={x.id} type="button" onClick={() => switchHost(x.id)}
                className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-left hover:bg-surface-hover max-md:py-2.5">
                <HostGlyph icon={shownIcon(x) || 'logo'} color={shownColor(x)} className="size-6 rounded-md [&_svg]:size-3.5" />
                <span className="min-w-0 flex-1 truncate text-ui-base">{shownName(x)}</span>
                <span className="max-w-[45%] truncate text-ui-xs text-foreground-subtlest">{shownAddress(x.entry || x.url, hidden)}</span>
              </button>
            ))}
          </div>
        )}

        <Button variant="ghost" size="lg" className={cn('self-start', big)} onClick={() => setForm('add')}>
          <Plus className="size-4" />{t('Add host', '添加宿主')}
        </Button>
      </div>
      {dialog}
    </AuthFrame>
  );
}
