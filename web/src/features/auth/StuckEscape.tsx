import { useEffect, useState } from 'react';
import { Server } from 'lucide-react';
import { MobileServerManagerButton } from '@/features/standalone/MobileServerManagerButton';
import { MOBILE_HOST } from '@/platform/runtime';
import { t } from '@/lib/i18n';

/**
 * 手机端的“跳出手段”：这台服务器一直加载、连不上或会话打不开时，左上角浮出一个小胶囊，
 * 可切换服务器或进入服务器管理。它浮在内容之上、不占布局，只在这些异常状态里渲染，
 * 正常界面不常驻任何服务器栏。delayMs 用于“可能只是慢”的加载态，超过这个时间才出现。
 */
export function StuckEscape({ delayMs = 0 }: { delayMs?: number }) {
  const [shown, setShown] = useState(delayMs <= 0);
  useEffect(() => {
    if (shown) return;
    const timer = window.setTimeout(() => setShown(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [shown, delayMs]);
  if (!MOBILE_HOST || !shown) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 top-0 z-30 flex justify-start px-3 pt-[calc(env(safe-area-inset-top)+0.5rem)]">
      <MobileServerManagerButton className="pointer-events-auto h-9 gap-1.5 rounded-full border border-border bg-card/90 px-3 text-ui-sm shadow-md backdrop-blur">
        <Server className="size-4" />{t('Switch server', '切换服务器')}
      </MobileServerManagerButton>
    </div>
  );
}
