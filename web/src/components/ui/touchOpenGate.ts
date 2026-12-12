// Radix 的 DropdownMenu.Trigger 在 pointerdown 时就切换菜单，触屏上手指一落下
// 菜单就弹出，无法区分“点按”和“滑动开始”。触屏/笔改为抬手后的 click 才切换；
// 滑动时浏览器会发 pointercancel 且不产生 click，菜单就不会误开。
// 鼠标保持 Radix 原行为（按下即开）。
export interface TouchOpenGate {
  /** 返回 true 表示该 pointerdown 属于触屏/笔，应拦截 Radix 的按下即开逻辑。 */
  pointerDown(pointerType: string, isOpen: boolean): boolean;
  pointerCancel(): void;
  /** 抬手后的 click：返回要设置的 open 值；不是由触屏按下引起的 click 返回 null。 */
  click(): boolean | null;
}

export function createTouchOpenGate(): TouchOpenGate {
  let pending: { wasOpen: boolean } | null = null;
  return {
    pointerDown(pointerType, isOpen) {
      if (pointerType === 'mouse') { pending = null; return false; }
      pending = { wasOpen: isOpen };
      return true;
    },
    pointerCancel() { pending = null; },
    click() {
      const p = pending;
      pending = null;
      return p ? !p.wasOpen : null;
    },
  };
}
