import { useEffect, useState } from 'react';
import { ArrowUp, ChevronRight, Folder, FolderPlus, Home } from 'lucide-react';
import { useBackend } from '@/backend/backend';
import { BackendError } from '@/backend/errors';
import type { HostDirectoryListing } from '@/backend/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { t } from '@/lib/i18n';
import { hasFeature, useApp } from '@/store/app';
import { SurfaceShell } from './SurfaceShell';
import { ErrorText, errorMessage } from './common';

export function HostDirectoryPicker({ initialPath, mobile, onClose, onPick }: {
  initialPath: string; mobile: boolean; onClose: () => void; onPick: (path: string) => void;
}) {
  const backend = useBackend();
  const [request, setRequest] = useState({ path: initialPath });
  const [address, setAddress] = useState<string>();
  const [result, setResult] = useState<{ request: typeof request; listing?: HostDirectoryListing; error?: string; missing?: boolean }>();
  const canCreate = useApp(state => hasFeature(state.info, 'host-mkdir'));
  const [naming, setNaming] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');
  const current = result?.request === request ? result : undefined;
  const listing = current?.listing;
  const input = address ?? listing?.path ?? request.path;
  const pathLabel = t('Host directory path', '宿主目录路径');

  useEffect(() => {
    const controller = new AbortController();
    backend.hostDirectories(request.path, controller.signal).then(listing => {
      if (!controller.signal.aborted) setResult({ request, listing });
    }, error => {
      if (!controller.signal.aborted) setResult({ request, error: errorMessage(error), missing: error instanceof BackendError && error.status === 404 });
    });
    return () => controller.abort();
  }, [backend, request]);

  const navigate = (path: string) => {
    setAddress(undefined);
    setRequest({ path });
  };
  const choose = () => { if (listing) onPick(listing.path); };
  const make = async (path: string) => {
    setCreating(true); setCreateError('');
    try {
      const made = await backend.createHostDirectory(path);
      setNaming(undefined);
      navigate(made.path);
    } catch (error) {
      setCreateError(errorMessage(error));
    } finally {
      setCreating(false);
    }
  };
  const folderName = (naming ?? '').trim();
  const badName = /[\\/:*?"<>|]/.test(folderName) || folderName === '.' || folderName === '..';
  const makeChild = () => {
    if (!listing || !folderName || badName) return;
    void make(`${listing.path.replace(/[\\/]+$/, '')}/${folderName}`);
  };

  return (
    <SurfaceShell open onOpenChange={open => { if (!open) onClose(); }} mobile={mobile}
      title={t('Choose a project folder', '选择项目目录')}
      description={t('Browse folders on the connected host.', '浏览当前宿主上的目录。')}
      footer={<>
        <Button type="button" variant="ghost" size="lg" onClick={onClose}>{t('Cancel', '取消')}</Button>
        <Button type="button" size="lg" disabled={!listing || input !== listing.path} onClick={choose}>{t('Use this folder', '选择此目录')}</Button>
      </>}>
      <div className="space-y-3">
        <form className="flex items-center gap-1" onSubmit={event => { event.preventDefault(); navigate(input.trim()); }}>
          <Button type="button" variant="ghost" size="icon-md" title={t('Parent folder', '上级目录')} aria-label={t('Parent folder', '上级目录')}
            disabled={!listing?.parent} onClick={() => { if (listing?.parent) navigate(listing.parent); }}><ArrowUp /></Button>
          <Button type="button" variant="ghost" size="icon-md" title={t('Host starting directory', '宿主起始目录')} aria-label={t('Host starting directory', '宿主起始目录')}
            onClick={() => navigate('')}><Home /></Button>
          <Input size="lg" aria-label={pathLabel} value={input} onChange={event => setAddress(event.target.value)}
            autoCapitalize="off" autoComplete="off" spellCheck={false} className="min-w-0 flex-1 font-mono max-sm:text-mobile-input-safe" />
          <Button type="submit" variant="outline" size="sm" disabled={!input.trim()}>{t('Go', '前往')}</Button>
          {canCreate && <Button type="button" variant="ghost" size="icon-md" title={t('New folder', '新建文件夹')} aria-label={t('New folder', '新建文件夹')}
            disabled={!listing || creating} onClick={() => { setCreateError(''); setNaming(naming === undefined ? '' : undefined); }}><FolderPlus /></Button>}
        </form>
        {naming !== undefined && (
          <form className="flex items-center gap-1" onSubmit={event => { event.preventDefault(); makeChild(); }}>
            <Input size="lg" autoFocus aria-label={t('New folder name', '新文件夹名称')} value={naming} onChange={event => setNaming(event.target.value)}
              placeholder={t('New folder name', '新文件夹名称')} autoCapitalize="off" autoComplete="off" spellCheck={false}
              aria-invalid={badName ? true : undefined} className="min-w-0 flex-1 max-sm:text-mobile-input-safe" />
            <Button type="submit" variant="outline" size="sm" disabled={!folderName || badName || creating}>
              {creating && <Spinner className="size-3.5" />}{t('Create', '创建')}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setNaming(undefined)}>{t('Cancel', '取消')}</Button>
          </form>
        )}
        {createError && <ErrorText>{createError}</ErrorText>}
        {(listing?.roots?.length ?? 0) > 1 && (
          <div role="group" aria-label={t('Host drives', '宿主磁盘')} className="flex flex-wrap gap-1">
            {listing?.roots?.map(root => <Button key={root} type="button" variant="outline" size="sm"
              disabled={listing.path === root} onClick={() => navigate(root)}>{root}</Button>)}
          </div>
        )}
        <div key={request.path} className="max-h-[45vh] min-h-32 overflow-auto rounded-lg border border-border/70">
          {!current ? (
            <p role="status" className="flex items-center gap-2 p-3 text-ui-sm text-foreground-subtle">
              <Spinner className="size-3.5" />{t('Loading folders…', '正在加载目录…')}
            </p>
          ) : current.error ? (
            <div className="space-y-2 p-2">
              <ErrorText>{current.error}</ErrorText>
              {current.missing && canCreate && input.trim() === request.path && request.path && (
                <div className="flex flex-wrap items-center gap-2 text-ui-sm">
                  <span className="min-w-0 break-all text-foreground-subtle">{t('This folder does not exist on the host.', '宿主上不存在此目录。')}</span>
                  <Button type="button" variant="outline" size="sm" disabled={creating} onClick={() => void make(request.path)}>
                    {creating && <Spinner className="size-3.5" />}{t('Create this folder', '创建此目录')}
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <>
              {listing?.entries.length ? (
                <ul className="p-1">
                  {listing.entries.map(entry => (
                    <li key={entry.path}>
                      <button type="button" title={entry.path} onClick={() => navigate(entry.path)}
                        className="flex min-h-9 w-full items-center gap-2 rounded-md px-2 text-left text-ui-sm hover:bg-surface-hover focus-visible:ring-1 focus-visible:ring-ring">
                        <Folder className="size-4 shrink-0 text-foreground-subtle" aria-hidden />
                        <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                        <ChevronRight className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden />
                      </button>
                    </li>
                  ))}
                </ul>
              ) : <p className="p-3 text-ui-sm text-foreground-subtle">{t('No subfolders', '没有子目录')}</p>}
              {listing?.truncated && <p className="px-3 py-2 text-ui-xs text-foreground-subtle">{t('Only some folders are shown.', '仅显示部分子目录。')}</p>}
            </>
          )}
        </div>
      </div>
    </SurfaceShell>
  );
}
