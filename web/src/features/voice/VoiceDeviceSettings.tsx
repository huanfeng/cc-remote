// This device's voice input settings: whether the mic shows at all, and the
// keyboard shortcuts that record (any number, each with its own trigger).
import { useEffect, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { cn } from '@/components/lib/utils';
import { DEFAULT_VOICE_SHORTCUTS, isModifierCode, sameKeys, typesText, voiceShortcutLabel, type VoiceShortcut, type VoiceShortcutMode } from '@/domain/voiceShortcut';
import { GroupCard, Row } from '@/features/dialogs/SurfaceShell';
import { SimpleSelect } from '@/features/dialogs/common';
import { GroupTitle } from '@/features/settings/parts';
import { hasFeature, useApp } from '@/store/app';
import { usePrefs } from '@/lib/prefs';
import { lang, t } from '@/lib/i18n';
import { useVoiceSession } from './voiceSession';

export function VoiceDeviceSettings({ mobile, keyboard }: { mobile: boolean; keyboard: boolean }) {
  const info = useApp(s => s.info);
  const set = usePrefs(s => s.set);
  const on = usePrefs(s => s.voiceEnabled);
  if (!hasFeature(info, 'voice-input')) return null;
  return <>
    <GroupTitle>{t('Voice input', '语音输入')}</GroupTitle>
    <GroupCard>
      <Row inline={mobile}
        label={t('Use voice input on this device', '在此设备上使用语音输入')}
        description={t('Off by default. Turning it on shows the microphone button and enables the shortcuts. The speech model is managed in Settings → Server.', '默认关闭。开启后显示麦克风按钮，快捷键生效。语音模型在「服务器」设置中管理。')}
        control={<Switch checked={on} onCheckedChange={value => set({ voiceEnabled: value })} aria-label={t('Use voice input on this device', '在此设备上使用语音输入')} />}
      />
      {on && keyboard && <VoiceShortcutList />}
    </GroupCard>
  </>;
}

const modeOptions = () => [
  { value: 'auto', label: t('Hold to talk, tap to toggle', '按住说话，轻按切换') },
  { value: 'hold', label: t('Only while held', '只在按住时录音') },
] satisfies { value: VoiceShortcutMode; label: string }[];

function VoiceShortcutList() {
  const set = usePrefs(s => s.set);
  const shortcuts = usePrefs(s => s.voiceShortcuts);
  /** The row whose key is being recorded, or 'new' for an added one. */
  const [capture, setCapture] = useState<number | 'new'>();
  const zh = lang === 'zh';
  const isDefault = shortcuts.length === DEFAULT_VOICE_SHORTCUTS.length
    && shortcuts.every((s, i) => sameKeys(s, DEFAULT_VOICE_SHORTCUTS[i]) && s.mode === DEFAULT_VOICE_SHORTCUTS[i].mode);

  useEffect(() => {
    if (capture === undefined) return;
    useVoiceSession.setState({ capturing: true });
    let modifier: string | undefined;
    const finish = (keys: Omit<VoiceShortcut, 'mode'>) => {
      const list = usePrefs.getState().voiceShortcuts;
      const next: VoiceShortcut = { ...keys, mode: capture === 'new' ? 'auto' : list[capture].mode };
      if (typesText(next)) {
        toast(t('A key that types needs Ctrl, Alt or Win/⌘ with it. Keys usable alone: Ctrl, Alt, Shift, Win, F1–F24, Menu, Insert, Pause.', '会输入文字的键需要配合 Ctrl、Alt 或 Win/⌘。可单独使用的键：Ctrl、Alt、Shift、Win、F1–F24、菜单键、Insert、Pause。'), { variant: 'warning' });
        return;
      }
      if (list.some((s, i) => i !== capture && sameKeys(s, next))) {
        toast(t('This shortcut is already in the list.', '列表中已有这个快捷键。'), { variant: 'warning' });
        setCapture(undefined);
        return;
      }
      set({ voiceShortcuts: capture === 'new' ? [...list, next] : list.map((s, i) => i === capture ? next : s) });
      setCapture(undefined);
    };
    const onDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      if (e.code === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) { setCapture(undefined); return; }
      if (isModifierCode(e.code)) { modifier = e.code; return; } // alone, it counts on release
      modifier = undefined;
      finish({ code: e.code, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey });
    };
    const onUp = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (modifier && e.code === modifier) finish({ code: modifier, ctrl: false, alt: false, shift: false, meta: false });
      modifier = undefined;
    };
    const onBlur = () => setCapture(undefined);
    window.addEventListener('keydown', onDown, true);
    window.addEventListener('keyup', onUp, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onDown, true);
      window.removeEventListener('keyup', onUp, true);
      window.removeEventListener('blur', onBlur);
      useVoiceSession.setState({ capturing: false });
    };
  }, [capture, set]);

  const keyButton = (index: number | 'new', label: string) => (
    <button type="button" onClick={() => setCapture(capture === index ? undefined : index)}
      aria-label={capture === index ? t('Press the new shortcut (Esc cancels)', '请按下新的快捷键（Esc 取消）') : t(`Shortcut ${label}, click to change`, `快捷键 ${label}，点击修改`)}
      className={cn('h-8 min-w-32 rounded-lg border px-3 text-left font-mono text-ui-sm transition-colors',
        capture === index ? 'border-brand bg-surface text-foreground ring-1 ring-brand/30' : 'border-border bg-input text-foreground hover:border-border-hover')}>
      {capture === index ? t('Press a key…', '请按键…') : label}
    </button>
  );

  return (
    <Row stack
      label={t('Shortcuts', '快捷键')}
      description={t('Work while this window is in front; the text goes to the composer or terminal you last used, without sending. Hold to talk and release to recognize; a quick tap starts a recording that the next press ends. Esc cancels.', '本窗口在前台时生效，文字插入最近使用的输入框或终端，不会发送。按住说话、松开识别；轻按一下开始录音，再按一下结束。Esc 取消。')}
    >
      <div className="flex flex-col gap-2">
        {shortcuts.map((s, i) => (
          <div key={`${s.code}-${i}`} className="flex flex-wrap items-center gap-2">
            {keyButton(i, voiceShortcutLabel(s, zh))}
            <SimpleSelect className="w-48" value={s.mode} ariaLabel={t('Trigger', '触发方式')} options={modeOptions()}
              onChange={v => set({ voiceShortcuts: shortcuts.map((x, j) => j === i ? { ...x, mode: v === 'hold' ? 'hold' : 'auto' } : x) })} />
            <Button type="button" variant="ghost" size="icon-md" aria-label={t('Remove shortcut', '删除快捷键')}
              onClick={() => { setCapture(undefined); set({ voiceShortcuts: shortcuts.filter((_, j) => j !== i) }); }}>
              <Trash2 />
            </Button>
          </div>
        ))}
        {capture === 'new' && <div>{keyButton('new', '')}</div>}
        <div className="flex flex-wrap items-center gap-2">
          {capture !== 'new' && shortcuts.length < 8 && (
            <Button type="button" variant="outline" size="lg" onClick={() => setCapture('new')}><Plus />{t('Add shortcut', '添加快捷键')}</Button>
          )}
          {!isDefault && (
            <Button type="button" variant="ghost" size="lg" onClick={() => { setCapture(undefined); set({ voiceShortcuts: DEFAULT_VOICE_SHORTCUTS }); }}>
              {t(`Restore default (${voiceShortcutLabel(DEFAULT_VOICE_SHORTCUTS[0], zh)})`, `恢复默认（${voiceShortcutLabel(DEFAULT_VOICE_SHORTCUTS[0], zh)}）`)}
            </Button>
          )}
          {!shortcuts.length && <span className="text-ui-sm text-foreground-subtle">{t('No shortcuts: only the microphone button.', '没有快捷键，只能点麦克风按钮。')}</span>}
        </div>
      </div>
    </Row>
  );
}
