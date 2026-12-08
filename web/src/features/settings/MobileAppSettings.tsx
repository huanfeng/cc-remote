import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { SimpleSelect } from '@/features/dialogs/common';
import { GroupCard, Row, Section, SurfaceShell } from '@/features/dialogs/SurfaceShell';
import { useHiddenAddresses } from '@/features/standalone/parts';
import { t } from '@/lib/i18n';
import { shownName, type HostEntry } from '@/lib/hosts';
import { usePrefs } from '@/lib/prefs';
import { mobileUpdateAction, setMobileAutoUpdateCheck, useMobileUpdate } from '@/platform/mobileUpdate';
import { mobileNotificationLabel, mobileNotificationPermission, openMobileNotificationSettings, setMobileNotifications, useMobileNotifications } from '@/platform/mobileNotifications';
import { appThemeLabels, appThemes } from './appearanceOptions';

export function MobileAppSettings({ open, onOpenChange, hosts }: { open: boolean; onOpenChange: (open: boolean) => void; hosts: HostEntry[] }) {
  const theme = usePrefs(s => s.theme);
  const setPrefs = usePrefs(s => s.set);
  const [hidden, setHidden] = useHiddenAddresses();
  const { status, busy, error, autoCheck } = useMobileUpdate();
  const phase = status?.phase;
  const themeLabel = t('Theme', '主题');
  const autoCheckLabel = t('Check for updates automatically', '自动检查更新');
  const hideAddressesLabel = t('Hide server addresses', '隐藏服务器地址');
  return (
    <SurfaceShell open={open} onOpenChange={onOpenChange} mobile
      title={t('App settings', '应用设置')} bodyClassName="space-y-4">
      <Section title={t('Appearance', '外观')}>
        <GroupCard>
          <Row inline label={themeLabel} control={<SimpleSelect value={theme} ariaLabel={themeLabel}
            options={appThemes.map(value => ({ value, label: appThemeLabels[value] }))}
            onChange={value => { const next = appThemes.find(option => option === value); if (next) setPrefs({ theme: next }); }} />} />
        </GroupCard>
      </Section>
      <Section title={t('Privacy', '隐私')}>
        <GroupCard>
          <Row inline label={hideAddressesLabel}
            control={<Switch checked={hidden} onCheckedChange={setHidden} aria-label={hideAddressesLabel} />} />
        </GroupCard>
      </Section>
      <SessionNotifications hosts={hosts} hideAddresses={hidden} />
      <Section title={t('App updates', '应用更新')}>
        <GroupCard>
          <Row inline label={autoCheckLabel}
            description={t('Checks when the app starts or returns to the foreground, at least 24 hours after the previous successful check.', '打开应用或回到前台时检查，距离上次成功检查至少间隔 24 小时。')}
            control={<Switch checked={autoCheck} onCheckedChange={setMobileAutoUpdateCheck} aria-label={autoCheckLabel} />} />
          <Row inline label={t('Installed version', '当前版本')} control={status?.currentVersion ?? '—'} />
          {status?.versionName && <Row inline label={t('Available version', '可用版本')} control={status.versionName} />}
        </GroupCard>
        {status?.phase === 'downloading' && <>
          <progress className="w-full" aria-label={t('Update download progress', '更新下载进度')} value={status.downloaded} max={Math.max(status.total, 1)} />
          <p className="text-ui-sm">{t('Downloading…', '正在下载…')}</p>
        </>}
        {status?.fileName && <p className="break-all text-ui-sm">Downloads/CC-Remote/{status.fileName}</p>}
        {(error || status?.error) && <p role="alert" className="text-destructive">{error || status?.error}</p>}
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy || phase === 'downloading'} onClick={() => void mobileUpdateAction('check')}>{t('Check updates', '检查更新')}</Button>
          {(phase === 'available' || phase === 'error') && <Button disabled={busy} onClick={() => void mobileUpdateAction('download')}>{t('Download update', '下载更新')}</Button>}
          {(status?.phase === 'ready' || status?.phase === 'installer') && <>
            <Button disabled={busy} onClick={() => void mobileUpdateAction('install')}>{status.installAllowed ? t('Install', '安装更新') : t('Open downloaded APK', '打开文件管理安装')}</Button>
            {!status.installAllowed && <Button disabled={busy} onClick={() => void mobileUpdateAction('authorize')}>{t('Allow installation', '授权安装')}</Button>}
            <Button disabled={busy} onClick={() => void mobileUpdateAction('downloads')}>{t('Downloads', '下载目录')}</Button>
          </>}
        </div>
        {(phase === 'ready' || phase === 'installer') &&
          <p className="text-ui-sm text-foreground-subtle">{t('Android asks you to confirm installation. If you install through a file manager, it may also need permission.', 'Android 会要求确认安装；通过文件管理器安装时，可能还需授权该文件管理器。')}</p>}
      </Section>
    </SurfaceShell>
  );
}

function SessionNotifications({ hosts, hideAddresses }: { hosts: HostEntry[]; hideAddresses: boolean }) {
  const { preferences, allowed } = useMobileNotifications();
  const label = t('Session notifications', '会话通知');
  const toggle = (enabled: boolean) => {
    setMobileNotifications({ enabled });
    if (enabled && allowed !== true) void mobileNotificationPermission(true);
  };
  return (
    <Section title={label}>
      <GroupCard>
        <Row inline label={t('Show system notifications', '显示系统通知')}
          description={t('Watches enabled servers while the app is running. Android may pause checks in the background.', 'App 运行时检查已启用的服务器。退到后台后，Android 可能暂停检查。')}
          control={<Switch checked={preferences.enabled} onCheckedChange={toggle} aria-label={label} />} />
        {(['waiting', 'done', 'failed'] as const).map(event => {
          const eventLabel = mobileNotificationLabel(event);
          return <Row inline key={event} label={eventLabel}
            control={<Switch checked={preferences.events[event]} disabled={!preferences.enabled} aria-label={eventLabel}
              onCheckedChange={checked => setMobileNotifications({ events: { ...useMobileNotifications.getState().preferences.events, [event]: checked } })} />} />;
        })}
      </GroupCard>
      {preferences.enabled && allowed === false &&
        <p role="status" className="text-ui-sm text-warning">{t('Android is blocking notifications for this app. Allow them in system settings.', 'Android 当前禁止此应用发送通知，请在系统设置中允许。')}</p>}
      {preferences.enabled && <Button variant="outline" onClick={() => void openMobileNotificationSettings().catch(() => {})}>
        {t('Android notification settings', '系统通知设置')}
      </Button>}
      {hosts.length > 0 && <>
        <h3 className="mt-3 text-ui-sm font-medium">{t('Notify by server', '按服务器设置')}</h3>
        <GroupCard>
          {hosts.map((host, index) => {
            const name = hideAddresses ? host.alias || host.name || t(`Server ${index + 1}`, `服务器 ${index + 1}`) : shownName(host);
            return <Row inline key={host.id} label={<span className="break-all">{name}</span>}
              control={<Switch checked={!preferences.mutedHosts.includes(host.id)} disabled={!preferences.enabled}
                aria-label={name} onCheckedChange={enabled => {
                  const mutedHosts = useMobileNotifications.getState().preferences.mutedHosts.filter(id => id !== host.id);
                  setMobileNotifications({ mutedHosts: enabled ? mutedHosts : [...mutedHosts, host.id] });
                }} />} />;
          })}
        </GroupCard>
      </>}
    </Section>
  );
}
