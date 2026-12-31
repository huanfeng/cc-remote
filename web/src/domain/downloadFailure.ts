// Words for the failure codes of mobile/src-tauri/src/downloads.rs.
export function downloadFailure(code: string, t: (en: string, zh: string) => string): string {
  const [kind, ...rest] = code.split(':');
  const detail = rest.join(':').trim();
  switch (kind) {
    case 'interrupted': return t('Interrupted: the app was closed', '已中断：应用被关闭');
    case 'expired': return t('The link expired', '下载链接已失效');
    case 'changed': return t('The file changed on the host', '文件在宿主上已变更');
    case 'status': return t(`The host refused it (HTTP ${detail})`, `宿主拒绝了下载（HTTP ${detail}）`);
    case 'network': return t(`Connection lost: ${detail}`, `连接中断：${detail}`);
    case 'write': return /no space|os error 28|ENOSPC/i.test(detail) ? t('Not enough storage on the phone', '手机存储空间不足')
      : t(`Could not write the file: ${detail}`, `无法写入文件：${detail}`);
    default: return code || t('Download failed', '下载失败');
  }
}
