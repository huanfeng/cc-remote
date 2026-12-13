// The addresses of a host in the order to prefer them (home network, VPN, tunnel ...). The main one is the
// address typed above: it takes part in the order but is edited there. A row has a name of the user's own
// (so "home" and "VPN" can be told apart) and an address.
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/components/lib/utils';
import { MAX_ADDRS, MAX_LABEL } from '@/domain/hostConnectionConfig';
import type { HostAddr } from '@/domain/hostRoute';
import { t } from '@/lib/i18n';

export const newAddrId = () => Math.random().toString(36).slice(2, 8);

export function HostAddressEditor({ rows, onChange, mainUrl, mobile }: {
  rows: HostAddr[]; onChange(rows: HostAddr[]): void; mainUrl: string; mobile: boolean;
}) {
  const input = cn(mobile && 'h-10 text-mobile-input-safe');
  const set = (index: number, patch: Partial<HostAddr>) => onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  const move = (index: number, delta: -1 | 1) => {
    const next = [...rows];
    [next[index], next[index + delta]] = [next[index + delta], next[index]];
    onChange(next);
  };
  const icon = cn('shrink-0', mobile && 'size-10');
  return (
    <div className="flex flex-col gap-2">
      {rows.map((row, index) => (
        <div key={row.id} className="flex flex-wrap items-center gap-1.5 sm:flex-nowrap">
          <span className="w-5 shrink-0 text-center text-ui-xs text-foreground-subtlest" aria-hidden>{index + 1}</span>
          <Input size="lg" value={row.label} maxLength={MAX_LABEL} onChange={e => set(index, { label: e.target.value })}
            aria-label={t(`Name of address ${index + 1}`, `地址 ${index + 1} 的名称`)} placeholder={row.main ? t('Main address', '主地址') : t('Name, e.g. Home', '名称，如 家里')}
            autoComplete="off" className={cn('w-28 shrink-0', input)} />
          {row.main ? (
            <span className="min-w-0 flex-1 truncate px-2 text-ui-sm text-foreground-subtle" title={mainUrl}>{mainUrl || t('The host address above', '上面填写的宿主地址')}</span>
          ) : (
            <Input size="lg" value={row.url} onChange={e => set(index, { url: e.target.value })} aria-label={t(`Address ${index + 1}`, `地址 ${index + 1}`)}
              placeholder="https://lan.example.com" autoComplete="off" inputMode="url" className={cn('min-w-0 flex-1', input)} />
          )}
          <Button type="button" variant="ghost" size="icon-sm" className={icon} disabled={index === 0} aria-label={t('Move up', '上移')} onClick={() => move(index, -1)}><ArrowUp className="size-3.5" /></Button>
          <Button type="button" variant="ghost" size="icon-sm" className={icon} disabled={index === rows.length - 1} aria-label={t('Move down', '下移')} onClick={() => move(index, 1)}><ArrowDown className="size-3.5" /></Button>
          <Button type="button" variant="ghost" size="icon-sm" className={icon} disabled={row.main} aria-label={t('Remove address', '删除地址')} onClick={() => onChange(rows.filter((_, i) => i !== index))}><Trash2 className="size-3.5" /></Button>
        </div>
      ))}
      <Button type="button" variant="outline" size="sm" className="w-fit" disabled={rows.length >= MAX_ADDRS}
        onClick={() => onChange([...rows, { id: newAddrId(), label: '', url: '', main: false }])}>
        <Plus className="size-3.5" />{t('Add address', '添加地址')}
      </Button>
    </div>
  );
}
