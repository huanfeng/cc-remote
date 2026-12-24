// Shared settings building blocks: the dirty-state context the page uses for
// its unsaved-change guard, section headers and the host glyphs.
import { createContext, useContext, useEffect, useState, type ComponentType, type ReactNode } from 'react';
import {
  ChevronRight, Cloud, Code2, Database, FlaskConical, Gamepad2, Globe, Home, Laptop, Monitor, Package, Rocket, Server, Shield, Star, SquareTerminal, Zap,
} from 'lucide-react';
import { cn } from '@/components/lib/utils';
import { t } from '@/lib/i18n';
import { iconURL } from '@/lib/hostIcon';

/**
 * Sections report unsaved edits here; leaving the section or the page asks
 * first. guard(run) runs run at once, or after the user agrees to discard.
 */
export const DirtyContext = createContext<{ report: (key: string, dirty: boolean) => void; guard: (run: () => void) => void }>({
  report: () => {},
  guard: run => run(),
});

export function useReportDirty(key: string, dirty: boolean) {
  const { report } = useContext(DirtyContext);
  useEffect(() => { report(key, dirty); }, [report, key, dirty]);
  useEffect(() => () => report(key, false), [report, key]);
}

export const useGuard = () => useContext(DirtyContext).guard;

export function SectionHeader({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-4 flex items-start gap-3">
      <div className="min-w-0 flex-1">
        <h2 className="text-ui-xl font-semibold tracking-tight">{title}</h2>
        {description && <p className="mt-1 text-ui-sm leading-5 text-foreground-subtle">{description}</p>}
      </div>
      {actions}
    </div>
  );
}

/** Shown where a host's start settings cannot be changed. */
export function HostReadOnly({ className }: { className?: string }) {
  return <p className={cn('rounded-lg bg-surface px-3 py-2 text-ui-sm text-foreground-subtle', className)}>{t('Read-only: this host was started from a command line, not by the background service. Change its flags or environment instead.', '只读：此宿主由命令行启动，不是后台服务。请修改启动它的参数或环境变量。')}</p>;
}

export function GroupTitle({ children }: { children: ReactNode }) {
  return <h3 className="mb-2 mt-6 px-1 text-ui-sm font-medium text-foreground-subtle first:mt-0">{children}</h3>;
}

/** A row that opens something: the whole row is the button. */
export function LinkRow({ label, description, onClick }: { label: string; description?: ReactNode; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="flex w-full items-center gap-3 border-t border-border/60 px-4 py-3 text-left first:border-t-0 hover:bg-surface-hover">
      <span className="min-w-0 flex-1">
        <span className="block text-ui-base font-medium text-foreground">{label}</span>
        {description && <span className="mt-0.5 block text-ui-sm leading-5 text-foreground-subtle">{description}</span>}
      </span>
      <ChevronRight className="size-4 shrink-0 text-foreground-subtlest" />
    </button>
  );
}

/** Optional fields kept folded behind a line saying what they hold; force keeps them in view. */
export function FoldRow({ label, summary, force, children }: { label: string; summary: string; force?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const shown = open || !!force;
  return (
    <div className="border-t border-border/60 first:border-t-0">
      <button type="button" aria-expanded={shown} onClick={() => setOpen(!shown)} className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-surface-hover">
        <span className="min-w-0 flex-1 text-ui-base font-medium text-foreground">{label}</span>
        <span className="min-w-0 max-w-[60%] truncate text-ui-sm text-foreground-subtle">{summary}</span>
        <ChevronRight className={cn('size-4 shrink-0 text-foreground-subtlest transition-transform', shown && 'rotate-90')} />
      </button>
      {shown && <div className="px-4 pb-3">{children}</div>}
    </div>
  );
}

function LogoGlyph({ className }: { className?: string }) {
  return <img src={`${import.meta.env.BASE_URL}icon.svg`} alt="" className={className} />;
}

export const HOST_ICONS: Record<string, { icon: ComponentType<{ className?: string }>; label: () => string }> = {
  logo: { icon: LogoGlyph, label: () => 'CC Remote' },
  laptop: { icon: Laptop, label: () => t('Laptop', '笔记本') },
  desktop: { icon: Monitor, label: () => t('Desktop', '台式机') },
  server: { icon: Server, label: () => t('Server', '服务器') },
  cloud: { icon: Cloud, label: () => t('Cloud', '云') },
  home: { icon: Home, label: () => t('Home', '家') },
  terminal: { icon: SquareTerminal, label: () => t('Terminal', '终端') },
  code: { icon: Code2, label: () => t('Code', '代码') },
  database: { icon: Database, label: () => t('Database', '数据库') },
  flask: { icon: FlaskConical, label: () => t('Lab', '实验') },
  globe: { icon: Globe, label: () => t('Globe', '网络') },
  package: { icon: Package, label: () => t('Package', '包') },
  shield: { icon: Shield, label: () => t('Shield', '盾牌') },
  bolt: { icon: Zap, label: () => t('Bolt', '闪电') },
  star: { icon: Star, label: () => t('Star', '星') },
  rocket: { icon: Rocket, label: () => t('Rocket', '火箭') },
  game: { icon: Gamepad2, label: () => t('Game', '游戏') },
};

/** The host's glyph on its colour: a preset icon, or a few characters / an emoji. */
export function HostGlyph({ icon, color, className }: { icon: string; color: string; className?: string }) {
  if (!icon || icon === 'logo') {
    return <img src={iconURL(color, 'logo')} alt="" className={cn('size-8 shrink-0 rounded-lg', className)} />;
  }
  const preset = HOST_ICONS[icon];
  // The host colour is user data, not a theme colour.
  return (
    <span className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg text-white', className)} style={{ background: color }}>
      {preset ? <preset.icon className="size-4" /> : <span className="text-ui-sm font-semibold leading-none">{icon}</span>}
    </span>
  );
}
