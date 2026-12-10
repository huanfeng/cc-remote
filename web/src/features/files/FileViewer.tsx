// The file viewer: a large dialog (a full-screen sheet on phones) showing a
// host file the session names — images zoomable, Markdown rendered or as
// source, code highlighted with line numbers and the `:line` marked, anything
// else as a download. Links inside a document open further files on a back
// stack; a new `path` from the surface store is pushed onto it as well.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Dialog as DialogPrimitive } from 'radix-ui';
import { ArrowLeft, Download, ExternalLink, FileCode2, FileImage, FileSearch, FileText, FileWarning, MessageSquarePlus, PanelRightOpen, Pencil, X } from 'lucide-react';
import { useBackend } from '@/backend/backend';
import type { FileContent, ResolvedFile } from '@/backend/types';
import { BackendError } from '@/backend/errors';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';
import { ConfirmDialog, CopyButton } from '@/features/dialogs/common';
import { hasFeature, useApp } from '@/store/app';
import { apiBase } from '@/lib/hosts';
import { canUseLocalPaths, isAbsoluteLocalPath, openLocalPath } from '@/platform/pathActions';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/components/lib/utils';
import { basename, dirname, projectRelativeFile, type FileRef } from '@/domain/filePaths';
import { useIsMobile } from '@/lib/hooks';
import { MOBILE } from '@/platform/runtime';
import { t } from '@/lib/i18n';
import { Markdown, MarkdownFiles } from '@/features/markdown/Markdown';
import { MarkdownImages, useImageResolver } from '@/features/markdown/images';
import { CodeView } from './CodeView';
import { ImageView } from './ImageView';
import { EditTextFileDialog } from './EditTextFileDialog';
import { PathMenu } from './PathMenu';
import { ViewerIconButton } from './ViewerIconButton';
import { fileDockStore, fileEntryKey, type FileEntry } from './fileDockState';
import { fileLineReference, type FileReference } from './fileReference';
import { MAX_EDIT_BYTES, MAX_RENDER_BYTES, dirOf, formatBytes, resolveProjectPath, shikiLang, splitLine, svgDataUrl, viewKind } from './fileView';

export function FileViewer({ sessionId, path, base, locate, onClose }: { sessionId: string; path: string; base?: string[]; locate?: boolean; onClose: () => void }) {
  const backend = useBackend();
  const mobile = useIsMobile();
  const [stack, setStack] = useState<FileEntry[]>(() => [{ path, base, ...(locate ? { locate } : {}) }]);
  // The surface store may open another file while this one is shown: it goes on the back stack.
  const propKey = fileEntryKey({ path, base, locate });
  const seen = useRef(propKey);
  useEffect(() => {
    if (seen.current === propKey) return;
    seen.current = propKey;
    setStack(old => [...old, { path, base, ...(locate ? { locate } : {}) }]);
  }, [propKey, path, base, locate]);
  const push = useCallback((e: FileEntry) => setStack(old => fileEntryKey(old[old.length - 1]) === fileEntryKey(e) ? old : [...old, e]), []);
  const back = useCallback(() => setStack(old => old.length > 1 ? old.slice(0, -1) : old), []);
  const top = stack[stack.length - 1];

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        className={cn(
          'flex flex-col gap-0 overflow-hidden bg-background p-0',
          mobile
            ? 'inset-0 top-0 left-0 h-dvh w-screen max-w-none translate-x-0 translate-y-0 rounded-none border-0 data-open:zoom-in-100 data-closed:zoom-out-100'
            : 'h-[85vh] w-[calc(100%-4rem)] max-w-5xl rounded-2xl',
        )}
      >
        <FilePane
          key={`${stack.length}:${fileEntryKey(top)}`}
          sessionId={sessionId}
          entry={top}
          mobile={mobile}
          onBack={stack.length > 1 ? back : undefined}
          onOpen={push}
          onDock={(entry, source) => {
            fileDockStore(backend).getState().open(sessionId, { kind: 'file', ...entry, source });
            onClose();
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

type Loaded = { file: FileContent; src?: string };

export function FilePane({ sessionId, entry, mobile, initialSource, onBack, onOpen, onDock, onReference }: {
  sessionId: string; entry: FileEntry; mobile: boolean; initialSource?: boolean;
  onBack?: () => void; onOpen: (entry: FileEntry) => void; onDock?: (entry: FileEntry, source: boolean) => void;
  onReference?: (reference: FileReference) => void;
}) {
  const backend = useBackend();
  const { path: asWritten, line } = entry.scope ? entry : splitLine(entry.path);
  // The path actually opened: the one written, or the one found when that did not open.
  const [found, setFound] = useState<string>();
  const [candidates, setCandidates] = useState<ResolvedFile[]>();
  const requested = found ?? asWritten;
  const [loaded, setLoaded] = useState<Loaded>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  // A Markdown file opened at a line shows its source, where the line is.
  const [source, setSource] = useState(initialSource ?? !!line);

  useEffect(() => {
    let live = true;
    let held: string | undefined;
    // An object URL the backend made for this file is ours: released when the entry closes or is replaced.
    const release = (url?: string) => { if (url?.startsWith('blob:')) URL.revokeObjectURL(url); };
    setLoaded(undefined);
    setError('');
    // A path that does not open as written may be relative to another directory or worktree: look for it.
    const locate = async (cause?: Error) => {
      if (entry.scope || !backend.resolveFile) throw cause ?? new Error(t('File not found', '文件不存在'));
      const matches = await backend.resolveFile(sessionId, asWritten, entry.base);
      if (!live) return;
      if (matches.length === 1 && !entry.locate) { setFound(matches[0].path); return; }
      if (!matches.length) throw cause ?? new Error(t('No file with this name was found in the session\'s directories or worktrees.', '在会话目录和 worktree 中没有找到同名文件。'));
      setCandidates(matches);
    };
    setCandidates(undefined);
    if (entry.locate && found === undefined) {
      locate().catch(err => { if (live) setError(err instanceof Error ? err.message : String(err)); });
      return () => { live = false; };
    }
    backend.readFile(sessionId, requested, entry.base, entry.scope).then(async file => {
      try {
        const src = viewKind(file) === 'image' ? await imageSource(file) : undefined;
        if (live) {
          held = file.url;
          setLoaded({ file, src });
          return;
        }
      } catch (err) {
        if (live) setError(err instanceof Error ? err.message : String(err));
      }
      release(file.url);
    }, err => {
      if (!live) return;
      const missing = found === undefined && err instanceof BackendError && err.status === 404;
      (missing ? locate(err) : Promise.reject(err)).catch(e => { if (live) setError(e instanceof Error ? e.message : String(e)); });
    });
    return () => { live = false; release(held); };
  }, [backend, sessionId, requested, asWritten, found, entry, attempt]);
  const images = useImageResolver(sessionId, entry.scope === 'project' ? entry.path : undefined);

  const cwd = useApp(state => state.sessions.find(session => session.id === sessionId)?.cwd) ?? '';
  const canEditText = useApp(state => hasFeature(state.info, 'project-text-edit'));
  const canEditHostText = useApp(state => hasFeature(state.info, 'host-text-edit'));
  const [editing, setEditing] = useState<{ path: string; scope: 'project' | 'host' }>();
  const file = loaded?.file;
  const shownPath = file?.path || requested;
  const referencePath = entry.scope === 'project' ? requested : shownPath;
  const name = basename(shownPath);
  const kind = file ? viewKind(file) : undefined;
  const text = kind === 'binary' || kind === 'too-large' ? undefined : file?.text;
  const projectPath = entry.scope === 'project' ? requested : projectRelativeFile(cwd, shownPath);
  const editTarget = text === undefined || (file?.size ?? text.length) > MAX_EDIT_BYTES ? undefined
    : canEditText && projectPath ? { path: projectPath, scope: 'project' as const }
    : canEditHostText && file && isAbsoluteLocalPath(file.path) ? { path: file.path, scope: 'host' as const }
    : undefined;
  const fileSize = file?.size === undefined ? undefined : formatBytes(file.size);
  const large = !!file?.text && Math.max(file.size ?? 0, file.text.length) > MAX_RENDER_BYTES;
  const Title = onDock ? DialogTitle : 'h2';
  const iconClass = mobile ? 'size-9' : undefined;
  // The file in hand downloads at once; one sent without content (too large, or a binary) through a host link.
  const [saving, setSaving] = useState(false);
  const canDownload = !!file && (entry.scope !== 'host' || !!file.url || file.text !== undefined);
  const [confirmPath, setConfirmPath] = useState<string>();
  const [opening, setOpening] = useState(false);
  const canOpenFile = !!file && canUseLocalPaths(apiBase) && isAbsoluteLocalPath(file.path);
  const openFile = async () => {
    if (opening || !canOpenFile || !confirmPath || confirmPath !== file.path) return;
    setOpening(true);
    try {
      await openLocalPath(apiBase, confirmPath, 'open-file');
    } catch (error) {
      toast(t(`Could not open the file: ${String(error)}`, `无法打开文件：${String(error)}`), { variant: 'warning' });
    } finally {
      setOpening(false);
      setConfirmPath(undefined);
    }
  };
  const download = useCallback(async () => {
    if (!file || saving) return;
    // The app's WebView cannot save a blob: it is fetched again as a ticket link and handed to the system browser.
    const viaLink = MOBILE && entry.scope !== 'host';
    if (!viaLink && (file.url || file.text !== undefined)) { save(file, name); return; }
    if (entry.scope === 'host') {
      if (MOBILE) toast(t('Saving host files is not supported in the app yet.', '应用内暂不支持保存主机文件。'), { variant: 'warning' });
      return;
    }
    setSaving(true);
    try {
      const link = await backend.fileLink(sessionId, requested, entry.base, entry.scope);
      saveUrl(link.url, link.name || name);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [file, saving, name, backend, sessionId, requested, entry.base, entry.scope]);

  // Links in a document resolve against its directory first, then the directories it was opened with.
  const openLink = useCallback((ref: FileRef, bases: string[]) => {
    if (entry.scope === 'project') {
      const path = resolveProjectPath(entry.path, ref.path);
      if (path) onOpen({ path, line: ref.line, scope: 'project' });
      return;
    }
    const dirs = [...new Set([dirname(shownPath), ...bases, ...(entry.base ?? [])].filter(Boolean))];
    onOpen({ path: ref.line ? `${ref.path}:${ref.line}` : ref.path, base: dirs });
  }, [shownPath, entry, onOpen]);

  const fileActions = <div className="flex flex-wrap justify-center gap-2">
    {canOpenFile && <Button size="lg" onClick={() => setConfirmPath(shownPath)}><ExternalLink />{t('Open on this computer', '在本机打开')}</Button>}
    {canDownload && <DownloadButton saving={saving} onClick={() => void download()} />}
  </div>;

  let body: ReactNode;
  if (candidates && !error) {
    body = (
      <Notice icon={<FileSearch />} title={t('Which file do you mean?', '你指的是哪个文件？')}
        detail={t(`“${asWritten}” was not found as written. These files match:`, `按原路径没有找到「${asWritten}」。下列文件可能是它：`)}>
        <ul className="flex max-h-64 w-full flex-col gap-1 overflow-y-auto text-left">
          {candidates.map(c => (
            <li key={c.path}>
              <button type="button" onClick={() => { setCandidates(undefined); setFound(c.path); }}
                className="w-full rounded-md px-2 py-1.5 text-left hover:bg-surface-hover">
                <span className="block break-all text-ui-sm text-foreground">{c.path}</span>
                <span className="block text-ui-xs text-foreground-subtlest">{c.via === 'worktree' ? t('Another worktree', '其他 worktree') : c.via === 'named' ? t('Directory named in the conversation', '对话中提到的目录') : t('Session directory', '会话目录')}</span>
              </button>
            </li>
          ))}
        </ul>
      </Notice>
    );
  } else if (error) {
    body = (
      <Notice icon={<FileWarning />} title={t('Cannot open the file', '无法打开文件')} detail={error}>
        <Button variant="outline" size="lg" onClick={() => setAttempt(a => a + 1)}>{t('Try again', '重试')}</Button>
      </Notice>
    );
  } else if (!file) {
    body = <div className="flex h-full items-center justify-center gap-2 text-ui-sm text-foreground-subtle"><Spinner className="size-3.5" />{t('Loading…', '加载中…')}</div>;
  } else if (kind === 'too-large') {
    body = (
      <Notice icon={<FileWarning />} title={t('File too large', '文件过大')} detail={fileSize ? t(`${fileSize} is over the preview limit.`, `${fileSize}，超过预览上限。`) : t('This file exceeds the preview limit.', '此文件超过预览上限。')}>
        {fileActions}
      </Notice>
    );
  } else if (kind === 'image' && loaded?.src) {
    body = <ImageView src={loaded.src} alt={name} />;
  } else if (kind === 'binary' || kind === 'image') {
    body = (
      <Notice icon={<FileText />} title={t('This file cannot be previewed', '此文件无法预览')} detail={[file.mime || t('Binary file', '二进制文件'), fileSize].filter(Boolean).join(' · ')}>
        {fileActions}
      </Notice>
    );
  } else if (kind === 'markdown' && !source && !large) {
    body = (
      <div className="h-full overflow-auto">
        <MarkdownFiles.Provider value={openLink}>
          <MarkdownImages.Provider value={images}>
            <div className={cn('mx-auto max-w-3xl', mobile || !onDock ? 'px-4 py-4' : 'px-10 py-8')}>
              <Markdown text={file.text!} dir={dirname(shownPath)} />
            </div>
          </MarkdownImages.Provider>
        </MarkdownFiles.Provider>
      </div>
    );
  } else {
    body = <CodeView code={file.text ?? ''} lang={large ? '' : kind === 'markdown' ? 'markdown' : shikiLang(shownPath)} line={line}
      onReference={onReference ? (lines, first, last) => onReference(fileLineReference(referencePath, lines, first, last)) : undefined} />;
  }

  return (
    <>
      <header className={cn('flex shrink-0 items-center border-b border-border/60 bg-background',
        mobile ? 'gap-0.5 pr-1 pl-2' : 'gap-1.5 pr-2 pl-3', onDock ? (mobile ? 'min-h-12 pt-safe' : 'h-12') : 'h-9')}>
        {onBack && <ViewerIconButton label={t('Back', '返回')} className={iconClass} onClick={onBack}><ArrowLeft /></ViewerIconButton>}
        {!mobile && <KindIcon kind={kind} />}
        <Title className="flex min-w-0 flex-1 items-baseline gap-2 text-ui-base font-medium text-foreground" title={shownPath}>
          <span className="truncate">{name}{line ? <span className="text-foreground-subtle">:{line}</span> : null}</span>
          {!mobile && onDock && <span className="min-w-0 truncate text-ui-sm font-normal text-foreground-subtlest">{dirOf(shownPath)}</span>}
        </Title>
        {kind === 'markdown' && !large && (
          <div role="group" className={cn('mr-1 flex shrink-0 items-center rounded-lg bg-surface', mobile ? 'p-0' : 'p-0.5')}>
            {[false, true].map(isSource => (
              <button
                key={String(isSource)}
                type="button"
                aria-pressed={source === isSource}
                onClick={() => setSource(isSource)}
                className={cn(
                  'rounded-md text-ui-sm transition-colors',
                  mobile ? 'h-8 px-2' : 'h-6 px-2',
                  source === isSource ? 'bg-background text-foreground shadow-xs' : 'text-foreground-subtle hover:text-foreground',
                )}
              >
                {isSource ? t('Source', '源码') : mobile ? t('View', '预览') : t('Rendered', '渲染')}
              </button>
            ))}
          </div>
        )}
        {text !== undefined && <CopyButton text={text} label={t('Copy file contents', '复制文件内容')} size="icon-md" className={iconClass} />}
        {editTarget && <ViewerIconButton label={t('Edit file', '编辑文件')} className={iconClass}
          onClick={() => setEditing(editTarget)}><Pencil /></ViewerIconButton>}
        <PathMenu path={shownPath} onOpenFile={canOpenFile ? () => setConfirmPath(shownPath) : undefined} />
        {onReference && file && <ViewerIconButton label={t('Reference file path in chat', '引用文件路径到对话')} className={iconClass}
          onClick={() => onReference({ path: referencePath })}><MessageSquarePlus aria-hidden /></ViewerIconButton>}
        {canDownload && <ViewerIconButton label={t('Download', '下载')} className={iconClass} disabled={saving} onClick={() => void download()}>{saving ? <Spinner /> : <Download />}</ViewerIconButton>}
        {onDock && <>
          <ViewerIconButton label={t('Move to the file panel', '移到文件栏')} className={iconClass} onClick={() => {
            const loadedEntry = shownPath === requested ? entry : { path: line ? `${shownPath}:${line}` : shownPath };
            onDock(loadedEntry, source);
          }}><PanelRightOpen /></ViewerIconButton>
          <DialogPrimitive.Close asChild>
            <Button type="button" variant="ghost" size="icon-md" aria-label={t('Close', '关闭')} className={cn('text-foreground-subtle hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring', iconClass)}><X /></Button>
          </DialogPrimitive.Close>
        </>}
      </header>
      <div className="relative min-h-0 flex-1">{body}</div>
      {editing && <EditTextFileDialog sessionId={sessionId} {...editing} mobile={mobile}
        onClose={() => setEditing(undefined)} onSaved={() => setAttempt(value => value + 1)} />}
      <ConfirmDialog open={canOpenFile && confirmPath === shownPath} busy={opening}
        onOpenChange={open => { if (!open && !opening) setConfirmPath(undefined); }}
        title={t('Open this file on your computer?', '在本机打开此文件？')}
        description={t('The system will open the file using its default action. Executable files may start a program.', '系统将按默认方式打开文件。可执行文件可能启动程序。')}
        confirmLabel={t('Open', '打开')} onConfirm={() => void openFile()}>
        <p className="select-text break-all font-mono text-ui-xs text-foreground-subtle">{confirmPath}</p>
      </ConfirmDialog>
      {!mobile && file && (kind === 'code' || (kind === 'markdown' && (source || large))) && (
        <footer className="flex h-7 shrink-0 items-center gap-3 border-t border-border/60 px-4 text-ui-xs text-foreground-subtlest tabular-nums">
          <span>{t(`${countLines(file.text ?? '')} lines`, `${countLines(file.text ?? '')} 行`)}</span>
          {fileSize && <span>{fileSize}</span>}
          {large && <span>{t('Shown as plain text (over 2 MiB)', '超过 2 MiB，按纯文本显示')}</span>}
          <span className="ml-auto">{large ? 'text' : kind === 'markdown' ? 'markdown' : shikiLang(shownPath) || 'text'}</span>
        </footer>
      )}
    </>
  );
}

const countLines = (text: string) => (text.replace(/\n$/, '').match(/\n/g)?.length ?? 0) + 1;

/** An image's src: SVG only ever as a data: URL, so it cannot run scripts or load anything. */
async function imageSource(file: FileContent): Promise<string | undefined> {
  const svg = file.mime === 'image/svg+xml' || /\.svg$/i.test(file.path);
  if (!svg) return file.url;
  if (file.text !== undefined) return svgDataUrl(file.text);
  if (!file.url) return undefined;
  if (file.url.startsWith('data:')) return file.url;
  const text = await (await fetch(file.url)).text();
  return svgDataUrl(text);
}

function save(file: FileContent, name: string) {
  let url = file.url;
  let made = false;
  if (!url && file.text !== undefined) { url = URL.createObjectURL(new Blob([file.text], { type: file.mime || 'text/plain' })); made = true; }
  if (!url) return;
  saveUrl(url, name);
  if (made) window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Lets the browser save a URL as a download. */
function saveUrl(url: string, name: string) {
  const a = document.createElement('a');
  a.href = url; a.download = name; a.rel = 'noopener';
  document.body.append(a); a.click(); a.remove();
}

function DownloadButton({ saving, onClick }: { saving: boolean; onClick: () => void }) {
  return (
    <Button variant="outline" size="lg" disabled={saving} onClick={onClick}>
      {saving ? <Spinner /> : <Download />}{saving ? t('Preparing…', '准备中…') : t('Download', '下载')}
    </Button>
  );
}

function KindIcon({ kind }: { kind?: string }) {
  const Icon = kind === 'image' ? FileImage : kind === 'code' ? FileCode2 : FileText;
  return <Icon className="ml-1 size-4 shrink-0 text-foreground-subtlest" aria-hidden />;
}

function Notice({ icon, title, detail, children }: { icon: ReactNode; title: string; detail?: string; children?: ReactNode }) {
  return (
    <div className="flex h-full items-center justify-center p-6">
      <div className="flex max-w-sm flex-col items-center gap-3 rounded-xl border border-border/60 bg-card px-6 py-5 text-center">
        <span className="text-foreground-subtlest [&_svg]:size-6">{icon}</span>
        <div className="text-ui-base font-medium text-foreground">{title}</div>
        {detail && <p className="text-ui-sm break-all text-foreground-subtle">{detail}</p>}
        {children}
      </div>
    </div>
  );
}
