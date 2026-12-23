// Page-wide voice input pieces, mounted once: the model prompt, Esc to cancel,
// and (with a keyboard) the shortcuts that record while the window has focus.
import { useEffect, useRef } from 'react';
import { useBackend } from '@/backend/backend';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import { TAP_MS, matchVoiceShortcut, type VoiceShortcut } from '@/domain/voiceShortcut';
import { hasFeature, useApp } from '@/store/app';
import { usePrefs } from '@/lib/prefs';
import { t } from '@/lib/i18n';
import { MOBILE } from '@/platform/runtime';
import { VoiceModels, useVoiceStatus } from './VoiceModels';
import { activeVoiceTarget, cancelVoice, closeVoiceSetup, startVoice, stopVoice, useVoiceSession } from './voiceSession';

/** The host offers voice input and this device has not turned it off. */
export function useVoiceEnabled() {
  const info = useApp(s => s.info);
  const on = usePrefs(s => s.voiceInput);
  return on && hasFeature(info, 'voice-input');
}

export function VoiceRoot({ mobile }: { mobile: boolean }) {
  const enabled = useVoiceEnabled();
  const setup = useVoiceSession(s => s.setup);
  const phase = useVoiceSession(s => s.phase);

  useEffect(() => {
    if (phase !== 'recording' && phase !== 'starting') return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelVoice(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [phase]);

  // Turned off (here or on the host) mid-recording: drop it.
  useEffect(() => { if (!enabled) cancelVoice(); }, [enabled]);

  return <>
    {enabled && !mobile && !MOBILE && <VoiceShortcuts />}
    {setup && <VoiceSetupDialog onClose={closeVoiceSetup} />}
  </>;
}

/** Key handling: auto = hold to talk or tap to toggle; hold = only while held. */
function VoiceShortcuts() {
  const backend = useBackend();
  const shortcuts = usePrefs(s => s.voiceShortcuts);
  const held = useRef<{ shortcut: VoiceShortcut; at: number; stop: boolean } | undefined>(undefined);

  useEffect(() => {
    const release = () => {
      const h = held.current;
      held.current = undefined;
      if (h?.stop && (h.shortcut.mode === 'hold' || Date.now() - h.at >= TAP_MS)) void stopVoice(backend);
    };
    const onDown = (e: KeyboardEvent) => {
      if (useVoiceSession.getState().capturing || e.isComposing) return;
      const shortcut = matchVoiceShortcut(shortcuts, e);
      if (!shortcut) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat || held.current) return;
      const { phase } = useVoiceSession.getState();
      if (phase === 'transcribing') return;
      if (phase !== 'idle') {
        // A tap left it recording: this press ends it.
        held.current = { shortcut, at: Date.now(), stop: false };
        void stopVoice(backend);
        return;
      }
      const target = activeVoiceTarget();
      if (!target) {
        toast(t('Open a session to use voice input.', '打开一个会话后再使用语音输入。'));
        return;
      }
      held.current = { shortcut, at: Date.now(), stop: true };
      void startVoice(backend, target);
    };
    const onUp = (e: KeyboardEvent) => {
      if (held.current?.shortcut.code !== e.code) return;
      // Also keeps a lone Alt from opening the window menu.
      e.preventDefault();
      e.stopPropagation();
      release();
    };
    window.addEventListener('keydown', onDown, true);
    window.addEventListener('keyup', onUp, true);
    window.addEventListener('blur', release); // the key-up goes to another window
    return () => {
      window.removeEventListener('keydown', onDown, true);
      window.removeEventListener('keyup', onUp, true);
      window.removeEventListener('blur', release);
      held.current = undefined;
    };
  }, [backend, shortcuts]);
  return null;
}

/** Shown when voice input is used before the host has the model. */
function VoiceSetupDialog({ onClose }: { onClose(): void }) {
  const { status, setStatus, refresh, error } = useVoiceStatus();
  const ready = status?.tiers.find(x => x.tier === status.tier)?.installed && !status.install?.active;
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-w-lg gap-0 p-0">
        <div className="px-5 pb-2 pt-5">
          <DialogTitle>{t('Download the speech model', '下载语音模型')}</DialogTitle>
          <DialogDescription className="mt-1.5">
            {ready
              ? t('The model is ready. Start voice input again to speak.', '模型已就绪，再次开始语音输入即可说话。')
              : t('Voice input recognizes speech on this host with a local model, which is downloaded once. Other models can be chosen in Settings → Server.', '语音输入由这台主机上的本地模型识别，需要先下载一次模型。在「设置 → 服务器」里可以换用其他模型。')}
          </DialogDescription>
        </div>
        {status ? <VoiceModels status={status} only={status.tier} onChange={next => { if (next) setStatus(next); else void refresh(); }} />
          : error ? <p className="px-5 pb-5 text-ui-sm text-destructive">{error}</p>
            : <div className="flex justify-center p-6"><Spinner /></div>}
      </DialogContent>
    </Dialog>
  );
}
