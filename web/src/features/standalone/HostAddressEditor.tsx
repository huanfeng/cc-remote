// The addresses of a host in the order to prefer them (home network, VPN, tunnel ...), all on one level. A row
// has a name of the user's own (so "home" and "VPN" can be told apart) and an address, typed in or found through
// a text entry URL (a tunnel whose public port changes). Each can be tested where it stands; the result shows
// under it. On a phone or a narrow screen, moving and removing fold into one menu.
import { useState } from 'react';
import { ArrowDown, ArrowUp, CircleAlert, CircleCheck, CircleX, MoreHorizontal, Plus, Trash2, Zap } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { cn } from '@/components/lib/utils';
import { MAX_ADDRS, MAX_LABEL } from '@/domain/hostConnectionConfig';
import type { HostAddr } from '@/domain/hostRoute';
import { t } from '@/lib/i18n';
import { SimpleSelect } from '@/features/dialogs/common';

export const newAddrId = () => Math.random().toString(36).slice(2, 8);

/** What testing an address found: ok (the host answered and took the token), warn (it answers, but something
 * is left unchecked), error (it does not work). */
export interface AddrTestResult { level: 'ok' | 'warn' | 'error'; text: string }
type RowTest = { busy: true } | ({ busy: false } & AddrTestResult);

const testTone = { ok: 'text-success', warn: 'text-warning', error: 'text-destructive' };
const TestIcon = { ok: CircleCheck, warn: CircleAlert, error: CircleX };

export function HostAddressEditor({ rows, onChange, onTest, mobile }: {
  rows: HostAddr[]; onChange(rows: HostAddr[]): void; onTest?(row: HostAddr): Promise<AddrTestResult>; mobile: boolean;
}) {
  const [tests, setTests] = useState<Record<string, RowTest>>({});
  const input = cn(mobile && 'h-10 text-mobile-input-safe');
  const forget = (id: string) => setTests(({ [id]: _, ...rest }) => rest);
  const set = (index: number, patch: Partial<HostAddr>) => {
    // A result is about what was typed when it ran: a changed address drops it. A new name keeps it.
    if ('url' in patch || 'entry' in patch) forget(rows[index].id);
    onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };
  const move = (index: number, delta: -1 | 1) => {
    const next = [...rows];
    [next[index], next[index + delta]] = [next[index + delta], next[index]];
    onChange(next);
  };
  const remove = (index: number) => { forget(rows[index].id); onChange(rows.filter((_, i) => i !== index)); };
  const test = async (row: HostAddr) => {
    if (!onTest) return;
    setTests(s => ({ ...s, [row.id]: { busy: true } }));
    let result: AddrTestResult;
    try { result = await onTest(row); }
    catch (error) { result = { level: 'error', text: error instanceof Error ? error.message : String(error) }; }
    // The row may have changed (or gone) while the test ran.
    setTests(s => (s[row.id]?.busy ? { ...s, [row.id]: { busy: false, ...result } } : s));
  };
  const icon = cn('shrink-0', mobile && 'size-10');
  // On a phone the menu alone; elsewhere the buttons, folding into the menu when the screen is narrow.
  const buttons = cn(icon, !mobile && 'max-sm:hidden', mobile && 'hidden');
  const menu = cn(icon, !mobile && 'sm:hidden');
  return (
    <div className="flex flex-col gap-2">
      {rows.map((row, index) => {
        const first = index === 0, last = index === rows.length - 1, only = rows.length <= 1;
        const result = tests[row.id];
        const typed = (row.entry ?? row.url).trim();
        return (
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
                {onTest && (
                  <Button type="button" variant="ghost" size="icon-sm" className={icon} disabled={!typed || result?.busy}
                    aria-label={t(`Test address ${index + 1}`, `测试地址 ${index + 1} 的连接`)} title={t('Test connection', '测试连接')} onClick={() => void test(row)}>
                    {result?.busy ? <Spinner className="size-3.5" /> : <Zap className="size-3.5" />}
                  </Button>
                )}
                <Button type="button" variant="ghost" size="icon-sm" className={buttons} disabled={first} aria-label={t('Move up', '上移')} onClick={() => move(index, -1)}><ArrowUp className="size-3.5" /></Button>
                <Button type="button" variant="ghost" size="icon-sm" className={buttons} disabled={last} aria-label={t('Move down', '下移')} onClick={() => move(index, 1)}><ArrowDown className="size-3.5" /></Button>
                <Button type="button" variant="ghost" size="icon-sm" className={buttons} disabled={only} aria-label={t('Remove address', '删除地址')} onClick={() => remove(index)}><Trash2 className="size-3.5" /></Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button type="button" variant="ghost" size="icon-sm" className={menu} aria-label={t(`Actions for address ${index + 1}`, `地址 ${index + 1} 的操作`)}>
                      <MoreHorizontal className="size-3.5" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem className="max-md:min-h-11" disabled={first} onSelect={() => move(index, -1)}><ArrowUp />{t('Move up', '上移')}</DropdownMenuItem>
                    <DropdownMenuItem className="max-md:min-h-11" disabled={last} onSelect={() => move(index, 1)}><ArrowDown />{t('Move down', '下移')}</DropdownMenuItem>
                    <DropdownMenuItem className="max-md:min-h-11" variant="destructive" disabled={only} onSelect={() => remove(index)}><Trash2 />{t('Remove', '删除')}</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
              {row.entry === undefined ? (
                <Input size="lg" value={row.url} onChange={e => set(index, { url: e.target.value })} aria-label={t(`Address ${index + 1}`, `地址 ${index + 1}`)}
                  placeholder="https://ccr.example.com" autoComplete="off" inputMode="url" className={cn('w-full', input)} />
              ) : (
                <Input size="lg" value={row.entry} onChange={e => set(index, { entry: e.target.value })} aria-label={t(`Address URL ${index + 1}`, `地址获取 URL ${index + 1}`)}
                  placeholder="https://example.com/ccr.txt" autoComplete="off" inputMode="url" className={cn('w-full', input)} />
              )}
              {result && (
                <p role="status" className={cn('flex items-start gap-1.5 px-0.5 text-ui-xs leading-5', result.busy ? 'text-foreground-subtle' : testTone[result.level])}>
                  {result.busy ? <><Spinner className="mt-1 size-3 shrink-0" />{t('Testing…', '正在测试…')}</> : (() => {
                    const Icon = TestIcon[result.level];
                    return <><Icon className="mt-1 size-3 shrink-0" /><span className="min-w-0 break-all">{result.text}</span></>;
                  })()}
                </p>
              )}
            </div>
          </div>
        );
      })}
      <Button type="button" variant="outline" size="sm" className="w-fit" disabled={rows.length >= MAX_ADDRS}
        onClick={() => onChange([...rows, { id: newAddrId(), label: '', url: '', main: false }])}>
        <Plus className="size-3.5" />{t('Add address', '添加地址')}
      </Button>
    </div>
  );
}
