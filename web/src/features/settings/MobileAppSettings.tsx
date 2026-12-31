import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { Switch } from '@/components/ui/switch';
import { SimpleSelect } from '@/features/dialogs/common';
import { GroupCard, Row, Section, SurfaceShell } from '@/features/dialogs/SurfaceShell';
import { formatBytes } from '@/features/files/fileView';
import { useHiddenAddresses } from '@/features/standalone/parts';
import { t } from '@/lib/i18n';
import { shownName, type HostEntry } from '@/lib/hosts';
import { usePrefs } from '@/lib/prefs';
import { mobileUpdateAction, setMobileAutoUpdateCheck, useMobileUpdate } from '@/platform/mobileUpdate';
import { mobileNotificationLabel, mobileNotificationPermission, openMobileNotificationSettings, setMobileNotifications, useMobileNotifications } from '@/platform/mobileNotifications';
import { appThemeLabels, appThemes } from './appearanceOptions';

export function MobileAppSettings({ open, onOpenChange, onOpenDownloads, hosts }: { onOpenDownloads: () => void; open: boolean; onOpenChange: (open: boolean) => void; hosts: HostEntry[] }) {
  const theme = usePrefs(s => s.theme);
  const setPrefs = usePrefs(s => s.set);
  const [hidden, setHidden] = useHiddenAddresses();
  const { status, busy, error, autoCheck } = useMobileUpdate();
  const phase = status?.phase;
  const downloading = status?.phase === 'downloading';
  const installable = phase === 'ready' || phase === 'installer';
  const percent = status && status.total > 0 ? Math.min(100, Math.round(status.downloaded / status.total * 100)) : undefined;
  const failure = error || status?.error;
  const themeLabel = t('Theme', '主题');
  const autoCheckLabel = t('Check for updates automatically', '自动检查更新');
  const hideAddressesLabel = t('Hide host addresses', '隐藏宿主地址');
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
      <Section title={t('Files', '文件')}>
        <GroupCard>
          <Row inline label={t('Downloads', '下载管理')} description={t('Where files are saved, and what was downloaded.', '设置保存目录，查看下载记录。')}
            control={<Button variant="outline" onClick={onOpenDownloads}>{t('Open', '打开')}</Button>} />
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
          {downloading && <Row label={t('Downloading…', '正在下载…')} control={percent === undefined ? undefined : `${percent}%`}>
            <Progress className="h-1.5" value={percent ?? 0} aria-label={t('Update download progress', '更新下载进度')} />
            {status.total > 0 && <p className="mt-1.5 text-ui-sm text-foreground-subtle">{formatBytes(status.downloaded)} / {formatBytes(status.total)}</p>}
          </Row>}
          {installable && <Row label={t('Update downloaded', '更新已下载')}
            description={t('On first install Android asks you to allow installing from this app; after you allow it and return, installation continues automatically. Android then asks you to confirm.', '首次安装时 Android 会先请你允许本应用安装更新；授权后返回应用会自动继续，随后再由系统确认安装。')} />}
          {status?.fileName && <Row label={t('Saved to', '保存位置')} description={<span className="break-all">Downloads/CC-Remote/{status.fileName}</span>} />}
          {failure && <Row label={<span role="alert" className="text-destructive">{t('Update failed', '更新失败')}</span>}
            description={<span className="break-words text-destructive">{failure}</span>} />}
          <div className="flex flex-wrap gap-2 border-t border-border/60 px-4 py-3 max-sm:px-3">
            <Button disabled={busy || downloading} onClick={() => void mobileUpdateAction('check')}>{t('Check updates', '检查更新')}</Button>
            {(phase === 'available' || phase === 'error') && <Button disabled={busy} onClick={() => void mobileUpdateAction('download')}>{t('Download update', '下载更新')}</Button>}
            {installable && <>
              <Button disabled={busy} onClick={() => void mobileUpdateAction('install')}>{t('Install', '安装更新')}</Button>
              <Button variant="outline" disabled={busy} onClick={() => void mobileUpdateAction('downloads')}>{t('Downloads', '下载目录')}</Button>
            </>}
          </div>
        </GroupCard>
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
          description={t('Watches enabled hosts while the app is running. Android may pause checks in the background.', 'App 运行时检查已启用的宿主。退到后台后，Android 可能暂停检查。')}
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
        <h3 className="mt-3 text-ui-sm font-medium">{t('Notify by host', '按宿主设置')}</h3>
        <GroupCard>
          {hosts.map((host, index) => {
            const name = hideAddresses ? host.alias || host.name || t(`Host ${index + 1}`, `宿主 ${index + 1}`) : shownName(host);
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
