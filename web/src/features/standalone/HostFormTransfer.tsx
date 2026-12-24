import { useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Copy, Download, Upload } from 'lucide-react';
import { Checkbox } from '@/components/ui/checkbox';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { copyText } from '@/domain/clipboard';
import { HOST_CONNECTION_CONFIG_LIMIT, exportedAddrs, parseHostConnectionConfig, serializeHostConnectionConfig, type HostConnectionConfig } from '@/domain/hostConnectionConfig';
import { ErrorText } from '@/features/dialogs/common';
import type { HostEntry } from '@/lib/hosts';
import { t } from '@/lib/i18n';
import { MOBILE } from '@/platform/runtime';

export function HostConfigImport({ onImport }: { onImport: (config: HostConnectionConfig) => void }) {
  const [input, setInput] = useState('');
  const [reading, setReading] = useState(false);
  const [error, setError] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);

  function apply(text: string) {
    setError('');
    let config: HostConnectionConfig;
    try {
      config = parseHostConnectionConfig(text);
    } catch {
      setError(t('Invalid or unsupported host configuration.', '宿主连接配置无效或版本不受支持。'));
      return;
    }
    onImport(config);
  }

  async function readFile(file: File) {
    setReading(true); setError('');
    try {
      if (file.size > HOST_CONNECTION_CONFIG_LIMIT) throw new Error('File too large');
      const text = await file.text();
      if (fileInput.current) apply(text);
    } catch {
      setError(t('Cannot read this configuration file. The maximum size is 64 KB.', '无法读取配置文件。文件大小上限为 64 KB。'));
    } finally {
      setReading(false);
    }
  }

  return (
      <div className="flex flex-col gap-3">
        <input type="file" ref={fileInput} accept=".json,.txt,application/json,text/plain" hidden onChange={e => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = '';
          if (file) void readFile(file);
        }} />
        <Button type="button" variant="outline" className="self-start" disabled={reading} onClick={() => fileInput.current?.click()}>
          <Upload />{t('Choose configuration file', '选择配置文件')}
        </Button>
        <Textarea value={input} onChange={e => setInput(e.target.value)} disabled={reading} maxLength={HOST_CONNECTION_CONFIG_LIMIT}
          aria-label={t('Configuration text', '配置文本')} placeholder={t('Paste cc-remote# text or JSON', '粘贴 cc-remote# 文本或 JSON')} autoComplete="off" spellCheck={false} className="max-h-40 font-mono" />
        <ErrorText>{error}</ErrorText>
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" disabled={reading || !input.trim()} onClick={() => apply(input)}>{t('Fill in configuration', '填入配置')}</Button>
        </div>
      </div>
  );
}

export function HostConfigExport({ host }: { host: HostEntry }) {
  const [includeToken, setIncludeToken] = useState(false);
  const [copying, setCopying] = useState(false);
  const [saving, setSaving] = useState(false);
  const [manualCopy, setManualCopy] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const config: HostConnectionConfig = {
    via: host.via || 'direct', url: host.via === 'text' ? host.entry || host.url : host.url,
    ...exportedAddrs(host), alias: host.alias, tint: host.tint, emblem: host.emblem, token: host.token,
  };

  async function download() {
    const value = serializeHostConnectionConfig(config, 'json', includeToken);
    if (MOBILE) {
      setSaving(true); setNotice(''); setError('');
      try {
        await invoke('plugin:mobile|export_host_config', { value });
        setNotice(t('JSON saved to Download/CC-Remote.', 'JSON 已保存到 Download/CC-Remote。'));
      } catch {
        setError(t('Could not save the configuration file.', '无法保存配置文件。'));
      } finally {
        setSaving(false);
      }
      return;
    }
    const url = URL.createObjectURL(new Blob([value], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'cc-remote-host.json';
    link.rel = 'noopener';
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  async function copy() {
    const text = serializeHostConnectionConfig(config, 'text', includeToken);
    setCopying(true); setNotice(''); setManualCopy(''); setError('');
    try {
      await copyText(text);
      setNotice(t('Configuration copied.', '已复制连接配置。'));
    } catch {
      setManualCopy(text);
      setNotice(t('Select and copy the configuration text below.', '请手动复制下方的配置文本。'));
    } finally {
      setCopying(false);
    }
  }

  return (
      <div className="flex flex-col gap-3">
        {host.token && <label className="flex w-fit items-center gap-2 text-ui-sm text-foreground-subtle">
          <Checkbox checked={includeToken} disabled={copying || saving} onCheckedChange={v => {
            setIncludeToken(v === true); setManualCopy(''); setNotice(''); setError('');
          }} />
          {t('Include access token', '包含访问令牌')}
        </label>}
        {includeToken && <p className="text-ui-xs text-foreground-subtle">{t('Anyone with this token can access the host.', '拿到此令牌的人可以访问宿主。')}</p>}
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" disabled={copying || saving} onClick={() => void download()}><Download />{t('Download JSON', '下载 JSON')}</Button>
          <Button type="button" variant="outline" disabled={copying || saving} onClick={() => void copy()}><Copy />{t('Copy configuration text', '复制配置文本')}</Button>
        </div>
        {notice && <p role="status" className="text-ui-xs text-foreground-subtle">{notice}</p>}
        <ErrorText>{error}</ErrorText>
        {manualCopy && <Textarea readOnly value={manualCopy} onFocus={e => e.currentTarget.select()} aria-label={t('Configuration text to copy', '可手动复制的配置文本')}
          className="max-h-40 font-mono" />}
      </div>
  );
}
