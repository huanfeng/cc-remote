// The addresses of a host in the order to prefer them (home network, VPN, tunnel ...), all on one level. A row
// has a name of the user's own (so "home" and "VPN" can be told apart) and an address, typed in or found through
// a text entry URL (a tunnel whose public port changes).
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/components/lib/utils';
import { MAX_ADDRS, MAX_LABEL } from '@/domain/hostConnectionConfig';
import type { HostAddr } from '@/domain/hostRoute';
import { t } from '@/lib/i18n';
import { SimpleSelect } from '@/features/dialogs/common';

export const newAddrId = () => Math.random().toString(36).slice(2, 8);

export function HostAddressEditor({ rows, onChange, mobile }: {
  rows: HostAddr[]; onChange(rows: HostAddr[]): void; mobile: boolean;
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
        <div key={row.id} className="flex items-stretch gap-2 rounded-lg border border-border/60 p-2">
          <span className="flex w-7 shrink-0 items-center justify-center rounded-md bg-surface text-ui-sm font-medium text-foreground-subtle" aria-hidden>{index + 1}</span>
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex items-center gap-1.5">
            <Input size="lg" value={row.label} maxLength={MAX_LABEL} onChange={e => set(index, { label: e.target.value })}
              aria-label={t(`Name of address ${index + 1}`, `地址 ${index + 1} 的名称`)} placeholder={t('Name, e.g. Home', '名称，如 家里')}
              autoComplete="off" className={cn('min-w-0 flex-1', input)} />
            <SimpleSelect value={row.entry === undefined ? 'direct' : 'text'} ariaLabel={t(`How address ${index + 1} is reached`, `地址 ${index + 1} 的连接方式`)}
              onChange={v => set(index, v === 'text' ? { entry: row.url } : { entry: undefined })}
              options={[{ value: 'direct', label: t('Direct', '直连') }, { value: 'text', label: t('Address URL', '文本地址') }]}
              className="w-[6.25rem] shrink-0 px-2 max-sm:w-[6.25rem]" />
            <Button type="button" variant="ghost" size="icon-sm" className={icon} disabled={index === 0} aria-label={t('Move up', '上移')} onClick={() => move(index, -1)}><ArrowUp className="size-3.5" /></Button>
            <Button type="button" variant="ghost" size="icon-sm" className={icon} disabled={index === rows.length - 1} aria-label={t('Move down', '下移')} onClick={() => move(index, 1)}><ArrowDown className="size-3.5" /></Button>
            <Button type="button" variant="ghost" size="icon-sm" className={icon} disabled={rows.length <= 1} aria-label={t('Remove address', '删除地址')} onClick={() => onChange(rows.filter((_, i) => i !== index))}><Trash2 className="size-3.5" /></Button>
          </div>
          {row.entry === undefined ? (
            <Input size="lg" value={row.url} onChange={e => set(index, { url: e.target.value })} aria-label={t(`Address ${index + 1}`, `地址 ${index + 1}`)}
              placeholder="https://ccr.example.com" autoComplete="off" inputMode="url" className={cn('w-full', input)} />
          ) : (
            <Input size="lg" value={row.entry} onChange={e => set(index, { entry: e.target.value })} aria-label={t(`Address URL ${index + 1}`, `地址获取 URL ${index + 1}`)}
              placeholder="https://example.com/ccr.txt" autoComplete="off" inputMode="url" className={cn('w-full', input)} />
          )}
          </div>
        </div>
      ))}
      <Button type="button" variant="outline" size="sm" className="w-fit" disabled={rows.length >= MAX_ADDRS}
        onClick={() => onChange([...rows, { id: newAddrId(), label: '', url: '', main: false }])}>
        <Plus className="size-3.5" />{t('Add address', '添加地址')}
      </Button>
    </div>
  );
}
