import type { Backend } from '@/backend/backend';
import { toast } from '@/components/ui/toast';
import { t } from '@/lib/i18n';
import { closeSessionPage } from './closeSessionPage';

export async function exitSession(backend: Pick<Backend, 'exit'>, id: string) {
  try {
    await backend.exit(id);
    closeSessionPage(id, { returnToPrevious: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    toast(t(`Could not exit session: ${reason}`, `退出会话失败：${reason}`), { variant: 'warning', position: 'bottom-center' });
  }
}
