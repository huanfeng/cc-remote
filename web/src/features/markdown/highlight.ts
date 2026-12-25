// Syntax highlighting with shiki, loaded on first use and shared by every code
// block. We highlight code ourselves instead of using streamdown's code plugin:
// ZCode traced React #185 (update loop) to it for restored messages.
// Output carries both themes as CSS variables (--shiki-light / --shiki-dark);
// markdown.css picks one by the page theme.
import { useEffect, useState } from 'react';
import type { DecorationItem, HighlighterGeneric } from 'shiki';
import { splitCodePaths } from '@/domain/filePaths';

type Highlighter = HighlighterGeneric<string, string>;

let highlighter: Promise<Highlighter> | undefined;
const loaded = new Set<string>();
const cache = new Map<string, string>();
const CACHE_MAX = 200;
/** Larger code is shown plain: highlighting it would hold up the page. */
export const HIGHLIGHT_MAX = 100_000;

const ALIASES: Record<string, string> = { sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash', ps1: 'powershell', yml: 'yaml', golang: 'go', 'c++': 'cpp', py: 'python', ts: 'typescript', js: 'javascript', md: 'markdown', rs: 'rust' };

function getHighlighter(): Promise<Highlighter> {
  // The JavaScript regex engine, not the default Oniguruma WASM one: the host's
  // CSP has no 'wasm-unsafe-eval', so WASM would fail to compile in production.
  highlighter ??= Promise.all([import('shiki'), import('shiki/engine/javascript')]).then(([m, js]) =>
    m.createHighlighter({ themes: ['github-light', 'github-dark'], langs: [], engine: js.createJavaScriptRegexEngine() }) as Promise<Highlighter>);
  return highlighter;
}

export const FILE_LINK_CLASS = 'cursor-pointer text-icon-blue underline decoration-icon-blue/30 underline-offset-2 hover:decoration-icon-blue';

/** The file paths in code as links; the box that shows the HTML opens them (the HTML is cached, so it holds nothing of the message). */
function pathLinks(code: string, language: string): DecorationItem[] {
  const out: DecorationItem[] = [];
  let start = 0;
  for (const part of splitCodePaths(code, language)) {
    const end = start + (typeof part === 'string' ? part : part.text).length;
    if (typeof part !== 'string') {
      out.push({ start, end, tagName: 'a', alwaysWrap: true, properties: {
        href: '#', class: FILE_LINK_CLASS, 'data-cc-file-path': part.path, ...(part.line ? { 'data-cc-file-line': String(part.line) } : {}),
      } });
    }
    start = end;
  }
  return out;
}

/** Highlights code to HTML, or resolves undefined for unknown languages. */
export async function highlight(code: string, language: string, links = false): Promise<string | undefined> {
  const lang = ALIASES[language.toLowerCase()] || language.toLowerCase();
  if (!lang || lang === 'text' || lang === 'plaintext' || code.length > HIGHLIGHT_MAX) return undefined;
  const key = `${lang}\0${links}\0${code}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const shiki = await import('shiki');
  if (!(lang in shiki.bundledLanguages)) return undefined;
  const h = await getHighlighter();
  if (!loaded.has(lang)) { await h.loadLanguage(lang as never); loaded.add(lang); }
  const html = h.codeToHtml(code, { lang, themes: { light: 'github-light', dark: 'github-dark' }, defaultColor: false, decorations: links ? pathLinks(code, language) : [] });
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(key, html);
  return html;
}

/** The highlighted HTML of code once ready; undefined meanwhile (render plain text). */
export function useHighlight(code: string, language: string, links = false): string | undefined {
  const [state, setState] = useState<{ key: string; html?: string }>({ key: '' });
  const key = `${language}\0${links}\0${code}`;
  useEffect(() => {
    let live = true;
    highlight(code, language, links).then(html => { if (live) setState({ key, html }); }, () => { if (live) setState({ key }); });
    return () => { live = false; };
  }, [code, language, links, key]);
  return state.key === key ? state.html : undefined;
}
