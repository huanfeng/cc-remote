"use client";

import * as React from "react";
import { Tooltip as TooltipPrimitive } from "radix-ui";

import { cn } from "@/components/lib/utils.js";

const TooltipHoverDelayContext = React.createContext<number | undefined>(undefined);

function TooltipProvider({
  delayDuration = 0,
  alwaysDelay,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Provider> & { alwaysDelay?: boolean }) {
  const inheritedDelay = React.useContext(TooltipHoverDelayContext);
  return (
    <TooltipHoverDelayContext.Provider
      value={alwaysDelay === undefined ? inheritedDelay : alwaysDelay ? delayDuration : undefined}
    >
      <TooltipPrimitive.Provider
        data-slot="tooltip-provider"
        delayDuration={delayDuration}
        {...props}
      />
    </TooltipHoverDelayContext.Provider>
  );
}

function Tooltip({ ...props }: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  const hoverDelay = React.useContext(TooltipHoverDelayContext);
  const tooltip = <TooltipPrimitive.Root data-slot="tooltip" {...props} />;
  // Radix 的 skipDelayDuration=0 仍在下一轮 timer 才清除快速打开状态；
  // 同次指针移动切到相邻按钮会立即显示。严格延迟范围内让各提示独立使用 Radix 计时。
  return hoverDelay === undefined ? (
    tooltip
  ) : (
    <TooltipPrimitive.Provider
      delayDuration={hoverDelay}
      skipDelayDuration={0}
      disableHoverableContent
    >
      {tooltip}
    </TooltipPrimitive.Provider>
  );
}

function TooltipTrigger({ ...props }: React.ComponentProps<typeof TooltipPrimitive.Trigger>) {
  return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />;
}

function TooltipContent({
  className,
  sideOffset = 0,
  children,
  style,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content>) {
  const content = (
    <TooltipPrimitive.Content
      data-slot="tooltip-content"
      sideOffset={sideOffset}
      className={cn(
        "z-50 inline-flex w-fit max-w-xs origin-(--radix-tooltip-content-transform-origin) items-center gap-1.5 rounded-lg border border-border bg-tooltip px-3 py-1.5 text-ui-sm text-tooltip-foreground has-data-[slot=kbd]:pr-1.5 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 **:data-[slot=kbd]:relative **:data-[slot=kbd]:isolate **:data-[slot=kbd]:z-50 **:data-[slot=kbd]:rounded-sm data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in-0 data-[state=delayed-open]:zoom-in-95 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
        className,
      )}
      style={{ ...style, pointerEvents: "none" }}
      {...props}
    >
      {children}
    </TooltipPrimitive.Content>
  );
  return (
    <TooltipPrimitive.Portal>
      {/* 提示只承载文字，一律透传鼠标（连同 Radix 生成的定位外壳）。
          入场动画 slide-in-from-top-2 会让 side="bottom" 的提示先盖住触发按钮下沿 8px：
          从下方移入时指针落在提示上，悬停分组（group-hover）失效、按钮闪烁，这次点击也会落空。
          侧栏提示还会覆盖相邻按钮，透传后新按钮才能收到 pointermove。 */}
      <div className="pointer-events-none">{content}</div>
    </TooltipPrimitive.Portal>
  );
}

export { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger };
