import { useEffect, useRef, useState } from 'react';
import { ArrowUp, ChevronRight, Download, FileText, Folder, FolderOpen, HardDrive, RefreshCw, Search } from 'lucide-react';
import { cn } from '@/components/lib/utils';
import { useBackend } from '@/backend/backend';
import type { FileScope, HostFileListing, ProjectFileListing } from '@/backend/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { basename, hostDirectoryCrumbs, hostDirectoryParent } from '@/domain/filePaths';
import { toast } from '@/components/ui/toast';
import { hasFeature, useApp } from '@/store/app';
import { t } from '@/lib/i18n';
import { downloadFile } from './download';
import { ViewerIconButton } from './ViewerIconButton';

type DirectoryRequest = { path: string };
type DirectoryListing = ProjectFileListing & Partial<Pick<HostFileListing, 'path' | 'parent'>>;
type DirectoryResult = { request: DirectoryRequest } & ({ listing: DirectoryListing } | { error: string });

export function ProjectFiles({ sessionId, cwd, mobile, canBrowseHost, onOpen, onQuickOpen, visible }: {
  sessionId: string; cwd: string; mobile: boolean; canBrowseHost: boolean; onOpen: (path: string, scope: FileScope) => void;
  onQuickOpen?: () => void; visible: boolean;
}) {
  const backend = useBackend();
  const [projectRequest, setProjectRequest] = useState<DirectoryRequest>({ path: '' });
  const [hostRequest, setHostRequest] = useState<DirectoryRequest>();
  const [address, setAddress] = useState<string>();
  const [result, setResult] = useState<DirectoryResult>();
  const browsingHost = canBrowseHost && hostRequest !== undefined;
  const request = browsingHost ? hostRequest : projectRequest;
  const canDownloadHost = useApp(state => hasFeature(state.info, 'host-file-download'));
  const [saving, setSaving] = useState<string>();
  const download = async (path: string) => {
    if (saving) return;
    setSaving(path);
    try {
      await downloadFile(backend, sessionId, path, undefined, browsingHost ? 'host' : 'project');
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), { variant: 'warning' });
    } finally {
      setSaving(undefined);
    }
  };
  const breadcrumbs = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const current = result?.request === request ? result : undefined;
  const listing = current && 'listing' in current ? current.listing : undefined;
  const parts = projectRequest.path ? projectRequest.path.split('/') : [];
  const root = basename(cwd.replace(/[\\/]+$/, '')) || cwd || t('Project', '项目');
  const hostPath = listing?.path ?? (request.path || cwd);
  const hostParent = listing?.parent;
  const input = address ?? hostPath;
  const crumbs = browsingHost ? hostDirectoryCrumbs(hostPath)
    : [{ path: '', label: root }, ...parts.map((label, index) => ({ path: parts.slice(0, index + 1).join('/'), label }))];

  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    const loading = browsingHost
      ? backend.hostFiles(sessionId, request.path, controller.signal)
      : backend.projectFiles(sessionId, request.path, controller.signal);
    loading.then(listing => {
      if (!controller.signal.aborted) setResult({ request, listing });
    }, error => {
      if (!controller.signal.aborted) setResult({ request, error: error instanceof Error ? error.message : String(error) });
    });
    return () => controller.abort();
  }, [backend, browsingHost, sessionId, request, visible]);

  useEffect(() => {
    const nav = breadcrumbs.current;
    if (visible && nav) nav.scrollLeft = nav.scrollWidth;
  }, [browsingHost, hostPath, projectRequest.path, visible]);

  const focusList = () => {
    if (!list.current) return;
    list.current.scrollTop = 0;
    list.current.focus({ preventScroll: true });
  };
  const updateRequest = (path: string) => {
    setAddress(undefined);
    if (browsingHost) setHostRequest({ path });
    else setProjectRequest({ path });
  };
  const navigate = (path: string) => {
    focusList();
    updateRequest(path);
  };
  const refresh = () => updateRequest(request.path);
  const projectParent = parts.length ? parts.slice(0, -1).join('/') : undefined;
  const outsideParent = canBrowseHost && !browsingHost && !parts.length ? hostDirectoryParent(cwd) : undefined;
  const parent = browsingHost ? hostParent : projectParent ?? outsideParent;
  const currentDirectory = browsingHost ? hostPath : parts.at(-1) ?? root;
  const goUp = () => {
    if (outsideParent) {
      focusList();
      setAddress(undefined);
      setHostRequest({ path: outsideParent });
    } else if (parent !== undefined) navigate(parent);
  };
  const returnToProject = () => {
    focusList();
    setAddress(undefined);
    setHostRequest(undefined);
    setProjectRequest({ path: '' });
  };
  const browseHost = () => {
    focusList();
    setAddress(undefined);
    setHostRequest({ path: projectRequest.path ? `${cwd.replace(/[\\/]+$/, '')}/${projectRequest.path}` : '' });
  };
  const projectRootLabel = t('Back to project root', '返回项目根目录');
  const browseHostLabel = t('Browse host folders', '浏览宿主目录');
  const toolbarButtonClass = mobile ? 'h-11 w-9 shrink-0' : undefined;
  const crumbClass = mobile ? 'max-w-[85cqw] truncate' : undefined;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-9 shrink-0 items-center gap-0.5 border-b border-border/60 px-1">
        <ViewerIconButton label={t('Parent folder', '上级目录')} disabled={parent === undefined} onClick={goUp} className={toolbarButtonClass}><ArrowUp aria-hidden /></ViewerIconButton>
        <nav ref={breadcrumbs} tabIndex={0} aria-label={browsingHost ? t('Host path', '宿主路径') : t('Project path', '项目路径')}
          className={cn('min-w-0 flex-1 overflow-x-auto [scrollbar-width:thin]', mobile && '@container [scrollbar-width:none]')}>
          <ol className="flex w-max min-w-full items-center gap-0.5 whitespace-nowrap px-1 text-ui-sm text-foreground-subtle">
            {crumbs.map(({ path, label }, index) => {
              const title = !browsingHost && index === 0 ? cwd : path;
              return (
                <li key={path} className="flex items-center gap-0.5">
                  {index > 0 && <ChevronRight className="size-3 shrink-0 text-foreground-subtlest" aria-hidden />}
                  {index === crumbs.length - 1
                    ? <span aria-current="location" title={title} className={cn('px-1 font-medium text-foreground', crumbClass)}>{label}</span>
                    : <button type="button" title={title} onClick={() => navigate(path)}
                      className={cn('rounded px-1 py-0.5 hover:bg-surface-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring', mobile && 'min-h-10', crumbClass)}>{label}</button>}
                </li>
              );
            })}
          </ol>
        </nav>
        {browsingHost ? mobile ? (
          <ViewerIconButton label={projectRootLabel} onClick={returnToProject} className={toolbarButtonClass}><FolderOpen aria-hidden /></ViewerIconButton>
        ) : (
          <Button type="button" variant="ghost" size="sm" aria-label={projectRootLabel}
            onClick={returnToProject} className="shrink-0 gap-1 px-2 text-foreground-subtle hover:text-foreground">
            <FolderOpen aria-hidden />{projectRootLabel}
          </Button>
        ) : <>
          {parts.length > 0 && <ViewerIconButton label={projectRootLabel} onClick={returnToProject} className={toolbarButtonClass}><FolderOpen aria-hidden /></ViewerIconButton>}
          {canBrowseHost && (mobile ? (
            <ViewerIconButton label={browseHostLabel} onClick={browseHost} className={toolbarButtonClass}><HardDrive aria-hidden /></ViewerIconButton>
          ) : <Button type="button" variant="ghost" size="sm" aria-label={browseHostLabel}
            onClick={browseHost} className="shrink-0 gap-1 px-2 text-foreground-subtle hover:text-foreground">
            <HardDrive aria-hidden />{t('Host folders', '宿主目录')}
          </Button>)}
        </>}
        {!browsingHost && onQuickOpen && <ViewerIconButton label={t('Quick open project files (Ctrl/⌘+P)', '快速打开项目文件（Ctrl/⌘+P）')} onClick={onQuickOpen} className={toolbarButtonClass}><Search aria-hidden /></ViewerIconButton>}
        <ViewerIconButton label={t('Refresh folder', '刷新目录')} disabled={!current} onClick={refresh} className={toolbarButtonClass}><RefreshCw aria-hidden /></ViewerIconButton>
      </div>

      {browsingHost && <form className="flex shrink-0 items-center gap-1.5 border-b border-border/60 px-2 py-1.5"
        onSubmit={event => {
          event.preventDefault();
          if (input) navigate(input);
        }}>
        <Input size="lg" aria-label={t('Absolute host directory path', '宿主目录绝对路径')}
          autoCapitalize="off" autoComplete="off" spellCheck={false} value={input} onChange={event => setAddress(event.target.value)}
          className="min-w-0 flex-1 font-mono max-sm:text-mobile-input-safe" />
        <Button type="submit" variant="outline" size="sm" disabled={!input} className="shrink-0">{t('Go', '前往')}</Button>
      </form>}

      <div ref={list} role="region" tabIndex={-1} aria-label={currentDirectory}
        className="min-h-0 flex-1 overflow-auto outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring">
        {!current ? (
          <div role="status" className="flex items-center gap-2 px-4 py-3 text-ui-sm text-foreground-subtle">
            <Spinner className="size-3.5" aria-hidden />{t('Loading files…', '正在加载文件…')}
          </div>
        ) : 'error' in current ? (
          <div className="space-y-2 px-4 py-3 text-ui-sm">
            <p role="alert" className="break-words text-foreground-subtle">{current.error || t('Could not open this folder', '无法打开此目录')}</p>
            <Button type="button" variant="outline" size="sm" onClick={() => { list.current?.focus(); refresh(); }}>{t('Try again', '重试')}</Button>
          </div>
        ) : (
          <>
            {current.listing.entries.length === 0 ? (
              <p role="status" className="px-4 py-3 text-ui-sm text-foreground-subtle">{t('This folder is empty', '此目录为空')}</p>
            ) : (
              <ul className="space-y-0.5 px-1 py-1">
                {current.listing.entries.map(entry => {
                  const directory = entry.kind === 'directory';
                  const Icon = directory ? Folder : FileText;
                  return (
                    <li key={entry.path} className="group/file flex items-center rounded-md hover:bg-surface-hover">
                      <button type="button" title={entry.path} onClick={() => directory ? navigate(entry.path) : onOpen(entry.path, browsingHost ? 'host' : 'project')}
                        className={cn('flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-ui-sm focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring', mobile ? 'min-h-10' : 'min-h-8')}>
                        <Icon className="size-4 shrink-0 text-foreground-subtle" aria-hidden />
                        <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                        {directory && <ChevronRight className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden />}
                      </button>
                      {!directory && (!browsingHost || canDownloadHost) && (
                        <ViewerIconButton label={t(`Download ${entry.name}`, `下载 ${entry.name}`)} disabled={saving !== undefined} onClick={() => void download(entry.path)}
                          className={mobile ? 'size-10 shrink-0' : 'shrink-0 opacity-0 group-hover/file:opacity-100 focus-visible:opacity-100'}>
                          {saving === entry.path ? <Spinner aria-hidden /> : <Download aria-hidden />}
                        </ViewerIconButton>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {current.listing.truncated && <p className="border-t border-border/60 px-4 py-2 text-ui-xs text-foreground-subtle">
              {t('Only some entries are shown in this large folder.', '此目录内容较多，仅显示部分条目。')}
            </p>}
          </>
        )}
      </div>
    </div>
  );
}
