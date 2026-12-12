// 自动换地址（内外网切换、隧道端口变化）和版本更新都会重载页面。手机上正在输入时重载，
// 会丢掉输入焦点、收起键盘，甚至丢掉还没存下的字。这里判断“用户是否有还没发送的输入”，
// 有就把自动重载推迟到输入清空或离开输入框之后。
// 纯 TypeScript、无依赖：node --test 直接加载。

interface InputLike {
  tagName?: string;
  type?: string;
  value?: string;
  isContentEditable?: boolean;
  textContent?: string | null;
}

const TEXT_TYPES = new Set(['', 'text', 'search', 'url', 'tel', 'email', 'password', 'number']);

/** 当前聚焦的是不是一个里面有字的输入框（文本框、可编辑区）。 */
export function hasUnsentInput(active: InputLike | null | undefined): boolean {
  if (!active) return false;
  const tag = (active.tagName ?? '').toUpperCase();
  if (tag === 'TEXTAREA') return !!active.value?.trim();
  if (tag === 'INPUT') return TEXT_TYPES.has((active.type ?? '').toLowerCase()) && !!active.value?.trim();
  if (active.isContentEditable) return !!active.textContent?.trim();
  return false;
}

export interface WaitOptions {
  /** 判断是否有待发送输入；默认看当前聚焦的输入框。 */
  check?: () => boolean;
  intervalMs?: number;
  /** 开始等待时调用一次（例如弹出提示）；返回的函数在 run 执行前调用（例如收起提示）。 */
  onBlocked?: () => (() => void) | void;
}

/** 没有待发送输入时立即执行 run，否则每隔一会儿再查，直到输入清空。重复调用只排一次。 */
let waiting = false;
export function whenNoUnsentInput(run: () => void, options: WaitOptions = {}) {
  const check = options.check ?? (() => hasUnsentInput(document.activeElement as InputLike | null));
  if (!check()) { run(); return; }
  if (waiting) return;
  waiting = true;
  const cleanup = options.onBlocked?.();
  const timer = setInterval(() => {
    if (check()) return;
    clearInterval(timer);
    waiting = false;
    cleanup?.();
    run();
  }, options.intervalMs ?? 1500);
}
