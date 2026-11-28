import { useEffect, useRef, useState } from 'react';
import { useBackend } from '@/backend/backend';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { t } from '@/lib/i18n';
import { useApp } from '@/store/app';
import { ErrorText, errorMessage } from './common';
import { SurfaceShell } from './SurfaceShell';

export function RenameSessionDialog({ id, open, mobile, onOpenChange }: {
  id: string; open: boolean; mobile: boolean; onOpenChange: (open: boolean) => void;
}) {
  const backend = useBackend();
  const session = useApp(s => s.sessions.find(item => item.id === id));
  const currentTitle = session?.title ?? '';
  const [title, setTitle] = useState(currentTitle);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const name = title.trim();
  const tooLong = new TextEncoder().encode(name).length > 300;
  const canSave = !busy && !!name && !tooLong && name !== currentTitle;

  useEffect(() => {
    if (open) input.current?.select();
    else {
      setTitle(currentTitle);
      setError('');
    }
  }, [open, currentTitle]);

  const save = async () => {
    if (!canSave) return;
    setBusy(true);
    setError('');
    try {
      await backend.patchSession(id, { title: name });
      onOpenChange(false);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  if (!session) return null;
  return (
    <SurfaceShell open={open} mobile={mobile} mobileVariant="sheet" className="sm:max-w-sm"
      onOpenChange={next => { if (!busy) onOpenChange(next); }}
      title={t('Rename session', '重命名会话')}
      footer={<>
        <Button variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>{t('Cancel', '取消')}</Button>
        <Button type="submit" form="rename-session-form" disabled={!canSave}>
          {busy && <Spinner className="size-3.5" />}
          {t('Save', '保存')}
        </Button>
      </>}>
      <form id="rename-session-form" className="space-y-2" onSubmit={e => { e.preventDefault(); void save(); }}>
        <label className="block space-y-1.5 text-ui-sm">
          <span>{t('Session name', '会话名称')}</span>
          <Input ref={input} autoFocus autoComplete="off" size="lg" className="max-md:h-10 max-md:text-mobile-input-safe"
            value={title} readOnly={busy} required aria-invalid={tooLong || undefined}
            aria-describedby={tooLong ? 'rename-session-length-error' : undefined}
            onChange={e => { setTitle(e.target.value); setError(''); }} />
        </label>
        {tooLong && <div id="rename-session-length-error">
          <ErrorText>{t('Session name cannot exceed 300 UTF-8 bytes.', '会话名称不能超过 300 个 UTF-8 字节。')}</ErrorText>
        </div>}
        <ErrorText>{error}</ErrorText>
      </form>
    </SurfaceShell>
  );
}
