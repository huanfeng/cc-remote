import type { Backend } from '@/backend/backend';
import { toast } from '@/components/ui/toast';
import { t } from '@/lib/i18n';

/** Both modes share one native transcript, so the switch keeps the conversation. */
export async function switchSessionMode(backend: Pick<Backend, 'switchMode'>, id: string, mode: 'managed' | 'terminal') {
  try {
    await backend.switchMode(id, mode);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    toast(t(`Could not switch mode: ${reason}`, `切换模式失败：${reason}`), { variant: 'warning', position: 'bottom-center' });
  }
}
