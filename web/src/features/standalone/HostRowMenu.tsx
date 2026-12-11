// The "more" menu of a saved host in a list: move it up or down, or remove it. Removing only
// asks for confirmation (the caller opens its dialog); nothing is deleted from here.
import { ArrowDown, ArrowUp, MoreHorizontal, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { cn } from '@/components/lib/utils';
import { t } from '@/lib/i18n';

export function HostRowMenu({ name, first, last, onMove, onRemove, className, size = 'icon-sm' }: {
  name: string;
  first: boolean;
  last: boolean;
  onMove(delta: -1 | 1): void;
  onRemove(): void;
  className?: string;
  size?: 'icon-sm' | 'icon-lg';
}) {
  const label = t(`More actions for ${name}`, `${name} 的更多操作`);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size={size} className={cn('shrink-0', className)} aria-label={label} title={label}>
          <MoreHorizontal className={size === 'icon-lg' ? 'size-4' : 'size-3.5'} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-40">
        <DropdownMenuItem className="max-md:min-h-11" disabled={first} onSelect={() => onMove(-1)}><ArrowUp />{t('Move up', '上移')}</DropdownMenuItem>
        <DropdownMenuItem className="max-md:min-h-11" disabled={last} onSelect={() => onMove(1)}><ArrowDown />{t('Move down', '下移')}</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem className="max-md:min-h-11" variant="destructive" onSelect={onRemove}><Trash2 />{t('Remove…', '移除…')}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
