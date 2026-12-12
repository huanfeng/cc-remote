import type { BottomSheetProps, BottomSheetContentProps } from "@/components/mobile-ui/contract.js";
import * as React from "react";
import { OverlayDepth, useOverlayDialog } from '../lib/overlay-dialog';
import { Dialog as DialogPrimitive } from "radix-ui";

import { cn } from "@/components/lib/utils.js";
import { dragOffset, shouldDismiss } from "./sheetDrag.js";

const CloseSheet = React.createContext<(() => void) | null>(null);

/**
 * 手机端底部弹层：沿用 Radix Dialog 的焦点圈定、Esc 关闭与可访问名称，只把内容贴底展示。
 * 用于远控设备页的多连接选择、任务首页的新建任务工作区选择等二级选择。
 */
function BottomSheet(props: BottomSheetProps) {
  const { depth, ...overlay } = useOverlayDialog(props);
  const close = React.useCallback(() => overlay.onOpenChange(false), [overlay.onOpenChange]);
  return <OverlayDepth.Provider value={depth}><CloseSheet.Provider value={close}><DialogPrimitive.Root data-slot="bottom-sheet" {...props} {...overlay} /></CloseSheet.Provider></OverlayDepth.Provider>;
}

function BottomSheetTrigger(props: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="bottom-sheet-trigger" {...props} />;
}

function BottomSheetClose(props: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="bottom-sheet-close" {...props} />;
}

// 设备选择层是 Dialog；旧实现误用卡片表面和圆角，深浅主题都应复用弹窗 token。
function BottomSheetContent({ className, children, ...props }: BottomSheetContentProps) {
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay
        data-slot="bottom-sheet-overlay"
        className="fixed inset-0 z-50 bg-black/45 duration-150 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0"
      />
      <DialogPrimitive.Content
        data-slot="bottom-sheet-content"
        className={cn(
          "fixed inset-x-0 bottom-[max(0px,calc(100%_-_var(--app-top)_-_var(--app-height)))] z-50 mx-auto flex max-h-[calc(var(--app-height)*0.85)] w-full max-w-md flex-col rounded-t-2xl border-t border-popover-border bg-popover pb-[calc(env(safe-area-inset-bottom)+12px)] text-foreground shadow-2xl outline-none transition-none duration-200 data-open:animate-in data-open:slide-in-from-bottom data-closed:animate-out data-closed:slide-out-to-bottom data-[dragged=true]:!animate-none",
          className,
        )}
        {...props}
      >
        <SheetGrabber />
        {children}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

/**
 * 顶部指示条：按住向下拖动整个弹层，松手时拖得够远或够快就关闭，否则回弹。
 * 拖动区比可见的小条大（触屏易按），并独占触摸手势（touch-action: none），避免被页面滚动抢走。
 * 关闭时让弹层先滑到底再卸载，并跳过默认退出动画，免得从原位置重播一遍。
 */
function SheetGrabber() {
  const close = React.useContext(CloseSheet);
  const drag = React.useRef<{ id: number; startY: number; startAt: number; offset: number; sheet: HTMLElement } | null>(null);
  const move = (sheet: HTMLElement, offset: number, animated: boolean) => {
    sheet.style.transition = animated ? "transform 150ms ease-out" : "none";
    sheet.style.transform = offset ? `translateY(${offset}px)` : "";
  };
  const finish = (event: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const d = drag.current;
    if (!d || d.id !== event.pointerId) return;
    drag.current = null;
    if (!cancelled && shouldDismiss(d.offset, event.timeStamp - d.startAt)) {
      d.sheet.dataset.dragged = "true";
      move(d.sheet, d.sheet.offsetHeight, true);
      window.setTimeout(() => close?.(), 150);
    } else {
      move(d.sheet, 0, true);
    }
  };
  return (
    <div
      aria-hidden="true"
      data-slot="bottom-sheet-grabber"
      className="relative z-10 -mb-3 flex h-7 shrink-0 cursor-grab touch-none items-start justify-center pt-2"
      onPointerDown={event => {
        const sheet = event.currentTarget.closest<HTMLElement>('[data-slot="bottom-sheet-content"]');
        if (!sheet || !event.isPrimary || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, startY: event.clientY, startAt: event.timeStamp, offset: 0, sheet };
      }}
      onPointerMove={event => {
        const d = drag.current;
        if (!d || d.id !== event.pointerId) return;
        d.offset = dragOffset(d.startY, event.clientY);
        move(d.sheet, d.offset, false);
      }}
      onPointerUp={event => finish(event, false)}
      onPointerCancel={event => finish(event, true)}
    >
      <div className="h-1 w-9 rounded-full bg-foreground-subtlest" />
    </div>
  );
}

function BottomSheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div data-slot="bottom-sheet-header" className={cn("shrink-0 px-4 pb-2 pt-3", className)} {...props} />
  );
}

function BottomSheetTitle({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="bottom-sheet-title"
      className={cn("text-ui-lg font-semibold", className)}
      {...props}
    />
  );
}

function BottomSheetDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="bottom-sheet-description"
      className={cn("mt-1 text-ui-sm text-foreground-subtle", className)}
      {...props}
    />
  );
}

export {
  BottomSheet,
  BottomSheetClose,
  BottomSheetContent,
  BottomSheetDescription,
  BottomSheetHeader,
  BottomSheetTitle,
  BottomSheetTrigger,
};
