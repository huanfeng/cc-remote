// Rarely changed host settings: uploads, what only a restart applies, and how the
// host was started, with where each value comes from.
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/components/lib/utils';
import { useBackend } from '@/backend/backend';
import type { HostSettingsWrite } from '@/backend/types';
import { t } from '@/lib/i18n';
import { ErrorText } from '@/features/dialogs/common';
import { GroupCard, InfoRow } from '@/features/dialogs/SurfaceShell';
import { HostRestartGroup, HostStartGroup } from './HostStartGroup';
import { GroupTitle, HostReadOnly, SectionHeader } from './parts';
import { UploadLimitSetting } from './UploadLimitSetting';
import { ImageStorageSetting } from './ImageStorageSetting';
import { useHostSettings } from './useHostSettings';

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

export function AdvancedSection({ mobile }: { mobile: boolean }) {
  const backend = useBackend();
  const { settings, setSettings, error } = useHostSettings();
  // Rethrows: the group that asked shows the error next to its control.
  const save = async (change: Omit<HostSettingsWrite, 'revision'>) => { setSettings(await backend.saveHostSettings({ revision: settings?.revision ?? '', ...change })); };
  const editsStart = !!settings?.editable && !!settings.restart;

  return (
    <div>
      {!mobile && <SectionHeader title={t('Advanced', '高级')} description={t('Changes apply to everyone using this host. The access token is only available on the host machine.', '修改对使用此宿主的所有人生效。访问令牌只能在宿主机上获取。')} />}
      {settings && <HostRestartGroup settings={settings} onSettings={setSettings} onlyWhenNeeded />}
      <UploadLimitSetting />
      <ImageStorageSetting />
      {settings === undefined && (error ? <div className="mt-4"><ErrorText>{error}</ErrorText></div> : <div className="flex h-24 items-center justify-center"><Spinner className="size-4 text-foreground-subtle" /></div>)}
      {settings === null && <p className="mt-4 px-1 text-ui-sm text-foreground-subtle">{t('Update the host to view its start settings here.', '请升级宿主后在此查看启动参数。')}</p>}
      {settings && !settings.editable && <HostReadOnly className="mt-4" />}
      {settings && editsStart && <HostStartGroup settings={settings} mobile={mobile} save={save} />}
      {settings && <>
      <GroupTitle>{t('Start settings', '启动参数')}</GroupTitle>
      <GroupCard>
        <InfoRow label={t('Listening on', '监听地址')} mono>{settings.listen.join(', ')}</InfoRow>
        {settings.facts.filter(f => !editsStart || f.key !== 'language' && f.key !== 'projectShell').map(f => <InfoRow key={f.key} label={factLabel(f.key)}>
          <span className={cn('[overflow-wrap:anywhere]', /[\\/]/.test(f.value) && 'font-mono text-ui-sm')}>{factValue(f.key, f.value)}</span>
          <span className="ml-2 whitespace-nowrap text-ui-xs text-foreground-subtlest">{sourceText(f.source)}</span>
        </InfoRow>)}
        {!editsStart && settings.envNames.length > 0 && <InfoRow label={t('Other variables', '其他环境变量')} mono>{settings.envNames.join(', ')}</InfoRow>}
      </GroupCard>
      </>}
    </div>
  );
}
