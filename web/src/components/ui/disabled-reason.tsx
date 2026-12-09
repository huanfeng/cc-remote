import * as React from "react";

import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip.js";

/**
 * 被禁用的菜单项带有 pointer-events:none，自己收不到悬停；
 * 用外层 span 接管指针，并在悬停时说明为什么不可用。
 * 没有 reason 时原样返回，不增加任何 DOM。
 */
export function DisabledReason({
  disabled,
  reason,
  children,
}: {
  disabled?: boolean;
  reason?: string;
  children: React.ReactElement;
}) {
  if (!disabled || !reason) return children;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="block cursor-not-allowed">{children}</span>
      </TooltipTrigger>
      <TooltipContent side="right" align="center">{reason}</TooltipContent>
    </Tooltip>
  );
}
