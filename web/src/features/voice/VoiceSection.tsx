// Settings → Voice input: this device's switch and shortcuts, then the host's models and options.
import { SectionHeader } from '@/features/settings/parts';
import { t } from '@/lib/i18n';
import { MOBILE } from '@/platform/runtime';
import { VoiceDeviceSettings } from './VoiceDeviceSettings';
import { VoiceSettings } from './VoiceSettings';

export function VoiceSection({ mobile }: { mobile: boolean }) {
  return (
    <div>
      {!mobile && <SectionHeader title={t('Voice input', '语音输入')} description={t('Speech is recognized on this host with a local model; the recording never leaves your own machines.', '由宿主上的本地模型识别，录音不会离开你自己的设备。')} />}
      <VoiceDeviceSettings mobile={mobile} keyboard={!mobile && !MOBILE} />
      <VoiceSettings />
    </div>
  );
}
