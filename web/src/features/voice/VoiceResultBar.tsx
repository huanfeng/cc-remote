// After recognition: how long it took, plus "AI rewrite" and "original" for
// the inserted text. Shown only while that text is still unedited in the box,
// so an action never overwrites what the person changed.
import { useState } from 'react';
import { Mic, Sparkles, Undo2, X } from 'lucide-react';
import { useBackend } from '@/backend/backend';
import { BackendError } from '@/backend/errors';
import type { VoiceTranscript } from '@/backend/types';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import { t } from '@/lib/i18n';

export interface VoiceInsert {
  /** Where the inserted text starts in the draft, and what it is now. */
  start: number;
  text: string;
  result: VoiceTranscript;
  polished?: boolean;
}

export function VoiceResultBar({ insert, mobile, onReplace, onDismiss }: {
  insert: VoiceInsert; mobile: boolean; onReplace(text: string, polished: boolean): void; onDismiss(): void;
}) {
  const backend = useBackend();
  const [polishing, setPolishing] = useState(false);
  const { result } = insert;
  const showRaw = result.raw !== result.text && insert.text !== result.raw;
  const seconds = (result.ms / 1000).toFixed(1);

  const polish = async () => {
    setPolishing(true);
    try {
      const reply = await backend.polishVoice(insert.text);
      onReplace(reply.text, true);
    } catch (e) {
      toast(e instanceof BackendError && e.code === 'not-configured'
        ? t('Set up the AI rewrite in Settings → Host → Voice input first.', '请先在「设置 → 主机 → 语音输入」里配置 AI 润色。')
        : e instanceof Error ? e.message : String(e), { variant: 'warning' });
    } finally {
      setPolishing(false);
    }
  };

  const size = mobile ? 'lg' : 'sm';
  return (
    <div className="flex flex-wrap items-center gap-1 px-3 pt-2 text-ui-xs text-foreground-subtle" role="status">
      <Mic className="size-3.5 shrink-0" />
      <span className="mr-1">
        {insert.polished
          ? t('Rewritten by AI', '已由 AI 润色')
          : result.coldStart
            ? t(`Recognized in ${seconds} s (model loaded)`, `识别 ${seconds} 秒（含加载模型）`)
            : t(`Recognized in ${seconds} s`, `识别 ${seconds} 秒`)}
      </span>
      {!insert.polished && <Button type="button" variant="ghost" size={size} disabled={polishing} onClick={() => void polish()}>
        {polishing ? <Spinner className="size-3" /> : <Sparkles className="size-3" />}{t('AI rewrite', 'AI 润色')}
      </Button>}
      {(showRaw || insert.polished) && <Button type="button" variant="ghost" size={size} disabled={polishing}
        onClick={() => onReplace(insert.polished ? result.text : result.raw, false)}>
        <Undo2 className="size-3" />{insert.polished ? t('Undo rewrite', '撤销润色') : t('Use the original', '用原文')}
      </Button>}
      <Button type="button" variant="ghost" size={mobile ? 'icon-md' : 'icon-sm'} className="ml-auto" aria-label={t('Close', '关闭')} onClick={onDismiss}>
        <X className="size-3" />
      </Button>
    </div>
  );
}
