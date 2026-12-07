import { useEffect, useId, useState } from 'react';
import { useBackend } from '@/backend/backend';
import type { FileScope } from '@/backend/types';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { ConfirmDialog, CopyButton, ErrorText, errorMessage } from '@/features/dialogs/common';
import { SurfaceShell } from '@/features/dialogs/SurfaceShell';
import { t } from '@/lib/i18n';
import { MAX_EDIT_BYTES } from './fileView';

export function EditTextFileDialog({ sessionId, path, scope, mobile, onClose, onSaved }: {
  sessionId: string; path: string; scope: FileScope; mobile: boolean; onClose(): void; onSaved(): void;
}) {
  const backend = useBackend();
  const formId = useId();
  const [snapshot, setSnapshot] = useState<{ revision: string; initial: string }>();
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const dirty = !!snapshot && text !== snapshot.initial;
  const tooLarge = new TextEncoder().encode(text).length > MAX_EDIT_BYTES;

  useEffect(() => {
    const abort = new AbortController();
    backend.readProjectText(sessionId, path, abort.signal, scope).then(file => {
      if (abort.signal.aborted) return;
      const initial = file.text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
      setText(initial);
      setSnapshot({ revision: file.revision, initial });
    }, err => { if (!abort.signal.aborted) setError(errorMessage(err)); });
    return () => abort.abort();
  }, [backend, path, scope, sessionId]);

  useEffect(() => {
    if (!dirty) return;
    const protectDraft = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', protectDraft);
    return () => window.removeEventListener('beforeunload', protectDraft);
  }, [dirty]);

  const close = () => {
    if (saving) return;
    if (dirty) setDiscarding(true);
    else onClose();
  };
  const save = async () => {
    if (!snapshot || !dirty || tooLarge || saving) return;
    setSaving(true);
    setError('');
    try {
      await backend.saveProjectText(sessionId, path, snapshot.revision, text, scope);
      onSaved();
      onClose();
      toast(t('File saved', '文件已保存'), { variant: 'success' });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return <SurfaceShell open mobile={mobile} onOpenChange={open => { if (!open) close(); }}
    className="h-[min(82vh,760px)] sm:max-w-4xl" bodyClassName="flex flex-col"
    title={t('Edit file', '编辑文件')} description={path}
    footer={<>
      {snapshot && <CopyButton text={text} label={t('Copy editor contents', '复制编辑内容')} size="sm" className="mr-auto" />}
      <Button type="button" variant="ghost" onClick={close} disabled={saving}>{t('Cancel', '取消')}</Button>
      <Button type="submit" form={formId} disabled={!dirty || tooLarge || saving} aria-keyshortcuts="Control+s Meta+s">
        {saving && <Spinner className="size-3.5" />}{t('Save', '保存')}
      </Button>
    </>}>
    <form id={formId} className="flex min-h-0 flex-1 flex-col gap-2" onSubmit={event => { event.preventDefault(); void save(); }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 's') return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) void save();
      }}>
      {snapshot ? <Textarea autoFocus aria-label={t('File contents', '文件内容')} value={text} readOnly={saving} spellCheck={false}
        wrap="off" className="min-h-0 flex-1 overflow-auto resize-none whitespace-pre font-mono leading-5 max-md:text-mobile-input-safe"
        onChange={event => setText(event.currentTarget.value)} />
        : !error && <p role="status" className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
          <Spinner className="size-3.5" />{t('Loading…', '加载中…')}
        </p>}
      <ErrorText>{tooLarge ? t('Editable files are limited to 2 MiB.', '可编辑文件的大小上限为 2 MiB。') : error}</ErrorText>
    </form>
    <ConfirmDialog open={discarding} onOpenChange={setDiscarding}
      title={t('Discard unsaved changes?', '放弃未保存的修改？')} confirmLabel={t('Discard changes', '放弃修改')}
      destructive onConfirm={onClose} />
  </SurfaceShell>;
}
