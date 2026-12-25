// Markdown for assistant messages, previews and the file viewer, on streamdown
// (as in ZCode).
//
// Streaming vs static: only text that is actually streaming (the tail
// assistant message of a running turn) uses mode="streaming" with
// parseIncompleteMarkdown. Finished text always renders static: remend's
// "complete unclosed markdown" otherwise misreads finished text such as
// `./src/**/*`, and ZCode traced a React #185 update loop to restored
// messages rendered in streaming mode (message.tsx).
//
// Extensions over plain GFM:
// - file paths in text and inline code become links that open the file viewer
//   (domain/filePaths; only inside a <MarkdownFiles> provider, else plain text), as do paths in code blocks;
// - "★ Insight" boxes (normalizeClaudeMarkdown → fenced INSIGHT_LANG) render as a card;
// - code blocks get a language label and copy button, highlighted by our own
//   shiki pass (highlight.ts), not streamdown's code plugin;
// - tables scroll horizontally; single newlines are line breaks (Claude writes for a terminal);
// - CJK text ends bare URLs (domain/autolinks).
import { createContext, memo, useContext, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { defaultRehypePlugins, defaultRemarkPlugins, defaultUrlTransform, Streamdown, type Components } from 'streamdown';
import { cjk } from '@streamdown/cjk';
import { CheckIcon, CopyIcon, ExternalLinkIcon, LinkIcon, ServerIcon, ShieldCheckIcon, SparklesIcon } from 'lucide-react';
import { cn } from '@/components/lib/utils';
import { normalizeClaudeMarkdown, INSIGHT_LANG } from '@/domain/markdownPreprocess';
import { absoluteDirs, fileHref, FILE_SCHEME, headingSlug, parseFileHref, rehypeHostImages, relativeTarget, remarkFilePaths, splitCodePaths, type FileRef } from '@/domain/filePaths';
import { remarkCjkAutolinks } from '@/domain/autolinks';
import { copyText } from '@/domain/clipboard';
import { desktopSessionHash, isSessionHash } from '@/domain/conversationLinks';
import { t } from '@/lib/i18n';
import { BackendContext } from '@/backend/backend';
import { openLink } from '@/lib/openLink';
import { useIsMobile } from '@/lib/hooks';
import { isLoopbackHost, isNetworkLocalHost } from '@/domain/hostLinks';
import { toast } from '@/components/ui/toast';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/components/ui/context-menu';
import { FILE_LINK_CLASS, HIGHLIGHT_MAX, useHighlight } from './highlight';
import { HostImage } from './images';
import './markdown.css';

// ---------- File links ----------

/** Opens a host file named in Markdown; absent where there is no session (plain text then). */
export type OpenFile = (ref: FileRef, bases: string[]) => void;
export const MarkdownFiles = createContext<OpenFile | null>(null);
/** Directories relative paths in the Markdown being rendered may be relative to. */
const Bases = createContext<string[]>([]);
const InsideLink = createContext(false);

/** An image named by a host path; other sources (http(s), data:) as they are. */
function MarkdownImage({ src, alt }: { src?: unknown; alt?: string }) {
  const open = useContext(MarkdownFiles);
  const bases = useContext(Bases);
  const insideLink = useContext(InsideLink);
  const file = typeof src === 'string' ? parseFileHref(src) || relativeTarget(src) : undefined;
  if (file) return <HostImage file={file} alt={alt} bases={bases} onOpen={open && !insideLink ? () => open(file, bases) : undefined} />;
  return typeof src === 'string' ? <img src={src} alt={alt || ''} loading="lazy" className="max-w-full rounded-lg" /> : null;
}

/** A trusted page shares the app's origin: only over https, or on the host itself. */
function canTrust(value: string): boolean {
  try { const url = new URL(value); return url.protocol === 'https:' || isLoopbackHost(url.hostname); } catch { return false; }
}

/** An address only the host or its network can reach. */
function hostLocal(value: string): boolean {
  try { return isNetworkLocalHost(new URL(value).hostname); } catch { return false; }
}

/** A web link. It opens as written; going through the host is the user's choice, from the long-press menu. */
function WebLink({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) {
  const backend = useContext(BackendContext);
  const phone = useIsMobile();
  const longPressed = useRef(0);
  const anchor = (
    <a {...props} href={href} target="_blank" rel="noopener noreferrer" className="text-icon-blue underline-offset-2 hover:underline"
      onContextMenu={phone ? () => { longPressed.current = Date.now(); } : undefined}
      onClick={e => {
        // The press that opened the menu must not also follow the link.
        if (phone && Date.now() - longPressed.current < 800) { e.preventDefault(); return; }
      }}>
      {children}
    </a>
  );
  // The phone has no right click: a long press opens the choices the desktop menu has.
  if (!phone || !href || !/^https?:/i.test(href)) return anchor;
  const through = !!backend?.createProxyLink && hostLocal(href);
  const copy = () => { void copyText(href).then(() => toast(t('Copied.', '已复制。'), { dedupeKey: 'link-copy' })).catch(() => undefined); };
  return (
    <ContextMenu modal={false}>
      <ContextMenuTrigger asChild>{anchor}</ContextMenuTrigger>
      {/* Held to the screen: a long press in the middle must not open a menu that runs off it. */}
      <ContextMenuContent collisionPadding={12} className="max-h-(--radix-context-menu-content-available-height) overflow-y-auto">
        {backend && <ContextMenuItem onSelect={() => void openLink(backend, href, 'direct')}><ExternalLinkIcon />{t('Open link', '打开链接')}</ContextMenuItem>}
        {backend && through && <>
          <ContextMenuItem onSelect={() => void openLink(backend, href, 'proxy')}><ServerIcon />{t('Open via host', '反代打开')}</ContextMenuItem>
          {canTrust(href) && <ContextMenuItem onSelect={() => void openLink(backend, href, 'trusted')}><ShieldCheckIcon />{t('Open via host (trusted)', '反代打开（信任站点）')}</ContextMenuItem>}
        </>}
        <ContextMenuItem onSelect={copy}><LinkIcon />{t('Copy link', '复制链接')}</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

export function FileLink({ file, children, className }: { file: FileRef; children: ReactNode; className?: string }) {
  const open = useContext(MarkdownFiles);
  const bases = useContext(Bases);
  if (!open) return <>{children}</>;
  const label = file.line ? `${file.path}:${file.line}` : file.path;
  return (
    <a
      href="#"
      data-cc-file-path={file.path}
      data-cc-file-line={file.line}
      data-cc-file-bases={bases.length ? JSON.stringify(bases) : undefined}
      className={cn(FILE_LINK_CLASS, className)}
      title={t(`Open ${label}`, `打开 ${label}`)}
      onClick={e => { e.preventDefault(); open(file, bases); }}
    >
      {children}
    </a>
  );
}

/** Text of a code box (a block without highlighting, a command, its output) with its file paths as links. */
export function CodeText({ text, language }: { text: string; language?: string }) {
  const open = useContext(MarkdownFiles);
  const parts = useMemo(() => open && text.length <= HIGHLIGHT_MAX ? splitCodePaths(text, language) : [text], [open, text, language]);
  return <>{parts.map((part, i) => typeof part === 'string' ? part : <FileLink key={i} file={part}>{part.text}</FileLink>)}</>;
}

/** CodeText outside Markdown: relative paths resolve against the absolute directories the text names. */
export function OutputText({ text }: { text: string }) {
  const bases = useMemo(() => absoluteDirs(text), [text]);
  return <Bases.Provider value={bases}><CodeText text={text} /></Bases.Provider>;
}

// ---------- Plugins ----------

type MdNode = { type: string; value?: string; children?: MdNode[] };

/** remark-breaks: a single newline inside a paragraph is a line break. */
function splitBreaks(node: MdNode): void {
  if (!node.children) return;
  const out: MdNode[] = [];
  for (const child of node.children) {
    if (child.type === 'text' && child.value?.includes('\n')) {
      child.value.split('\n').forEach((part, i) => { if (i) out.push({ type: 'break' }); if (part) out.push({ type: 'text', value: part }); });
    } else { splitBreaks(child); out.push(child); }
  }
  node.children = out;
}
const remarkBreaks = () => splitBreaks;

type HtmlNode = { tagName?: string; properties?: Record<string, unknown>; children?: HtmlNode[] };

function rewriteConversationLinks(node: HtmlNode) {
  if (node.tagName === 'a' && node.properties && typeof node.properties.href === 'string') {
    const { href } = node.properties;
    const relativeSession = /^(?:\/?index\.html|\/)(#\/.*)$/.exec(href)?.[1];
    const hash = desktopSessionHash(href) || (relativeSession && isSessionHash(relativeSession) ? relativeSession : undefined);
    if (hash) node.properties.href = hash;
    else {
      const file = relativeTarget(href);
      if (file) node.properties.href = fileHref(file);
    }
  }
  node.children?.forEach(rewriteConversationLinks);
}

const rehypeConversationLinks = () => rewriteConversationLinks;

const remarkPlugins = [...Object.values(defaultRemarkPlugins), remarkCjkAutolinks, remarkBreaks, remarkFilePaths];
const plugins = { cjk };

// Keep host file links and image paths through sanitization using the app's file scheme.
const [sanitize, schema] = defaultRehypePlugins.sanitize as unknown as [unknown, { protocols?: Record<string, string[]> }];
const fileProtocol = FILE_SCHEME.slice(0, -1);
const fileSchema = { ...schema, protocols: { ...schema.protocols, href: [...(schema.protocols?.href ?? []), fileProtocol], src: [...(schema.protocols?.src ?? []), fileProtocol] } };
const rehypePlugins = [defaultRehypePlugins.raw, rehypeHostImages, rehypeConversationLinks, [sanitize, fileSchema], defaultRehypePlugins.harden] as never;
const urlTransform = (url: string, key: string, node: never) => url.startsWith(FILE_SCHEME) ? url : defaultUrlTransform(url, key, node);

// ---------- Code ----------

function CopyButton({ text, className }: { text: string; className?: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copy = async () => {
    try { await copyText(text); setState('copied'); } catch { setState('failed'); }
    window.setTimeout(() => setState('idle'), 1600);
  };
  const label = state === 'copied' ? t('Copied', '已复制') : state === 'failed' ? t('Copy failed', '复制失败') : t('Copy', '复制');
  return (
    <button
      type="button"
      onClick={() => void copy()}
      className={cn('inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-ui-sm text-foreground-subtlest transition-colors hover:bg-surface-hover hover:text-foreground', className)}
      aria-label={label}
    >
      {state === 'copied' ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
      <span>{label}</span>
    </button>
  );
}

export function CodeBlock({ code, language }: { code: string; language: string }) {
  const text = code.replace(/\n$/, '');
  const open = useContext(MarkdownFiles);
  const bases = useContext(Bases);
  const html = useHighlight(text, language, !!open);
  const openPath = (e: MouseEvent<HTMLElement>) => {
    const link = e.target instanceof Element ? e.target.closest<HTMLElement>('a[data-cc-file-path]') : null;
    if (!link) return;
    e.preventDefault();
    open?.({ path: link.dataset.ccFilePath!, line: Number(link.dataset.ccFileLine) || undefined }, bases);
  };
  return (
    <div className="cc-code group/code my-3 overflow-hidden rounded-lg border border-border/60 bg-surface" data-language={language || undefined}>
      <div className="flex h-8 items-center justify-between border-b border-border/60 pr-1 pl-3">
        <span className="font-mono text-ui-sm text-foreground-subtlest">{language || 'text'}</span>
        <CopyButton text={text} />
      </div>
      {html !== undefined
        ? <div className="overflow-x-auto px-3 py-2.5 font-mono text-[12.5px] leading-[1.6]" onClick={openPath}
          data-cc-file-bases={bases.length ? JSON.stringify(bases) : undefined} dangerouslySetInnerHTML={{ __html: html }} />
        : <pre className="overflow-x-auto px-3 py-2.5 font-mono text-[12.5px] leading-[1.6] text-foreground"><code><CodeText text={text} language={language} /></code></pre>}
    </div>
  );
}

function Insight({ body }: { body: string }) {
  return (
    <aside className="my-3 rounded-xl border border-border/60 bg-surface/60 px-3.5 py-3">
      <div className="mb-1.5 flex items-center gap-1.5 text-ui-sm font-medium tracking-wide text-icon-blue">
        <SparklesIcon className="size-3.5" />
        Insight
      </div>
      <MarkdownBody text={body} streaming={false} className="text-ui-base text-foreground-subtle" />
    </aside>
  );
}

const languageOf = (className: unknown) => {
  const m = typeof className === 'string' ? /language-([^\s]+)/.exec(className) : null;
  return m ? m[1] : '';
};
const textOf = (children: ReactNode): string => typeof children === 'string' ? children : Array.isArray(children) ? children.map(textOf).join('') : '';

// ---------- Elements ----------

function scrollToHeading(from: Element, anchor: string) {
  let slug = anchor;
  try { slug = decodeURIComponent(anchor); } catch { /* keep raw */ }
  const scope = from.closest('.cc-markdown') || document;
  const heading = [...scope.querySelectorAll('h1, h2, h3, h4, h5, h6')].find(item => headingSlug(item.textContent || '') === slug.toLowerCase());
  heading?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

const heading = (Tag: 'h1' | 'h2' | 'h3' | 'h4', cls: string) =>
  ({ children, node: _n, className: _c, ...props }: { children?: ReactNode; node?: unknown; className?: string }) =>
    <Tag {...props} id={headingSlug(textOf(children)) || undefined} className={cn('scroll-mt-4 font-semibold text-foreground', cls)}>{children}</Tag>;

const components: Components = {
  h1: heading('h1', 'mt-5 mb-2 text-ui-xl'),
  h2: heading('h2', 'mt-5 mb-2 text-ui-lg'),
  h3: heading('h3', 'mt-4 mb-1.5 text-ui-base'),
  h4: heading('h4', 'mt-3 mb-1 text-ui-base text-foreground-subtle'),
  h5: heading('h4', 'mt-3 mb-1 text-ui-sm text-foreground-subtle'),
  h6: heading('h4', 'mt-3 mb-1 text-ui-sm text-foreground-subtlest'),
  ul: ({ children, node: _n, className: _c, ...props }) => <ul {...props} className="my-2 list-disc space-y-1 pl-5 marker:text-foreground-subtlest">{children}</ul>,
  ol: ({ children, node: _n, className: _c, ...props }) => <ol {...props} className="my-2 list-decimal space-y-1 pl-5 marker:text-foreground-subtlest">{children}</ol>,
  li: ({ children, node: _n, className, ...props }) => <li {...props} className={cn('pl-0.5 [&>p]:my-0', className)}>{children}</li>,
  hr: () => <hr className="my-4 border-border/60" />,
  blockquote: ({ children, node: _n, className: _c, ...props }) => <blockquote {...props} className="my-3 border-l-2 border-border pl-3 text-foreground-subtle">{children}</blockquote>,
  strong: ({ children }) => <strong className="font-semibold text-foreground">{children}</strong>,
  table: ({ children, node: _n, className: _c, ...props }) => (
    <div className="my-3 overflow-x-auto rounded-lg border border-border/60">
      <table {...props} className="w-full border-collapse text-ui-sm">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-surface">{children}</thead>,
  tr: ({ children }) => <tr className="border-b border-border/60 last:border-b-0">{children}</tr>,
  th: ({ children, node: _n, className: _c, ...props }) => <th {...props} className="px-3 py-1.5 text-left font-medium whitespace-nowrap text-foreground-subtle">{children}</th>,
  td: ({ children, node: _n, className: _c, ...props }) => <td {...props} className="px-3 py-1.5 align-top">{children}</td>,
  a: ({ href, children, node: _n, className: _c, ...props }) => {
    const file = parseFileHref(href) || relativeTarget(href);
    const content = <InsideLink.Provider value={true}>{children}</InsideLink.Provider>;
    if (file) return <FileLink file={file}>{content}</FileLink>;
    if (href && isSessionHash(href)) return <a {...props} href={href} className="text-icon-blue hover:underline">{content}</a>;
    if (href?.startsWith('#')) {
      return <a {...props} href={href} className="text-icon-blue hover:underline" onClick={e => { e.preventDefault(); scrollToHeading(e.currentTarget, href.slice(1)); }}>{content}</a>;
    }
    return <WebLink {...props} href={href}>{content}</WebLink>;
  },
  img: ({ src, alt }) => <MarkdownImage src={src} alt={alt} />,
  code: ({ children, className, node: _n, ...props }) => {
    if ('data-block' in props) {
      const language = languageOf(className);
      const code = textOf(children);
      return language === INSIGHT_LANG ? <Insight body={code} /> : <CodeBlock code={code} language={language} />;
    }
    return <code className="rounded-[5px] bg-markdown-inline-code px-1 py-px font-mono text-[0.88em] break-words">{children}</code>;
  },
};

// ---------- Entry ----------

function MarkdownBody({ text, streaming, className, dir }: { text: string; streaming: boolean; className?: string; dir?: string }) {
  const outer = useContext(Bases);
  // Relative paths resolve against the document's directory, the absolute directories the text names, then outer ones.
  const bases = useMemo(() => [...new Set([...(dir ? [dir] : []), ...absoluteDirs(text), ...outer])], [text, dir, outer]);
  const source = useMemo(() => normalizeClaudeMarkdown(text), [text]);
  return (
    <Bases.Provider value={bases}>
      <Streamdown
        mode={streaming ? 'streaming' : 'static'}
        parseIncompleteMarkdown={streaming}
        isAnimating={streaming}
        plugins={plugins}
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        urlTransform={urlTransform as never}
        components={components}
        controls={false}
        className={cn('cc-markdown space-y-3 text-ui-base leading-relaxed break-words text-foreground', className)}
      >
        {source}
      </Streamdown>
    </Bases.Provider>
  );
}

export const Markdown = memo(function Markdown({ text, streaming = false, className, dir }: {
  text: string; streaming?: boolean; className?: string;
  /** A document's directory (the file viewer): its relative links and images resolve there first. */
  dir?: string;
}) {
  return <MarkdownBody text={text} streaming={streaming} className={className} dir={dir} />;
});
