// This device's own settings: appearance, input and terminals, notifications. All of it
// is stored in this browser only and applies at once.
import { useState, useSyncExternalStore } from 'react';
import { Check } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/components/lib/utils';
import { usePrefs, type ProjectShellShortcut, type ThemePref } from '@/lib/prefs';
import { useSystemDark } from '@/lib/theme';
import { hostLang, langOverride, setLang, t } from '@/lib/i18n';
import { notifySupported } from '@/domain/notify';
import { isTerminalPalette, terminalPalettes } from '@/domain/preferences';
import { GroupCard, Row } from '@/features/dialogs/SurfaceShell';
import { SimpleSelect } from '@/features/dialogs/common';
import { GroupTitle, SectionHeader } from './parts';
import { DESKTOP } from '@/platform/desktop';
import { projectShellShortcut, projectShellShortcutLabel } from '@/features/projectShell/projectShellKeys';
import { appPalettes, appPaletteLabels, appThemes, appThemeLabels, terminalPaletteLabels } from './appearanceOptions';

const LOCAL = () => t('Saved on this device only.', '只保存在此设备，不影响其他人。');

export function AppearanceSection({ mobile }: { mobile: boolean }) {
  const set = usePrefs(s => s.set);
  const theme = usePrefs(s => s.theme);
  const palette = usePrefs(s => s.palette);
  const terminalPalette = usePrefs(s => s.terminalPalette);
  const [language] = useState(langOverride());
  return (
    <div>
      {!mobile && <SectionHeader title={t('Appearance', '外观')} description={LOCAL()} />}
      <GroupCard>
        {mobile ? <Row inline label={t('Theme', '主题')} control={<SimpleSelect value={theme} ariaLabel={t('Theme', '主题')}
          options={appThemes.map(value => ({ value, label: appThemeLabels[value] }))}
          onChange={value => { const next = appThemes.find(option => option === value); if (next) set({ theme: next }); }} />} /> : <Row label={t('Theme', '主题')} stack>
          <div role="radiogroup" aria-label={t('Theme', '主题')} className="grid grid-cols-3 gap-2 sm:max-w-md">
            {appThemes.map(v => (
              <ThemeCard key={v} value={v} active={theme === v} onClick={() => set({ theme: v })} />
            ))}
          </div>
        </Row>}
        <Row inline={mobile}
          label={t('Colour palette', '配色')}
          control={<SimpleSelect value={palette} onChange={v => set({ palette: v === 'default' ? 'default' : 'graphite' })} ariaLabel={t('Colour palette', '配色')}
            options={appPalettes.map(value => ({ value, label: appPaletteLabels[value] }))} />}
        />
        <Row inline={mobile}
          label={t('Terminal colours', '终端配色')}
          description={t('Applies to project and session terminals.', '同时应用于项目终端和会话终端。')}
          control={<div className="flex items-center gap-2">
            <span aria-hidden className="hidden h-7 shrink-0 items-center gap-0.5 rounded border border-border bg-terminal-bg px-1.5 sm:flex">
              <span className="size-1.5 rounded-full bg-terminal-fg" />
              <span className="size-1.5 rounded-full bg-terminal-green" />
              <span className="size-1.5 rounded-full bg-terminal-blue" />
              <span className="size-1.5 rounded-full bg-terminal-red" />
            </span>
            <SimpleSelect className="max-sm:w-auto" value={terminalPalette} onChange={v => { if (isTerminalPalette(v)) set({ terminalPalette: v }); }}
              ariaLabel={t('Terminal colours', '终端配色')}
              options={terminalPalettes.map(value => ({ value, label: terminalPaletteLabels[value] }))} />
          </div>}
        />
        <Row inline={mobile}
          label={t('Language', '语言')}
          description={t('Changing it reloads the page.', '切换后会重新加载页面。')}
          control={<SimpleSelect value={language} onChange={v => setLang(v === 'zh' || v === 'en' ? v : '')} ariaLabel={t('Language', '语言')}
            options={[
              { value: '', label: t(`Follow host (${hostLang === 'zh' ? '中文' : 'English'})`, `跟随宿主（${hostLang === 'zh' ? '中文' : 'English'}）`) },
              { value: 'zh', label: '中文' },
              { value: 'en', label: 'English' },
            ]} />}
        />
      </GroupCard>
    </div>
  );
}

export function InputSection({ mobile }: { mobile: boolean }) {
  const set = usePrefs(s => s.set);
  const sendKey = usePrefs(s => s.sendKey);
  const shellShortcut = usePrefs(s => s.projectShellShortcut);
  const copyOnSelect = usePrefs(s => s.terminalCopyOnSelect);
  const clipboardWrite = usePrefs(s => s.terminalClipboardWrite);
  return (
    <div>
      {!mobile && <SectionHeader title={t('Input & terminal', '输入与终端')} description={LOCAL()} />}
      <GroupTitle>{t('Input', '输入')}</GroupTitle>
      <GroupCard>
        <Row inline={mobile}
          label={t('Send with', '发送键')}
          description={sendKey === 'enter' ? t('Shift+Enter starts a new line.', 'Shift+Enter 换行。') : t('Enter starts a new line.', 'Enter 换行。')}
          control={<SimpleSelect value={sendKey} onChange={v => set({ sendKey: v === 'mod-enter' ? 'mod-enter' : 'enter' })} ariaLabel={t('Send with', '发送键')}
            options={[{ value: 'enter', label: 'Enter' }, { value: 'mod-enter', label: 'Ctrl / ⌘ + Enter' }]} />}
        />
      </GroupCard>

      <GroupTitle>{t('Terminal', '终端')}</GroupTitle>
      <GroupCard>
        <Row inline={mobile}
          label={t('Project terminal shortcut', '项目终端快捷键')}
          description={DESKTOP ? undefined : t('Alt+F is reserved by some browsers. Use Ctrl+` or choose another shortcut.', '部分浏览器会保留 Alt+F。请使用 Ctrl+` 或选择其他快捷键。')}
          control={<SimpleSelect value={shellShortcut === 'alt-f' ? projectShellShortcut(shellShortcut, DESKTOP) : shellShortcut} onChange={v => set({ projectShellShortcut: v as ProjectShellShortcut })}
            ariaLabel={t('Project terminal shortcut', '项目终端快捷键')}
            options={([
              { value: 'default', label: `${t('Default', '默认')} (${projectShellShortcutLabel('default', DESKTOP)})` },
              { value: 'ctrl-backquote', label: 'Ctrl+`' },
              ...(DESKTOP ? [{ value: 'alt-f', label: 'Alt+F' } as const] : []),
              { value: 'ctrl-shift-f12', label: 'Ctrl+Shift+F12' },
              { value: 'disabled', label: t('Disabled', '禁用') },
            ] satisfies { value: ProjectShellShortcut; label: string }[])} />}
        />
        <Row inline={mobile}
          label={t('Copy terminal selection automatically', '终端选中后自动复制')}
          description={t('Copies selected text when you release the mouse in a project or session terminal.', '在项目终端或会话终端用鼠标选中文字后，松开即复制。')}
          control={<Switch checked={copyOnSelect} onCheckedChange={value => set({ terminalCopyOnSelect: value })} aria-label={t('Copy terminal selection automatically', '终端选中后自动复制')} />}
        />
        <Row inline={mobile}
          label={t('Let terminal programs copy to the clipboard', '允许终端内的程序写入剪贴板')}
          description={t('Programs that handle the mouse themselves (OSC 52) can put the text they copy on this device\'s clipboard. Turn off if you do not trust what the terminal shows.', '自行处理鼠标的程序（OSC 52）复制的文字会同步到本机剪贴板。如果不信任终端里显示的内容，请关闭。')}
          control={<Switch checked={clipboardWrite} onCheckedChange={value => set({ terminalClipboardWrite: value })} aria-label={t('Let terminal programs copy to the clipboard', '允许终端内的程序写入剪贴板')} />}
        />
      </GroupCard>
    </div>
  );
}

export function NotificationsSection({ mobile }: { mobile: boolean }) {
  return (
    <div>
      {!mobile && <SectionHeader title={t('Notifications', '通知')} description={LOCAL()} />}
      <Notifications mobile={mobile} />
    </div>
  );
}

function subscribePermission(cb: () => void) {
  // Permission changes have no event in every browser; re-check on focus.
  window.addEventListener('focus', cb);
  return () => window.removeEventListener('focus', cb);
}
const permissionNow = () => (typeof Notification === 'undefined' ? 'denied' : Notification.permission);

function Notifications({ mobile }: { mobile: boolean }) {
  const set = usePrefs(s => s.set);
  const n = usePrefs(s => s.notify);
  const supported = notifySupported();
  const permission = useSyncExternalStore(subscribePermission, permissionNow, () => 'default' as NotificationPermission);
  const [asked, setAsked] = useState<NotificationPermission>();
  const effective = asked ?? permission;
  const blocked = supported && effective === 'denied';

  const toggle = async (on: boolean) => {
    if (!on) { set({ notify: { ...n, on: false } }); return; }
    let p = permissionNow();
    if (p === 'default') { p = await Notification.requestPermission(); setAsked(p); }
    set({ notify: { ...n, on: p === 'granted' } });
  };

  const items: { key: 'waiting' | 'done' | 'failed'; label: string }[] = [
    { key: 'waiting', label: t('Needs my answer: a permission, a question or a plan', '需要我操作：权限审批、提问、计划确认') },
    { key: 'done', label: t('A turn finished', '一轮执行完成') },
    { key: 'failed', label: t('A turn failed or Claude Code exited', '执行失败或 Claude Code 退出') },
  ];

  return (
    <GroupCard>
      <Row inline={mobile}
        label={t('System notifications', '系统通知')}
        description={!supported
          ? t('This page cannot show notifications: browsers allow them only over HTTPS (or on localhost).', '此页面无法发送通知：浏览器只允许 HTTPS（或 localhost）页面发通知。')
          : blocked
            ? <span className="text-warning">{t('The browser blocks notifications for this site; allow them in the site settings, then reload.', '浏览器已禁止此网站的通知；请在网站设置里允许通知，然后刷新页面。')}</span>
            : t('While this page is open, never for the session you are looking at.', '页面打开期间提醒，正在查看的会话不提醒。')}
        control={<Switch checked={n.on && supported && !blocked} disabled={!supported || blocked} onCheckedChange={v => void toggle(v)} aria-label={t('System notifications', '系统通知')} />}
      />
      {items.map(item => (
        <Row inline={mobile}
          key={item.key}
          label={<span className={cn('font-normal', !n.on && 'text-foreground-subtle')}>{item.label}</span>}
          control={<Switch size="sm" checked={n[item.key]} disabled={!n.on} onCheckedChange={v => set({ notify: { ...n, [item.key]: v } })} aria-label={item.label} />}
          className="py-2.5 pl-8"
        />
      ))}
    </GroupCard>
  );
}

/**
 * A miniature of the app in light or dark. A preview has to show the other
 * mode regardless of the current one, so it is drawn in fixed neutral greys
 * rather than the (current-mode) theme tokens.
 */
function ThemeCard({ value, active, onClick }: { value: ThemePref; active: boolean; onClick: () => void }) {
  const systemDark = useSystemDark();
  const label = appThemeLabels[value];
  return (
    <button type="button" role="radio" aria-checked={active} onClick={onClick} className="group flex flex-col gap-1.5 text-left">
      <span className={cn('relative block aspect-[16/10] overflow-hidden rounded-lg border transition-shadow', active ? 'border-transparent ring-2 ring-foreground/70' : 'border-border group-hover:border-border-hover')}>
        {value === 'system' ? (
          <span className="absolute inset-0 flex">
            <span className="relative w-1/2 overflow-hidden"><Mini dark={false} /></span>
            <span className="relative w-1/2 overflow-hidden"><span className="absolute inset-y-0 right-0 w-[200%]"><Mini dark /></span></span>
          </span>
        ) : <Mini dark={value === 'dark'} />}
        {active && <span className="absolute right-1 top-1 flex size-4 items-center justify-center rounded-full bg-foreground text-background"><Check className="size-2.5" /></span>}
      </span>
      <span className="flex items-center gap-1 text-ui-sm text-foreground">
        {label}
        {value === 'system' && <span className="text-ui-xs text-foreground-subtlest">· {systemDark ? t('dark now', '当前深色') : t('light now', '当前浅色')}</span>}
      </span>
    </button>
  );
}

function Mini({ dark }: { dark: boolean }) {
  return (
    <span className={cn('absolute inset-0 flex', dark ? 'bg-neutral-900' : 'bg-white')}>
      <span className={cn('flex w-[32%] flex-col gap-1 p-1.5', dark ? 'bg-neutral-800' : 'bg-neutral-100')}>
        <span className={cn('h-1 w-3/4 rounded-full', dark ? 'bg-neutral-600' : 'bg-neutral-300')} />
        <span className={cn('h-1 w-1/2 rounded-full', dark ? 'bg-neutral-700' : 'bg-neutral-200')} />
        <span className={cn('h-1 w-2/3 rounded-full', dark ? 'bg-neutral-700' : 'bg-neutral-200')} />
      </span>
      <span className="flex flex-1 flex-col gap-1 p-1.5">
        <span className={cn('h-1 w-1/2 rounded-full', dark ? 'bg-neutral-600' : 'bg-neutral-300')} />
        <span className={cn('h-1 w-5/6 rounded-full', dark ? 'bg-neutral-700' : 'bg-neutral-200')} />
        <span className={cn('ml-auto mt-auto h-2.5 w-1/2 rounded', dark ? 'bg-neutral-700' : 'bg-neutral-200')} />
      </span>
    </span>
  );
}
