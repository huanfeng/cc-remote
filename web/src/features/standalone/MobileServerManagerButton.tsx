import { useLayoutEffect, useState, type ReactNode } from 'react';
import { Check, Server, Settings } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { HostGlyph } from '@/features/settings/parts';
import { currentHost, loadHosts, shownColor, shownIcon, shownName, switchHost } from '@/lib/hosts';
import { t } from '@/lib/i18n';
import { overlayHistory } from '@/lib/overlayHistory';
import { mobileBridge } from '@/platform/mobileBridge';
import { MOBILE_HOST } from '@/platform/runtime';

export function openMobileServerManager() {
  mobileBridge()?.openServerManager();
}

export function MobileServerManagerButton({ children, className }: { children?: ReactNode; className?: string }) {
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    if (open) return overlayHistory().add(() => setOpen(false), 100);
  }, [open]);
  if (!MOBILE_HOST) return null;
  const label = t('Switch server', '切换服务器');
  const { hosts, current, recent } = open ? loadHosts() : { hosts: [], current: '', recent: [] };
  const active = currentHost?.id || current;
  const byId = new Map(hosts.map(host => [host.id, host]));
  const ordered = [...new Set([active, ...(recent ?? []), ...byId.keys()])];
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size={children ? 'lg' : 'icon-lg'} className={className} aria-label={label} title={label}>
          {children ?? <Server className="size-4" />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent aria-label={label} side="bottom" sideOffset={4} className="w-64">
        {ordered.map(id => {
          const host = byId.get(id);
          if (!host) return null;
          return <DropdownMenuItem key={id} className="min-h-11" aria-current={id === active ? 'true' : undefined}
            onSelect={() => { if (id !== active) switchHost(id); }}>
            <HostGlyph icon={shownIcon(host) || 'logo'} color={shownColor(host)} className="size-7 rounded-md [&_svg]:size-4" />
            <span className="min-w-0 flex-1 truncate">{shownName(host)}</span>
            {id === active && <Check aria-hidden />}
          </DropdownMenuItem>;
        })}
        {hosts.length > 0 && <DropdownMenuSeparator />}
        <DropdownMenuItem className="min-h-11" onSelect={openMobileServerManager}>
          <Settings />{t('Manage servers', '服务器管理')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
