// The voice settings form: its draft, what counts as an edit, and what is sent.
import type { VoiceSettingsWrite, VoiceStatus, VoiceTier } from '@/backend/types';

export interface VoiceDraft { tier: VoiceTier; hotwords: string; idle: string; clean: boolean; live: boolean; baseUrl: string; model: string; apiKey: string }

export const voiceDraft = (s: VoiceStatus): VoiceDraft => ({ tier: s.tier, hotwords: s.hotwords, idle: String(s.idleMinutes), clean: s.clean, live: s.live, baseUrl: s.polish.baseUrl, model: s.polish.model, apiKey: '' });

/** Spaces around text fields are not an edit: the host trims them. */
export const voiceChanged = (draft: VoiceDraft, saved: VoiceDraft) =>
  (Object.keys(saved) as (keyof VoiceDraft)[]).some(k => String(draft[k]).trim() !== String(saved[k]).trim());

/** An empty key field keeps the saved key. */
export const voiceWrite = (d: VoiceDraft): VoiceSettingsWrite => ({
  tier: d.tier, hotwords: d.hotwords, idleMinutes: Number(d.idle), clean: d.clean, live: d.live,
  polish: { baseUrl: d.baseUrl.trim(), model: d.model.trim(), ...(d.apiKey.trim() ? { apiKey: d.apiKey.trim() } : {}) },
});

/** Removes the key only: the host replaces all settings, so the rest is sent as the host has it. */
export function voiceKeyRemoval(current: VoiceStatus): VoiceSettingsWrite {
  const write = voiceWrite(voiceDraft(current));
  return { ...write, polish: { ...write.polish, apiKey: '' } };
}
