// How often this host asks for the remaining subscription usage. Hosts signed in
// to one account share its query limit, so each slows down with their number.
import { useEffect, useState } from 'react';
import { useBackend } from '@/backend/backend';
import type { UsageMonitor, UsageQuery } from '@/backend/types';
import { t } from '@/lib/i18n';
import { loadHosts } from '@/lib/hosts';
import { ErrorText, SimpleSelect, errorMessage } from '@/features/dialogs/common';
import { GroupCard, Row } from '@/features/dialogs/SurfaceShell';
import { GroupTitle } from './parts';
import { usageGapOptions, usageHostOptions, usageIntervalOptions, usagePaceFast } from './usageQueryState';

const minutes = (n: number) => t(n === 1 ? '1 minute' : `${n} minutes`, `${n} 分钟`);

export function UsageQueryGroup() {
  const backend = useBackend();
  const [monitor, setMonitor] = useState<UsageMonitor>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    // An older host has no such setting: the group stays away.
    backend.usageMonitor?.().then(v => { if (live) setMonitor(v); }, () => {});
    return () => { live = false; };
  }, [backend]);

  const query = monitor?.query, recommended = monitor?.recommended;
  if (!monitor || !query || !recommended || !backend.saveUsageMonitor) return null;
  const save = async (patch: Partial<UsageQuery>) => {
    setBusy(true); setError('');
    try { setMonitor(await backend.saveUsageMonitor!(patch)); }
    catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };
  const auto = (n: number) => ({ value: '0', label: t(`Recommended (${minutes(n)})`, `推荐（${minutes(n)}）`) });
  const known = loadHosts().hosts.length;

  return <>
    <GroupTitle>{t('Usage queries', '用量查询')}</GroupTitle>
    <p className="mb-2 px-1 text-ui-sm text-foreground-subtle">{t('Hosts signed in to the same account share its query limit. Set the same number on each of them.', '登录同一账号的宿主共用查询额度，请在每台宿主上填写相同的数量。')}</p>
    <GroupCard>
      <Row label={t('Hosts on the same account', '使用同一账号的宿主数')} description={known > 1 ? t(`This device has ${known} hosts saved; count those using the same account.`, `此设备保存了 ${known} 台宿主，请只计入使用同一账号的。`) : t('The more hosts, the less often each one asks.', '宿主越多，每台查询得越少。')}
        control={<SimpleSelect ariaLabel={t('Hosts on the same account', '使用同一账号的宿主数')} disabled={busy} value={String(query.hosts)} onChange={v => void save({ hosts: Number(v) })}
          options={usageHostOptions(query.hosts).map(n => ({ value: String(n), label: t(n === 1 ? '1 host' : `${n} hosts`, `${n} 台`) }))} />} />
      <Row label={t('Background sampling', '后台采样间隔')} description={t('Records the usage history even with no page open.', '没有打开页面时也会按此间隔记录用量。')}
        control={<SimpleSelect ariaLabel={t('Background sampling', '后台采样间隔')} disabled={busy} value={String(query.intervalMinutes)} onChange={v => void save({ intervalMinutes: Number(v) })}
          options={[auto(recommended.intervalMinutes), ...usageIntervalOptions.map(n => ({ value: String(n), label: minutes(n) }))]} />} />
      <Row label={t('Shortest query gap', '最短查询间隔')} description={t('Pages, sampling and manual refresh all wait this long before asking for the same login again, and show the last reading until then.', '页面、后台采样和手动刷新对同一登录至少间隔这么久才再次查询，期间显示上次结果。')}
        control={<SimpleSelect ariaLabel={t('Shortest query gap', '最短查询间隔')} disabled={busy} value={String(query.minGapMinutes)} onChange={v => void save({ minGapMinutes: Number(v) })}
          options={[auto(recommended.minGapMinutes), ...usageGapOptions.map(n => ({ value: String(n), label: minutes(n) }))]} />} />
    </GroupCard>
    {usagePaceFast(monitor) && <p className="mt-2 px-1 text-ui-sm text-warning">{t('This is more often than recommended for the number of hosts; the service may refuse queries for a while.', '查询比该宿主数的推荐值更频繁，服务方可能会暂时拒绝查询。')}</p>}
    {error && <div className="mt-2"><ErrorText>{error}</ErrorText></div>}
  </>;
}
