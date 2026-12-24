// The host's speech models: download (after confirming the size), progress,
// cancel and delete. Shared by the settings card and the prompt the mic button
// opens when nothing is installed yet.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, Trash2, X } from 'lucide-react';
import { useBackend } from '@/backend/backend';
import type { VoiceStatus, VoiceTier, VoiceTierStatus } from '@/backend/types';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { ErrorText, errorMessage } from '@/features/dialogs/common';
import { t } from '@/lib/i18n';
import { markVoiceUnready } from './voiceSession';

export const tierName = (tier: VoiceTier) => tier === 'accurate'
  ? t('Accurate · Qwen3-ASR 0.6B', '精准 · Qwen3-ASR 0.6B')
  : t('Light · SenseVoice', '轻量 · SenseVoice');

export const tierHint = (tier: VoiceTier) => tier === 'accurate'
  ? t('Best with Chinese and English technical terms; about 2 s for a sentence.', '中英混杂的技术用语识别最好，一句话约 2 秒。')
  : t('Very fast and small, but often wrong with English terms.', '速度很快、占用小，但英文术语错得多。');

export function formatSize(bytes: number) {
  if (bytes >= 1 << 30) return `${(bytes / (1 << 30)).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / (1 << 20)))} MB`;
}

/** The voice status, polled every second while a download runs. */
export function useVoiceStatus() {
  const backend = useBackend();
  const [status, setStatus] = useState<VoiceStatus>();
  const [error, setError] = useState('');
  const live = useRef(true);
  const refresh = useCallback(async () => {
    try {
      const next = await backend.voiceStatus();
      if (live.current) { setStatus(next); setError(''); }
      return next;
    } catch (e) {
      if (live.current) setError(errorMessage(e));
      return undefined;
    }
  }, [backend]);
  useEffect(() => {
    live.current = true;
    void refresh();
    return () => { live.current = false; };
  }, [refresh]);
  const active = !!status?.install?.active;
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => void refresh(), 1000);
    return () => window.clearInterval(timer);
  }, [active, refresh]);
  return { status, setStatus, error, refresh };
}

export function VoiceModels({ status, onChange, only }: { status: VoiceStatus; onChange(next?: VoiceStatus): void; only?: VoiceTier }) {
  const backend = useBackend();
  const [confirm, setConfirm] = useState<VoiceTierStatus>();
  const [removing, setRemoving] = useState<VoiceTier>();
  const [error, setError] = useState('');
  const install = status.install;
  const tiers = status.tiers.filter(x => !only || x.tier === only);

  const run = async (action: () => Promise<VoiceStatus | void>) => {
    setError('');
    try {
      const next = await action();
      onChange(next || undefined);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return <>
    <ul className="divide-y divide-border/60">
      {tiers.map(x => {
        const downloading = install?.active && install.tier === x.tier;
        const failed = !install?.active && install?.tier === x.tier && install.error;
        const percent = downloading && install.total ? Math.min(100, Math.round(install.done / install.total * 100)) : 0;
        return <li key={x.tier} className="px-4 py-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <div className="min-w-0 flex-1">
              <div className="text-ui-base font-medium text-foreground">
                {tierName(x.tier)}
                {x.tier === status.tier && <span className="ml-2 rounded bg-surface px-1.5 py-0.5 text-ui-xs font-normal text-foreground-subtle">{x.installed ? t('In use', '使用中') : t('Selected · not downloaded', '已选择 · 未下载')}</span>}
              </div>
              <div className="mt-0.5 text-ui-sm leading-5 text-foreground-subtle">
                {x.installed
                  ? t(`Downloaded · ${formatSize(x.size)} · uses about ${x.ramMiB} MB of memory while loaded`, `已下载 · ${formatSize(x.size)} · 加载后约占 ${x.ramMiB} MB 内存`)
                  : t(`${formatSize(x.need)} to download · about ${x.ramMiB} MB of memory while loaded`, `需下载 ${formatSize(x.need)} · 加载后约占 ${x.ramMiB} MB 内存`)}
                {x.installed && x.worker !== 'stopped' && <> · {x.worker === 'ready' ? t('loaded', '已加载') : t('loading…', '加载中…')}</>}
              </div>
            </div>
            {downloading
              ? <Button variant="outline" size="sm" onClick={() => void run(() => backend.cancelVoiceInstall())}><X />{t('Cancel', '取消')}</Button>
              : x.installed
                ? <Button variant="ghost" size="sm" className="text-foreground-subtle" disabled={removing === x.tier} onClick={() => setRemoving(x.tier)}><Trash2 />{t('Delete', '删除')}</Button>
                : <Button size="sm" disabled={!!install?.active} onClick={() => setConfirm(x)}><Download />{t('Download', '下载')}</Button>}
          </div>
          {downloading && <div className="mt-2 space-y-1">
            <Progress value={percent} aria-label={t('Download progress', '下载进度')} />
            <div className="text-ui-xs text-foreground-subtle">{formatSize(install.done)} / {formatSize(install.total)} · {percent}%</div>
          </div>}
          {failed && <div className="mt-2"><ErrorText>{t(`Download failed: ${install.error}. Downloading again continues where it stopped.`, `下载失败：${install.error}。重新下载会从中断处继续。`)}</ErrorText></div>}
        </li>;
      })}
    </ul>
    {error && <div className="px-4 pb-3"><ErrorText>{error}</ErrorText></div>}

    <AlertDialog open={!!confirm} onOpenChange={open => { if (!open) setConfirm(undefined); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('Download the speech model?', '下载语音模型？')}</AlertDialogTitle>
          <AlertDialogDescription>
            {confirm && t(
              `${tierName(confirm.tier)}: the host downloads ${formatSize(confirm.need)} from Hugging Face (or its mirror) and keeps it on the host. Recognition runs locally on the host and uses about ${confirm.ramMiB} MB of memory while loaded; the model is unloaded after a while without use. An interrupted download continues where it stopped.`,
              `${tierName(confirm.tier)}：宿主将从 Hugging Face（或镜像）下载 ${formatSize(confirm.need)}，保存在宿主上。识别在宿主本地进行，加载后约占 ${confirm.ramMiB} MB 内存，一段时间不用会自动释放。下载中断后可以接着下载。`)}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('Cancel', '取消')}</AlertDialogCancel>
          <AlertDialogAction onClick={() => { const tier = confirm!.tier; setConfirm(undefined); void run(async () => { await backend.installVoice(tier); }); }}>
            {t('Download', '下载')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>

    <AlertDialog open={!!removing} onOpenChange={open => { if (!open) setRemoving(undefined); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('Delete this speech model?', '删除这个语音模型？')}</AlertDialogTitle>
          <AlertDialogDescription>{removing && t(`${tierName(removing)} is removed from the host. Download it again to use it.`, `将从宿主上删除${tierName(removing)}，再用需要重新下载。`)}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('Cancel', '取消')}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => { const tier = removing!; setRemoving(undefined); markVoiceUnready(); void run(() => backend.removeVoiceModel(tier)); }}>{t('Delete', '删除')}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>;
}
