import { useState } from 'react';
import { useBackend } from '@/backend/backend';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import { providerName, providerOf, shownProviders, type Provider } from '@/domain/providers';
import { t } from '@/lib/i18n';
import { openFork, useApp } from '@/store/app';
import { ErrorText, errorMessage } from './common';
import { SurfaceShell } from './SurfaceShell';

const ROUNDS_KEY = 'ccn-convert-rounds';
const DEFAULT_ROUNDS = 20;
const MAX_ROUNDS = 200;

function savedRounds() {
  try {
    const n = Number(localStorage.getItem(ROUNDS_KEY));
    return Number.isInteger(n) && n >= 1 && n <= MAX_ROUNDS ? n : DEFAULT_ROUNDS;
  } catch { return DEFAULT_ROUNDS; }
}

/** Starts a new session on another engine that continues from this one's latest context. */
export function ConvertSessionDialog({ id, open, mobile, onOpenChange }: {
  id: string; open: boolean; mobile: boolean; onOpenChange: (open: boolean) => void;
}) {
  const backend = useBackend();
  const session = useApp(s => s.sessions.find(item => item.id === id));
  const info = useApp(s => s.info);
  const current = providerOf(session);
  const targets = shownProviders(info).filter(p => p !== current);
  const [target, setTarget] = useState<Provider | ''>('');
  const [rounds, setRounds] = useState(String(savedRounds()));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const chosen = target || targets[0];
  const count = Number(rounds);
  const validRounds = Number.isInteger(count) && count >= 1 && count <= MAX_ROUNDS;
  const canSubmit = !busy && !!chosen && validRounds;

  const submit = async () => {
    if (!canSubmit || !chosen) return;
    setBusy(true);
    setError('');
    try {
      const created = await backend.convertSession(id, { provider: chosen, rounds: count });
      try { localStorage.setItem(ROUNDS_KEY, String(count)); } catch { /* optional */ }
      onOpenChange(false);
      openFork(created);
      toast(t(`Started a ${providerName(chosen)} session. The original is kept; archive it when you no longer need it.`, `已创建 ${providerName(chosen)} 会话，原会话已保留，不再需要时可手动归档。`));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  if (!session) return null;
  return (
    <SurfaceShell open={open} mobile={mobile} mobileVariant="sheet" className="sm:max-w-md"
      onOpenChange={next => { if (!busy) onOpenChange(next); }}
      title={t('Convert session type', '转换会话类型')}
      footer={<>
        <Button variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>{t('Cancel', '取消')}</Button>
        <Button type="submit" form="convert-session-form" disabled={!canSubmit}>
          {busy && <Spinner className="size-3.5" />}
          {t('Convert', '转换')}
        </Button>
      </>}>
      <form id="convert-session-form" className="space-y-4 text-ui-sm" onSubmit={e => { e.preventDefault(); void submit(); }}>
        <p className="text-muted-foreground">
          {t('Creates a new session on the chosen engine. A summary of the latest conversation is sent together with your first message there; nothing runs until you write. The original session is kept.',
            '会用所选引擎新建一个会话。最近对话的摘要会和你在新会话里的第一条消息一起发送，在你发言前不会运行任何内容；原会话保留不动。')}
        </p>
        {targets.length === 0
          ? <ErrorText>{t('No other engine is available on this host.', '此宿主没有其它可用的引擎。')}</ErrorText>
          : <RadioGroup value={chosen} onValueChange={value => setTarget(value as Provider)} aria-label={t('Target engine', '目标引擎')}>
            {targets.map(p => (
              <label key={p} className="flex items-center gap-2 rounded-md border border-border/60 px-3 py-2">
                <RadioGroupItem value={p} />
                <span>{providerName(p)}</span>
              </label>
            ))}
          </RadioGroup>}
        <label className="block space-y-1.5">
          <span>{t('Recent rounds to include', '带入的最近轮数')}</span>
          <Input inputMode="numeric" autoComplete="off" size="lg" className="max-md:h-10 max-md:text-mobile-input-safe"
            value={rounds} aria-invalid={!validRounds || undefined} onChange={e => { setRounds(e.target.value); setError(''); }} />
          <span className="block text-muted-foreground">
            {t(`1–${MAX_ROUNDS}. More rounds keep more detail but use more of the new session's context; the summary is capped in size.`,
              `1–${MAX_ROUNDS}。轮数越多细节越多，但占用新会话的上下文也越多；摘要总长度有上限。`)}
          </span>
        </label>
        <ErrorText>{error}</ErrorText>
      </form>
    </SurfaceShell>
  );
}
