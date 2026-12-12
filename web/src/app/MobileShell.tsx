// Phone layout (≤767 px), after ZCode's remote-control mobile shell: two
// pages, the session list (home) and the conversation, switched by the URL
// hash so the system back gesture returns home. Over a conversation the list
// is also available as a left drawer.
//
// The drawer is a Radix Dialog: it moves focus in, traps it, claims Escape
// (so Escape closes the drawer instead of reaching the "stop the running
// turn" listener) and returns focus to the trigger when it closes.
import { Dialog as DialogPrimitive } from 'radix-ui';
import { Dialog } from '@/components/ui/dialog';
import { useApp } from '@/store/app';
import { t } from '@/lib/i18n';
import { Sidebar } from '@/features/sidebar/Sidebar';
import { SessionWorkspace } from '@/features/workspace/SessionWorkspace';
import { useProjectShellWorkspace } from '@/features/projectShell/ProjectShellWorkspace';
import { ProjectShellPanel } from '@/features/projectShell/ProjectShellPanel';
import { useSwipeDismiss } from '@/components/mobile-ui/swipeDismiss';

export function MobileShell() {
  const selection = useApp(s => s.selection);
  const drawerOpen = useApp(s => s.drawerOpen);
  const set = useApp(s => s.set);
  const terminal = useProjectShellWorkspace();
  // 抽屉内向左滑动关闭；容器 touch-action: pan-y 让竖向滚动仍归浏览器。
  const swipe = useSwipeDismiss(() => set({ drawerOpen: false }));
  return (
    <div className="relative h-full min-h-0 overflow-hidden bg-background">
      <div className="h-full" inert={!!terminal.target}>
        {selection ? <SessionWorkspace mobile /> : <Sidebar variant="mobile" />}
      </div>
      <ProjectShellPanel mobile />
      <Dialog open={!!selection && drawerOpen} onOpenChange={open => set({ drawerOpen: open })}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay
            className="fixed inset-0 z-40 bg-black/30 backdrop-blur-[2px] data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0"
          />
          <DialogPrimitive.Content
            aria-describedby={undefined}
            {...swipe}
            onCloseAutoFocus={event => { if (terminal.target) event.preventDefault(); }}
            className="fixed inset-y-0 left-0 z-50 w-[min(86vw,22rem)] touch-pan-y shadow-xl outline-none data-open:animate-in data-open:slide-in-from-left data-closed:animate-out data-closed:slide-out-to-left data-[dragged=true]:!animate-none duration-200"
          >
            <DialogPrimitive.Title className="sr-only">{t('Sessions', '会话')}</DialogPrimitive.Title>
            <Sidebar variant="mobile" onClose={() => set({ drawerOpen: false })} />
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </Dialog>
    </div>
  );
}
