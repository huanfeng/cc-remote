// Settings → Host: voice input. Models, the model in use, live recognition, hotwords, cleanup
// and the optional AI rewrite (an OpenAI-compatible API the host calls).
import { useEffect, useState } from 'react';
import { useBackend } from '@/backend/backend';
import type { VoiceStatus, VoiceTier } from '@/backend/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { ErrorText, errorMessage } from '@/features/dialogs/common';
import { GroupCard, Row } from '@/features/dialogs/SurfaceShell';
import { GroupTitle } from '@/features/settings/parts';
import { hasFeature, useApp } from '@/store/app';
import { t } from '@/lib/i18n';
import { canRecord } from './audio';
import { markVoiceUnready } from './voiceSession';
import { VoiceModels, tierHint, tierName, useVoiceStatus } from './VoiceModels';

interface Draft { tier: VoiceTier; hotwords: string; idle: string; clean: boolean; live: boolean; baseUrl: string; model: string; apiKey: string }

const draftOf = (s: VoiceStatus): Draft => ({ tier: s.tier, hotwords: s.hotwords, idle: String(s.idleMinutes), clean: s.clean, live: s.live, baseUrl: s.polish.baseUrl, model: s.polish.model, apiKey: '' });

export function VoiceSettings() {
  const info = useApp(s => s.info);
  if (!hasFeature(info, 'voice-input')) return null;
  return <VoiceSettingsCard />;
}

function VoiceSettingsCard() {
  const backend = useBackend();
  const { status, setStatus, error: loadError, refresh } = useVoiceStatus();
  const [draft, setDraft] = useState<Draft>();
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => { if (status && !draft) setDraft(draftOf(status)); }, [status, draft]);
  if (!status || !draft) return loadError ? <><GroupTitle>{t('Voice input', '语音输入')}</GroupTitle><GroupCard><div className="px-4 py-3"><ErrorText>{loadError}</ErrorText></div></GroupCard></> : null;
  if (!status.supported) return null;

  const set = (patch: Partial<Draft>) => { setDraft({ ...draft, ...patch }); setSaved(false); };
  const idle = Number(draft.idle);
  const valid = Number.isInteger(idle) && idle >= 1 && idle <= 240 && (!draft.baseUrl.trim() || /^https?:\/\//.test(draft.baseUrl.trim()));
  const loaded = status.tiers.some(x => x.worker !== 'stopped');

  const save = async (removeKey = false) => {
    if (!valid || busy) return;
    setBusy(true); setError(''); setSaved(false);
    try {
      markVoiceUnready();
      const next = await backend.saveVoiceSettings({
        tier: draft.tier, hotwords: draft.hotwords, idleMinutes: idle, clean: draft.clean, live: draft.live,
        polish: { baseUrl: draft.baseUrl.trim(), model: draft.model.trim(), ...(removeKey ? { apiKey: '' } : draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}) },
      });
      setStatus(next);
      setDraft(draftOf(next));
      setSaved(true);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return <>
    <GroupTitle>{t('Voice input', '语音输入')}</GroupTitle>
    <GroupCard>
      <div className="px-4 pt-3 text-ui-sm leading-5 text-foreground-subtle">
        {t('Turn voice input on for a device in Settings → Appearance & interaction, then tap the microphone next to Send to speak; the text goes into the message box and is never sent by itself. Speech is recognized on this host with a local model, so the recording never leaves your own machines.',
          '先在「设置 → 外观与交互」里为设备开启语音输入，再点发送按钮旁的麦克风说话，识别出的文字会填进输入框，不会自动发送。识别由这台主机上的本地模型完成，录音不会离开你自己的设备。')}
        {!canRecord() && <> {t('This page cannot use the microphone (it needs HTTPS or the app); you can pick a recording file instead.', '当前页面无法使用麦克风（需要 HTTPS 或使用 App），可以改为选择录音文件。')}</>}
      </div>
      <VoiceModels status={status} onChange={next => { if (next) setStatus(next); else void refresh(); }} />
    </GroupCard>

    <GroupCard className="mt-3">
      <form onSubmit={e => { e.preventDefault(); void save(); }}>
        <Row label={t('Model in use', '使用的模型')} description={tierHint(draft.tier)} control={
          <div className="flex gap-1 rounded-lg bg-surface p-0.5" role="radiogroup" aria-label={t('Model in use', '使用的模型')}>
            {(['accurate', 'light'] as const).map(tier => (
              <button key={tier} type="button" role="radio" aria-checked={draft.tier === tier} onClick={() => set({ tier })}
                className={`rounded-md px-3 py-1 text-ui-sm ${draft.tier === tier ? 'bg-background font-medium text-foreground shadow-sm' : 'text-foreground-subtle hover:text-foreground'}`}>
                {tierName(tier).split(' · ')[0]}
              </button>
            ))}
          </div>
        } />
        <Row label={t('Live recognition', '实时识别')}
          description={<>
            {t('Shows what is heard while you speak and recognizes each sentence at its pause with the model in use, so long dictation finishes sooner and mistakes show early. Off: recognize after you stop.', '说话时实时显示识别内容，每次停顿就用所选模型定稿这一段，说得长也能及时发现错误、松开后很快出结果。关闭则在录音结束后整体识别。')}
            {draft.live && !status.tiers.find(x => x.tier === 'light')?.installed && <span className="mt-1 block text-warning">{t('The preview needs the light model (SenseVoice) downloaded above; without it each sentence still appears at its pause.', '预览需要先在上方下载轻量模型（SenseVoice）；未下载时，每句话会在停顿后直接出现定稿。')}</span>}
          </>}
          inline control={<Switch checked={draft.live} onCheckedChange={live => set({ live })} aria-label={t('Live recognition', '实时识别')} />} />
        <Row label={t('Tidy the text', '整理文字')} description={t('Removes fillers and stutters, fixes punctuation and the spelling of terms, and adds spaces between Chinese and English.', '去掉语气词和口吃重复，统一标点和术语写法，中英文之间加空格。')}
          inline control={<Switch checked={draft.clean} onCheckedChange={clean => set({ clean })} aria-label={t('Tidy the text', '整理文字')} />} />
        <Row stack label={t('Hotwords', '热词')} description={t(`Words the accurate model should prefer, separated by commas. Built in: ${status.builtinHotwords.split(',').slice(0, 12).join(', ')}…`, `希望精准模型优先识别的词，用逗号分隔。已内置：${status.builtinHotwords.split(',').slice(0, 12).join('、')} 等`)}>
          <Textarea rows={2} maxLength={2000} value={draft.hotwords} placeholder={t('e.g. Herdr, cc-switch, my-project', '例如：Herdr, cc-switch, 项目名')} onChange={e => set({ hotwords: e.target.value })} aria-label={t('Hotwords', '热词')} />
        </Row>
        <Row label={t('Unload after (minutes)', '空闲多久释放内存（分钟）')} description={t('The model stays loaded for quick answers and is unloaded after this long without use.', '模型加载后常驻以便快速识别，空闲超过这个时间自动释放。')} inline control={
          <div className="flex items-center gap-2">
            <Input className="w-20" type="number" min={1} max={240} value={draft.idle} onChange={e => set({ idle: e.target.value })} aria-label={t('Unload after (minutes)', '空闲多久释放内存（分钟）')} />
            {loaded && <Button type="button" variant="outline" size="sm" onClick={() => void backend.releaseVoice().then(() => refresh())}>{t('Unload now', '立即释放')}</Button>}
          </div>
        } />
        <Row stack label={t('AI rewrite (optional)', 'AI 润色（可选）')} description={t(
          'Adds an "AI rewrite" button after recognition. Uses an OpenAI-compatible chat completions API, e.g. https://open.bigmodel.cn/api/paas/v4 with glm-4-flash, or https://api.deepseek.com with deepseek-chat. Only the recognized text is sent, never the recording; the key stays on the host.',
          '识别后多一个「AI 润色」按钮。使用 OpenAI 兼容的 chat/completions 接口，例如智谱 https://open.bigmodel.cn/api/paas/v4 + glm-4-flash，或 DeepSeek https://api.deepseek.com + deepseek-chat。只发送识别出的文字，不发送录音；Key 只保存在宿主上。')}>
          <div className="grid gap-2 sm:grid-cols-2">
            <Input className="sm:col-span-2" placeholder={t('API address', '接口地址')} value={draft.baseUrl} onChange={e => set({ baseUrl: e.target.value })} aria-label={t('API address', '接口地址')} inputMode="url" autoComplete="off" />
            <Input placeholder={t('Model', '模型')} value={draft.model} onChange={e => set({ model: e.target.value })} aria-label={t('Model', '模型')} autoComplete="off" />
            <div className="flex gap-2">
              <Input type="password" className="min-w-0 flex-1" autoComplete="new-password" value={draft.apiKey} onChange={e => set({ apiKey: e.target.value })} aria-label="API Key"
                placeholder={status.polish.hasKey ? t('Saved (leave empty to keep)', '已保存（留空保持不变）') : 'API Key'} />
              {status.polish.hasKey && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void save(true)}>{t('Remove key', '清除 Key')}</Button>}
            </div>
          </div>
        </Row>
        <div className="flex items-center justify-end gap-3 border-t border-border/60 px-4 py-3">
          {saved && <span role="status" className="text-ui-sm text-success">{t('Saved.', '已保存。')}</span>}
          <Button type="submit" disabled={!valid || busy}>{busy ? t('Saving…', '保存中…') : t('Save', '保存')}</Button>
        </div>
        {error && <div className="px-4 pb-3"><ErrorText>{error}</ErrorText></div>}
      </form>
    </GroupCard>
  </>;
}
