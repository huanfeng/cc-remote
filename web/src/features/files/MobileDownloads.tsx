// The app's downloads: where they are saved, what runs, and what was saved before.
import { useEffect } from 'react';
import { CircleAlert, FileCheck2, FileDown, Folder, RotateCw, Share2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { GroupCard, Row, Section, SurfaceShell } from '@/features/dialogs/SurfaceShell';
import { downloadFailure } from '@/domain/downloadFailure';
import { t } from '@/lib/i18n';
import { cancelDownload, downloadFolder, forgetDownload, openDownload, retryDownload, useMobileDownloads, type DownloadItem } from '@/platform/mobileDownloads';
import { formatBytes } from './fileView';

export function MobileDownloads({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { items, folder } = useMobileDownloads();
  useEffect(() => { if (open) void downloadFolder(); }, [open]);
  return (
    <SurfaceShell open={open} onOpenChange={onOpenChange} mobile title={t('Downloads', '下载管理')} bodyClassName="space-y-4">
      <Section title={t('Save to', '保存到')}>
        <GroupCard>
          <Row label={<span className="flex items-center gap-2"><Folder className="size-4 shrink-0 text-foreground-subtle" aria-hidden /><span className="min-w-0 break-all">{folder?.name ?? '…'}</span></span>}
            description={folder?.available === false
              ? <span role="alert" className="text-destructive">{t('This folder is not available any more. Choose another one.', '此目录已不可用，请重新选择。')}</span>
              : t('Files are saved here without asking.', '之后下载的文件会直接保存到这里。')}
            control={<>
              <Button size="lg" variant="outline" onClick={() => void downloadFolder('pick')}>{t('Choose folder', '选择目录')}</Button>
              {folder?.custom && <Button size="lg" variant="ghost" onClick={() => void downloadFolder('reset')}>{t('Use default', '恢复默认')}</Button>}
            </>} />
        </GroupCard>
      </Section>
      <Section title={t('Files', '下载记录')} actions={items.some(item => item.state !== 'running') &&
        <Button variant="ghost" onClick={() => void forgetDownload()}>{t('Clear list', '清空记录')}</Button>}>
        {items.length === 0
          ? <p role="status" className="py-6 text-center text-ui-sm text-foreground-subtle">{t('Nothing downloaded yet.', '还没有下载过文件。')}</p>
          : <GroupCard><ul className="divide-y divide-border/60">{items.map(item => <Entry key={item.id} item={item} />)}</ul></GroupCard>}
        {items.length > 0 && <p className="text-ui-xs text-foreground-subtle">{t('Removing an entry keeps the file on the phone.', '移除记录不会删除手机上的文件。')}</p>}
      </Section>
    </SurfaceShell>
  );
}

function Entry({ item }: { item: DownloadItem }) {
  const { id, name, state, received, total } = item;
  const Icon = state === 'done' ? FileCheck2 : state === 'running' ? FileDown : CircleAlert;
  const time = new Date(item.started).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const detail = state === 'running' ? (total ? `${formatBytes(received)} / ${formatBytes(total)}` : formatBytes(received))
    : state === 'done' ? `${formatBytes(received)} · ${time}`
    : state === 'canceled' ? `${t('Canceled', '已取消')} · ${time}` : downloadFailure(item.error, t);
  const body = <>
    <Icon className="mt-0.5 size-4 shrink-0 text-foreground-subtle" aria-hidden />
    <span className="min-w-0 flex-1">
      <span className="line-clamp-2 break-all text-ui-base text-foreground">{name}</span>
      <span className={state === 'failed' ? 'block break-words text-ui-sm text-destructive' : 'block text-ui-sm text-foreground-subtle'}>{detail}</span>
      {state === 'running' && <Progress className="mt-1.5 h-1.5" value={total ? received / total * 100 : 0} aria-label={t(`Progress of ${name}`, `${name} 的下载进度`)} />}
    </span>
  </>;
  const bodyClass = 'flex min-h-12 min-w-0 flex-1 items-start gap-2.5 px-3 py-2.5 text-left';
  return (
    <li className="flex items-center pr-1">
      {state === 'done'
        ? <button type="button" aria-label={t(`Open ${name}`, `打开 ${name}`)} className={`${bodyClass} active:bg-surface-hover`} onClick={() => void openDownload(id)}>{body}</button>
        : <div className={bodyClass}>{body}</div>}
      {state === 'done' && <Button variant="ghost" className="size-10 shrink-0" aria-label={t(`Share ${name}`, `分享 ${name}`)} onClick={() => void openDownload(id, true)}><Share2 /></Button>}
      {(state === 'failed' || state === 'canceled') && <Button variant="ghost" className="size-10 shrink-0" aria-label={t(`Try ${name} again`, `重新下载 ${name}`)} onClick={() => void retryDownload(item)}><RotateCw /></Button>}
      <Button variant="ghost" className="size-10 shrink-0" onClick={() => void (state === 'running' ? cancelDownload(id) : forgetDownload(id))}
        aria-label={state === 'running' ? t(`Cancel ${name}`, `取消下载 ${name}`) : t(`Remove ${name} from the list`, `移除记录 ${name}`)}><X /></Button>
    </li>
  );
}
