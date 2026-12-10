import { useState, type MouseEvent, type ReactElement } from 'react';
import { ArrowDownToLine, Copy, ExternalLink, FileCode, FileSearch, FolderOpen, Link, Quote, Search, Server, ShieldCheck, TextCursor } from 'lucide-react';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu';
import { toast } from '@/components/ui/toast';
import { copyText } from '@/domain/clipboard';
import { conversationLink, markdownLink, type ConversationLink } from '@/domain/conversationLinks';
import { browserSessionBase, browserSessionUrl } from '@/lib/sessionLinks';
import { t } from '@/lib/i18n';
import { useBackend } from '@/backend/backend';
import { isLoopbackHost, isNetworkLocalHost } from '@/domain/hostLinks';
import { openLink } from '@/lib/openLink';
import { hasFeature, parseHash, select, useApp } from '@/store/app';
import type { FileReference } from '@/features/files/fileReference';
import { useConversation } from './context';
import { useHistoryEdit } from './HistoryComposer';

export type MenuTarget = {
  selection?: string;
  anchor?: HTMLAnchorElement;
  link?: ConversationLink;
};

export function getMenuTarget(event: Pick<MouseEvent<HTMLElement>, 'target' | 'currentTarget'>): MenuTarget {
  const element = event.target instanceof Element ? event.target : null;
  const selection = window.getSelection();
  const pointed = selection && !selection.isCollapsed && selection.rangeCount && element
    && selection.getRangeAt(0).intersectsNode(element) && selection.getRangeAt(0).intersectsNode(event.currentTarget);
  const text = pointed ? selection.toString() : undefined;
  const anchor = element?.closest<HTMLAnchorElement>('a[href]');
  if (!anchor || !event.currentTarget.contains(anchor)) return { selection: text };
  const href = anchor.getAttribute('href') || '';
  return {
    selection: text,
    anchor,
    link: conversationLink(href, anchor.dataset.ccFilePath, location.href, browserSessionBase()),
  };
}

export async function copyMenuText(text: string, label: string) {
  try {
    await copyText(text);
    toast(label, { dedupeKey: 'transcript-copy' });
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), { variant: 'warning' });
  }
}

interface PromptActions {
  quote?: (text: string) => void;
  referenceFile?: (file: FileReference) => void;
}

/** A web link to an address only the host or its network can reach. */
function hostLocal(link: { kind: string; value: string }): boolean {
  if (link.kind !== 'web') return false;
  try { const url = new URL(link.value); return /^https?:$/.test(url.protocol) && isNetworkLocalHost(url.hostname); } catch { return false; }
}

/** A trusted page shares the app's origin: only over https, or on the host itself. */
function canTrust(value: string): boolean {
  try { const url = new URL(value); return url.protocol === 'https:' || isLoopbackHost(url.hostname); } catch { return false; }
}

function LinkContextItems({ anchor, link, quote, referenceFile }: Omit<MenuTarget, 'selection'> & PromptActions) {
  const { session, native } = useConversation();
  const backend = useBackend();
  const sessionId = native ? undefined : session.id;
  if (!anchor || !link) return null;
  const text = anchor.textContent?.trim() || anchor.querySelector('img')?.alt || '';
  const copy = (value: string) => void copyMenuText(value, t('Copied.', '已复制。'));
  if (link.kind === 'file') {
    const line = Number(anchor.dataset.ccFileLine) || undefined;
    const path = line ? `${link.value}:${line}` : link.value;
    return <>
      <ContextMenuItem onSelect={() => anchor.click()}><FolderOpen />{t('Open file', '打开文件')}</ContextMenuItem>
      {sessionId && <ContextMenuItem onSelect={() => {
        let base: string[] | undefined;
        try { base = anchor.dataset.ccFileBases ? JSON.parse(anchor.dataset.ccFileBases) as string[] : undefined; } catch { /* no bases */ }
        useApp.getState().open({ type: 'file', sessionId, path, locate: true, ...(base?.length ? { base } : {}) });
      }}><FileSearch />{t('Find file…', '查找文件…')}</ContextMenuItem>}
      <ContextMenuItem onSelect={() => copy(path)}><Copy />{t('Copy file path', '复制文件路径')}</ContextMenuItem>
      {referenceFile && <ContextMenuItem onSelect={() => referenceFile({ path: link.value, startLine: line })}><FileCode />{t('Reference file in prompt', '在输入框中引用文件')}</ContextMenuItem>}
    </>;
  }

  return <>
    {link.kind !== 'unsupported' && <>
      {link.open && <ContextMenuItem onSelect={() => {
        if (link.kind === 'heading') anchor.click();
        else if (link.kind === 'web') void openLink(backend, link.value, 'auto');
        else window.open(link.value, '_blank', 'noopener,noreferrer');
      }}><ExternalLink />{link.kind === 'heading' ? t('Go to heading', '跳到标题')
        : link.kind === 'session' ? t('Open session in browser', '在浏览器打开会话') : t('Open link', '打开链接')}</ContextMenuItem>}
      {hostLocal(link) && backend.createProxyLink && <>
        <ContextMenuItem onSelect={() => void openLink(backend, link.value, 'proxy')}><Server />{t('Open through the host', '经宿主反代打开')}</ContextMenuItem>
        {canTrust(link.value) && <ContextMenuItem onSelect={() => void openLink(backend, link.value, 'trusted')}><ShieldCheck />{t('Open through the host (trusted site)', '经宿主反代打开（信任此站点）')}</ContextMenuItem>}
        <ContextMenuItem onSelect={() => void openLink(backend, link.value, 'direct')}><ExternalLink />{t('Open directly', '直接打开')}</ContextMenuItem>
      </>}
      {link.kind === 'session' && <ContextMenuItem onSelect={() => {
        const target = parseHash(new URL(link.value).hash);
        if (target) select(target);
      }}><Link />{t('Open in current tab', '在当前标签页打开')}</ContextMenuItem>}
      <ContextMenuItem onSelect={() => copy(link.value)}><Link />{link.kind === 'heading' ? t('Copy heading anchor', '复制标题锚点') : t('Copy link address', '复制链接地址')}</ContextMenuItem>
      <ContextMenuItem onSelect={() => copy(markdownLink(text, link.value))}><FileCode />{t('Copy as Markdown link', '复制为 Markdown 链接')}</ContextMenuItem>
      {quote && link.kind !== 'heading' && <ContextMenuItem onSelect={() => quote(markdownLink(text, link.value))}><Quote />{t('Quote link in prompt', '在输入框中引用链接')}</ContextMenuItem>}
    </>}
    {text && <ContextMenuItem onSelect={() => copy(text)}><TextCursor />{t('Copy link text', '复制链接文字')}</ContextMenuItem>}
  </>;
}

export function TranscriptTargetItems({ target, quote, referenceFile }: { target: MenuTarget } & PromptActions) {
  const { selection, anchor, link } = target;
  const hasLinkAction = anchor && link && (link.kind !== 'unsupported' || anchor.textContent?.trim() || anchor.querySelector('img')?.alt);
  return <>
    {hasLinkAction && <><LinkContextItems {...target} quote={quote} referenceFile={referenceFile} /><ContextMenuSeparator /></>}
    {selection && <>
      <ContextMenuItem onSelect={() => void copyMenuText(selection, t('Selection copied.', '已复制选中内容。'))}><Copy />{t('Copy selection', '复制选中内容')}</ContextMenuItem>
      {quote && <ContextMenuItem onSelect={() => quote(selection)}><Quote />{t('Quote selection in prompt', '在输入框中引用选中文本')}</ContextMenuItem>}
      <ContextMenuSeparator />
    </>}
  </>;
}

export function TranscriptContextMenu({ children, latest }: { children: ReactElement; latest: () => void }) {
  const { session, native, mobile, quote, referenceFile } = useConversation();
  const editor = useHistoryEdit();
  // Antigravity's own history is not searchable from the host.
  const canSearch = useApp(s => hasFeature(s.info, 'message-search')) && native !== 'agy';
  const [target, setTarget] = useState<MenuTarget>({});
  if (mobile) return children;

  const sessionUrl = browserSessionUrl(native ? { kind: 'native', id: session.id, provider: native } : { kind: 'session', id: session.id });
  const activeQuote = editor?.draft ? undefined : quote;
  return <ContextMenu modal={false}>
    <ContextMenuTrigger asChild
      onContextMenuCapture={event => {
        if (event.target instanceof Element && event.target.closest('input, textarea, [contenteditable=true]')) event.stopPropagation();
      }}
      onContextMenu={event => { if (!event.defaultPrevented) setTarget(getMenuTarget(event)); }}
      onPointerDown={event => { if (event.pointerType !== 'mouse') setTarget(getMenuTarget(event)); }}>
      {children}
    </ContextMenuTrigger>
    <ContextMenuContent className="max-h-(--radix-context-menu-content-available-height) overflow-y-auto">
      <TranscriptTargetItems target={target} quote={activeQuote} referenceFile={editor?.draft ? undefined : referenceFile} />
      {canSearch && <ContextMenuItem onSelect={() => useApp.getState().open({ type: 'session-search', id: session.id, native })}>
        <Search />{t('Search this conversation', '搜索此会话')}
      </ContextMenuItem>}
      <ContextMenuItem onSelect={latest}><ArrowDownToLine />{t('Jump to latest', '回到最新')}</ContextMenuItem>
      {sessionUrl && <ContextMenuItem onSelect={() => void copyMenuText(sessionUrl, t('Session link copied.', '已复制会话链接。'))}>
        <Link />{t('Copy session link', '复制会话链接')}
      </ContextMenuItem>}
    </ContextMenuContent>
  </ContextMenu>;
}
