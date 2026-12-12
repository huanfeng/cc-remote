// 自动换地址、版本更新要重载页面。没在输入就直接重载；正在输入时不打断，
// 在顶部弹一个不抢焦点的提示，由用户点「刷新」决定何时重载（输入清空后也会自动重载）。
import { whenNoUnsentInput } from './unsentInput';
import { t } from './i18n';

export function reloadWhenIdle(run: () => void, message: string) {
  whenNoUnsentInput(run, {
    onBlocked: () => {
      let id: number | undefined;
      let closed = false;
      void import('@/components/ui/toast').then(({ toast }) => {
        if (closed) return;
        id = toast(message, { durationMs: 0, variant: 'info', position: 'visible-center', dedupeKey: 'reload-prompt', actionLabel: t('Refresh', '刷新'), onAction: run });
      });
      return () => {
        closed = true;
        if (id !== undefined) void import('@/components/ui/toast').then(({ dismissToast }) => dismissToast(id!));
      };
    },
  });
}
