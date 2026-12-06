import type { ReactNode } from 'react';
import { Server } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { t } from '@/lib/i18n';
import { mobileBridge } from '@/platform/mobileBridge';
import { MOBILE_HOST } from '@/platform/runtime';

export function openMobileServerManager() {
  mobileBridge()?.openServerManager();
}

export function MobileServerManagerButton({ children, className }: { children?: ReactNode; className?: string }) {
  if (!MOBILE_HOST) return null;
  const label = t('Manage servers', '服务器管理');
  return (
    <Button type="button" variant="ghost" size={children ? 'lg' : 'icon-lg'} className={className}
      aria-label={label} title={label} aria-haspopup="dialog" onClick={openMobileServerManager}>
      {children ?? <Server className="size-4" />}
    </Button>
  );
}
