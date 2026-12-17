// The addresses of the host this page is connected to: which answers (and how fast), which is in use, and a way to
// fix one for this device: "prefer" goes first and the others stay the way out; "force" uses only that one.
// Shown when the host has more than one address (edited in the host's settings in the host list).
import { useEffect } from 'react';
import { Pin, PinOff, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/components/lib/utils';
import type { PinDuration } from '@/domain/hostRoute';
import { addrName, checkRoutes, clearPin, pinAddress, shownAddress, useRoute, type AddrView } from '@/lib/hosts';
import { t } from '@/lib/i18n';
import { GroupCard } from '@/features/dialogs/SurfaceShell';
import { useHiddenAddresses } from '@/features/standalone/parts';
import { GroupTitle } from './parts';

const DURATIONS: [PinDuration, () => string][] = [
  ['hour', () => t('For an hour', '1 小时')],
  ['network', () => t('Until the network changes', '直到网络变化')],
  ['forever', () => t('Until removed', '一直，直到取消')],
];

function stateText(a: AddrView) {
  if (a.status === 'mismatch') return t('Another device', '不是这台宿主');
  if (a.status === 'old') return t('Host needs an update', '宿主需要升级');
  if (a.standing === 'up') return a.ms === undefined ? t('Reachable', '可用') : `${a.ms} ms`;
  if (a.standing === 'down') return t('No answer', '无应答');
  return '…';
}

export function ConnectionAddresses() {
  const addrs = useRoute(s => s.addrs);
  const active = useRoute(s => s.active);
  const pin = useRoute(s => s.pin);
  const checking = useRoute(s => s.checking);
  const [hidden] = useHiddenAddresses();
  useEffect(() => { void checkRoutes(true); }, []);
  if (addrs.length < 2) return null;

  return (
    <>
      <GroupTitle>{t('Connection addresses', '连接地址')}</GroupTitle>
      <GroupCard>
        {addrs.map(a => {
          const fixed = pin?.addr === a.id;
          return (
            <div key={a.id} className="flex items-center gap-3 border-t border-border/60 px-4 py-3 first:border-t-0">
              <span aria-hidden className={cn('size-2 shrink-0 rounded-full', a.standing === 'up' ? 'bg-success' : a.standing === 'down' ? 'bg-destructive' : 'bg-foreground-subtlest/50')} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2 text-ui-base font-medium">
                  <span className="truncate">{addrName(a)}</span>
                  {a.id === active && <span className="text-ui-xs font-normal text-success">{t('In use', '使用中')}</span>}
                  {fixed && <span className="text-ui-xs font-normal text-icon-blue">{pin.force ? t('Forced', '强制') : t('Preferred', '优先')}</span>}
                </div>
                <div className="truncate text-ui-xs text-foreground-subtlest">{shownAddress(a.url, hidden)}</div>
              </div>
              <span className="min-w-[4.5rem] shrink-0 text-right text-ui-sm tabular-nums text-foreground-subtle">{stateText(a)}</span>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button type="button" variant="ghost" size="icon-sm" className="shrink-0 max-md:size-9"
                    aria-label={t(`Fix ${addrName(a)} for this device`, `在本设备上固定 ${addrName(a)}`)} title={t('Fix this address on this device', '在本设备上固定这个地址')}>
                    {fixed ? <Pin className="size-3.5 text-icon-blue" /> : <Pin className="size-3.5" />}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-56">
                  {([false, true] as const).map(force => (
                    <div key={String(force)}>
                      <DropdownMenuLabel>{force ? t('Force (never fall back)', '强制使用（不回退）') : t('Prefer (fall back when it fails)', '优先使用（不通时回退）')}</DropdownMenuLabel>
                      {DURATIONS.map(([duration, label]) => (
                        <DropdownMenuItem key={duration} className="max-md:min-h-11" onSelect={() => pinAddress(a.id, force, duration)}>{label()}</DropdownMenuItem>
                      ))}
                      {!force && <DropdownMenuSeparator />}
                    </div>
                  ))}
                  {pin && <><DropdownMenuSeparator /><DropdownMenuItem className="max-md:min-h-11" onSelect={clearPin}><PinOff />{t('Back to automatic', '恢复自动选择')}</DropdownMenuItem></>}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          );
        })}
        <div className="flex items-center gap-2 border-t border-border/60 px-4 py-2">
          <p className="min-w-0 flex-1 text-ui-xs leading-5 text-foreground-subtlest">
            {t('Automatic: the first address that answers, in the order set in the host list; a better one is taken only once it has answered steadily.', '自动：按宿主列表里设定的顺序使用第一个能连上的地址；更靠前的地址要稳定应答后才会切换过去。')}
          </p>
          <Button type="button" variant="ghost" size="sm" disabled={checking} onClick={() => void checkRoutes(true)}>
            <RefreshCw className={cn('size-3.5', checking && 'animate-spin')} />{t('Check now', '立即检测')}
          </Button>
        </div>
      </GroupCard>
    </>
  );
}
