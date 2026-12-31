import { useEffect, useState } from 'react';
import { useBackend } from '@/backend/backend';
import type { ImageStorage } from '@/backend/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ConfirmDialog, ErrorText, errorMessage, SimpleSelect } from '@/features/dialogs/common';
import { GroupCard, Row } from '@/features/dialogs/SurfaceShell';
import { t } from '@/lib/i18n';
import { GroupTitle, useReportDirty } from './parts';

const size = (bytes: number) => bytes >= 1 << 30 ? `${(bytes / (1 << 30)).toFixed(2)} GiB` : `${(bytes / (1 << 20)).toFixed(1)} MiB`;

export function ImageStorageSetting() {
  const backend = useBackend();
  const [usage, setUsage] = useState<ImageStorage>();
  const [draft, setDraft] = useState('');
  const [days, setDays] = useState('30');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    setUsage(undefined);
    setError('');
    setNotice('');
    backend.imageStorage().then(value => {
      if (!live || !value) return;
      setUsage(value);
      setDraft(String(value.limitMiB));
    }, e => { if (live) setError(errorMessage(e)); });
    return () => { live = false; };
  }, [backend]);

  const limit = Number(draft);
  const dirty = !!usage && limit !== usage.limitMiB;
  useReportDirty('image-storage', dirty);

  if (!usage && !error) return null;
  const valid = !!usage && Number.isInteger(limit) && limit >= usage.minMiB && limit <= usage.maxMiB;
  const limitLabel = t('Storage limit (MiB)', '存储上限（MiB）');
  const ageLabel = t('Delete stored images', '清理图片');

  const run = async (action: () => Promise<ImageStorage>, done: (next: ImageStorage) => string) => {
    setBusy(true); setError(''); setNotice('');
    try {
      const next = await action();
      setUsage(next);
      setDraft(String(next.limitMiB));
      setNotice(done(next));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  return <>
    <GroupTitle>{t('Tool result images', '工具结果图片')}</GroupTitle>
    <GroupCard>
      {usage && <>
        <Row label={t('Space used', '已用空间')} description={t('Screenshots and other images returned by tools. Deleting a session also removes the images only it used.', '工具返回的截图等图片。删除会话时，只有它用到的图片会一并清除。')}
          control={<span className="text-ui-sm text-foreground-subtle">{t(`${usage.count} images, ${size(usage.bytes)}`, `${usage.count} 张，${size(usage.bytes)}`)}</span>} />
        <form onSubmit={e => {
          e.preventDefault();
          if (valid && !busy && dirty) void run(() => backend.setImageStorageLimit(limit), () => t('Limit saved.', '上限已保存。'));
        }}>
          <Row label={limitLabel} description={t(`The oldest images are deleted beyond it. Enter ${usage.minMiB}–${usage.maxMiB} MiB.`, `超出时删除最早的图片，调低后立即生效。可设置 ${usage.minMiB}–${usage.maxMiB} MiB。`)} control={
            <div className="flex items-center gap-2">
              <Input className="w-28" aria-label={limitLabel} type="number" min={usage.minMiB} max={usage.maxMiB} step={1} required value={draft}
                disabled={busy} onChange={e => { setDraft(e.target.value); setNotice(''); }} />
              <Button type="submit" disabled={!valid || busy || !dirty}>{t('Save', '保存')}</Button>
            </div>
          } />
        </form>
        <Row label={ageLabel} description={t('The conversation is kept; only the image files are deleted.', '对话记录保留，只删除图片文件，删除后不能恢复。')} control={
          <div className="flex items-center gap-2">
            <SimpleSelect ariaLabel={ageLabel} className="w-40" value={days} onChange={setDays} disabled={busy} options={[
              { value: '30', label: t('Older than 30 days', '30 天前的') },
              { value: '7', label: t('Older than 7 days', '7 天前的') },
              { value: '0', label: t('All', '全部') },
            ]} />
            <Button variant="destructive" disabled={busy || usage.count === 0} onClick={() => setConfirming(true)}>{t('Delete', '清理')}</Button>
          </div>
        } />
      </>}
      {notice && <p role="status" className="px-4 pb-3 text-ui-sm text-success">{notice}</p>}
      {error && <div className="px-4 py-3"><ErrorText>{error}</ErrorText></div>}
    </GroupCard>
    <ConfirmDialog open={confirming} onOpenChange={setConfirming} destructive busy={busy} confirmLabel={t('Delete', '清理')}
      title={days === '0' ? t('Delete all stored images?', '删除全部图片？') : t(`Delete images older than ${days} days?`, `删除 ${days} 天前的图片？`)}
      description={t('This affects every session on this host and cannot be undone.', '对这台宿主的所有会话生效，删除后不能恢复。')}
      onConfirm={() => void run(() => backend.cleanImages(Number(days)), next => {
        const removed = (usage?.count ?? 0) - next.count;
        return t(`Deleted ${Math.max(0, removed)} images.`, `已删除 ${Math.max(0, removed)} 张图片。`);
      })} />
  </>;
}
