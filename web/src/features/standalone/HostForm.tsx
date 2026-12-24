// Adds a host and opens it, or edits one. Editing keeps the token when it is
// left empty, and the name, colour and icon this page shows for the host are
// saved without reaching the host. Besides its address, a host can be given as
// an entry URL that answers with the address as plain text (a tunnel whose
// port changes). A new address or token is checked against /api/info first.
import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/components/lib/utils';
import { importedAddrs, type HostConnectionConfig } from '@/domain/hostConnectionConfig';
import { MAIN_ID, candidates, storedAddrs, type HostAddr } from '@/domain/hostRoute';
import {
  PALETTE, blockedHttp, checkHost, connectError, findHost, loadHosts, normalizeHostUrl, randomColor, rememberHost, reopen,
  probeText, probeWithoutToken, resolveEntry, samePlace, shownColor, shownName, updateHost, type HostEntry,
} from '@/lib/hosts';
import { t } from '@/lib/i18n';
import { SurfaceShell, TOUCH } from '@/features/dialogs/SurfaceShell';
import { ErrorText } from '@/features/dialogs/common';
import { SafetyNotice, useSafetyAck } from '@/features/auth/SafetyNotice';
import { AllowHint, ColorChoices, IconChoices } from './parts';
import { HostConfigExport, HostConfigImport } from './HostFormTransfer';
import { HostAddressEditor, newAddrId, type AddrTestResult } from './HostAddressEditor';
import { NATIVE } from '@/platform/runtime';

interface HostFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editing?: HostEntry;
  mobile: boolean;
}

export function HostFormDialog({ open, onOpenChange, editing, mobile }: HostFormDialogProps) {
  return (
    <SurfaceShell
      open={open}
      onOpenChange={onOpenChange}
      mobile={mobile}
      title={editing ? t(`Edit ${shownName(editing)}`, `编辑 ${shownName(editing)}`) : t('Add host', '添加宿主')}
      description={editing ? t('A new address or token is checked before it is saved.', '修改地址或令牌时，保存前会用新的设置连接一次。') : t('This page keeps the hosts you add and their tokens on this device.', '此页面在本设备上保存你添加的宿主和令牌。')}
      className="sm:max-w-xl"
      bodyClassName={cn(mobile && TOUCH)}
    >
      {open && <HostForm key={editing?.id ?? 'new'} editing={editing} mobile={mobile} onDone={() => onOpenChange(false)} />}
    </SurfaceShell>
  );
}

/** The entry URL typed in a box: it keeps its query (a token for the address service, say); a bare one gets https. */
const entryUrl = (text: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(text.trim()) ? text.trim() : `${location.protocol === 'http:' ? 'http' : 'https'}://${text.trim()}`;

/** Finds the addresses that are given as a text entry: those new or changed since they were saved (the main one
 * too when `freshMain`: it is about to be connected to). An entry already saved is known by its text, not by the
 * row it is in (an import makes new rows). Without a token typed again, the saved token goes to whatever the entry
 * answers, so a saved entry may only move within its place (a new port), as when it is followed automatically.
 * A message when one fails. */
async function resolveExtras(rows: HostAddr[], before: HostAddr[], freshMain: boolean, tokenless: boolean): Promise<HostAddr[] | string> {
  const out: HostAddr[] = [];
  for (const row of rows) {
    if (!row.entry) { out.push(row); continue; }
    const old = before.find(a => a.entry === row.entry && a.url);
    if (!(row.main && freshMain) && old) { out.push({ ...row, url: old.url }); continue; }
    try {
      const url = await resolveEntry(row.entry);
      if (tokenless && old && !samePlace(old.url, url)) {
        return t(`${row.entry} now leads to ${url}, not ${old.url}. Enter the access token to trust the new address.`, `${row.entry} 现在指向 ${url}，而不是 ${old.url}。要信任新地址，请填写访问令牌。`);
      }
      out.push({ ...row, url });
    } catch (err) {
      // A saved entry that does not answer now (a tunnel that is down) keeps the address it had: another address
      // may well reach the host, and this one is asked again when it is used.
      if (old) { out.push({ ...row, url: old.url }); continue; }
      return (err as Error).message;
    }
  }
  return out;
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-ui-sm font-medium text-foreground-subtle">{label}</span>
      {children}
      {hint && <span className="text-ui-xs leading-5 text-foreground-subtlest">{hint}</span>}
    </label>
  );
}

function HostForm({ editing, mobile, onDone }: Pick<HostFormDialogProps, 'editing' | 'mobile'> & { onDone: () => void }) {
  const [token, setToken] = useState('');
  const [addrs, setAddrs] = useState<HostAddr[]>(() => (editing ? candidates(editing) : [{ id: MAIN_ID, label: '', url: '', main: true }]));
  const [alias, setAlias] = useState(editing?.alias ?? '');
  const [tint, setTint] = useState(editing?.tint ?? '');
  const [emblem, setEmblem] = useState(editing?.emblem ?? '');
  const [imported, setImported] = useState(false);
  const [tab, setTab] = useState('edit');
  const editTab = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState('');
  // After a check where no address answered at all: the form as it was then may be saved without connecting.
  const [unchecked, setUnchecked] = useState('');
  const formKey = JSON.stringify([token, addrs]);
  const [busy, setBusy] = useState(false);
  const safety = useSafetyAck();
  const input = cn(mobile && 'h-10 text-mobile-input-safe');

  function importConfig(config: HostConnectionConfig) {
    setAddrs(importedAddrs(config, newAddrId));
    setAlias(config.alias ?? '');
    setTint(config.tint ?? '');
    setEmblem(config.emblem ?? '');
    setToken(config.token ?? '');
    setImported(true);
    setTab('edit');
    editTab.current?.focus();
    setError('');
  }

  /** Tests one address as typed: through its entry when it has one, then the host there. The token only goes where
   * saving would send it: typed in, or an address (or an entry's new port) already saved for this host. Anywhere
   * else the test only asks whether a cc-remote host answers, without the token. */
  async function testRow(row: HostAddr): Promise<AddrTestResult> {
    const started = Date.now();
    const ms = () => Date.now() - started;
    let url: string;
    let via = '';
    const entry = row.entry !== undefined ? entryUrl(row.entry) : undefined;
    if (entry !== undefined) {
      if (!row.entry?.trim()) return { level: 'error', text: t('Enter the address URL first.', '请先填写地址获取 URL。') };
      try { url = await resolveEntry(entry); }
      catch (error) { return { level: 'error', text: error instanceof Error ? error.message : String(error) }; }
      via = t(`The address URL gave ${url}. `, `入口返回 ${url}。`);
    } else {
      url = normalizeHostUrl(row.url);
      if (!url) return { level: 'error', text: t('Enter the address, such as https://ccr.example.com', '请输入地址，例如 https://ccr.example.com') };
      if (blockedHttp(url)) return { level: 'error', text: t('This page is served over HTTPS and cannot reach a plain http:// address.', '本页面通过 HTTPS 提供，无法访问 http:// 的地址。') };
    }
    const typed = token.trim();
    const saved = editing ? candidates(editing) : [];
    const known = saved.some(b => (entry !== undefined ? b.entry === entry && samePlace(b.url, url) : b.url === url));
    const key = typed || editing?.token || '';
    if (!key || (!typed && !known)) {
      const probe = await probeWithoutToken(url);
      if (probe.status !== 'ok') return { level: 'error', text: via + probeText(probe) };
      return { level: 'warn', text: via + t(
        `A cc-remote host answers (${probe.ms} ms). The token was not checked: it is sent to a new address only once you enter it.`,
        `有 cc-remote 宿主应答（${probe.ms} ms）。令牌未验证：新地址要先填写令牌，才会向它发送令牌。`) };
    }
    const reply = await checkHost(url, key);
    if (reply.ok) return { level: 'ok', text: via + t(`Connected in ${ms()} ms`, `连接成功，${ms()} ms`) + (reply.name ? ` · ${reply.name}` : '') };
    return { level: 'error', text: via + connectError(reply.status, reply.cause) + t(` (${ms()} ms)`, `（${ms()} ms）`) };
  }

  async function submit(e: FormEvent | undefined, anyway = false) {
    e?.preventDefault();
    if (busy || (!editing && !safety.ack)) return;
    // Every address is on a level: the one the host is known by (the main one) is the first kept, or the one it already had.
    const list: HostAddr[] = [];
    for (const row of addrs) {
      const typed = (row.entry ?? row.url).trim();
      if (!typed && !row.label.trim()) continue;
      if (row.entry !== undefined) {
        if (!typed) { setError(t('Enter the address URL, such as https://example.com/ccr', '请输入地址获取 URL，例如 https://example.com/ccr')); return; }
        list.push({ ...row, label: row.label.trim(), entry: entryUrl(typed) });
        continue;
      }
      const address = normalizeHostUrl(row.url);
      if (!address) { setError(t('Enter the address, such as https://ccr.example.com', '请输入地址，例如 https://ccr.example.com')); return; }
      if (blockedHttp(address)) { setError(t(`${address} cannot be used: this page is served over HTTPS and cannot reach a plain http:// address. Use an https:// address (a domain name pointing at the private address, with a certificate), or the desktop or phone app.`, `无法使用 ${address}：本页面通过 HTTPS 提供，无法访问 http:// 的地址。请用 https:// 地址（让域名指向内网 IP 并配证书），或使用桌面端/手机端。`)); return; }
      list.push({ ...row, label: row.label.trim(), url: address, entry: undefined });
    }
    if (!list.length) { setError(t('Enter the host address, such as https://ccr.example.com', '请输入宿主地址，例如 https://ccr.example.com')); return; }
    const mainAt = Math.max(0, list.findIndex(a => a.id === MAIN_ID));
    const rows = list.map((a, i) => ({ ...a, id: i === mainAt ? MAIN_ID : a.id, main: i === mainAt }));
    if (!editing && !token.trim()) {
      setError(t('Enter the access token for this host.', '请填写此宿主的访问令牌。'));
      return;
    }
    const before = editing ? candidates(editing) : [];
    const placeOf = (a: HostAddr) => a.entry ?? a.url;
    if (imported && editing && !token.trim() && rows.some(a => !before.some(b => placeOf(b) === placeOf(a)))) {
      setError(t('Enter an access token before saving imported changes to the addresses.', '导入的连接地址有变化，请填写访问令牌后再保存。'));
      return;
    }
    const first = rows[mainAt];
    const sameAddress = !!editing && (first.entry ? editing.via === 'text' && first.entry === editing.entry : !editing.via && first.url === editing.url);
    // Only the name, colour, icon or the other addresses changed: nothing to check on the host, which may be offline.
    const quick = !!editing && !token.trim() && sameAddress;
    setBusy(true); setError(''); setUnchecked('');
    try {
      // An address found through a URL is looked up when it is new or changed; one left as it was keeps what it has
      // (away from home its entry may not answer now, and it is looked up again when it stops answering).
      const found = await resolveExtras(rows, before, !quick, !token.trim());
      if (typeof found === 'string') { setError(found); return; }
      // Checked when it is used: away from home it cannot answer now.
      const look = { alias: alias.trim() || undefined, tint: tint || undefined, emblem: emblem || undefined, addrs: storedAddrs(found), lan: undefined };
      if (editing && quick) {
        updateHost(editing.id, look); // reopens the page when it is the current host
        onDone();
        return;
      }
      const main = found[mainAt];
      const base = main.url;
      const taken = findHost(base, main.entry, editing?.id);
      if (taken && editing) { setError(t(`${shownName(taken)} is already on this page with that address`, `${shownName(taken)} 已经使用这个地址`)); return; }
      const key = token.trim() || editing?.token || '';
      const save = (record: Omit<HostEntry, 'id'>) => {
        if (editing) {
          updateHost(editing.id, { ...record, ...look }); // reopens the page when it is the current host
          onDone();
          return;
        }
        reopen(rememberHost({ ...record, ...(imported ? look : { addrs: look.addrs }) }).id);
      };
      const place = { url: base, token: key, entry: main.entry, via: main.entry ? 'text' as const : undefined };
      // Saved as typed, the host unreachable for now: its name and colour stay what they were (a new host reports
      // its own once it answers). Nothing goes out.
      if (anyway) { save(place); return; }
      // Any address that answers with the token will do (one of them may be a tunnel that is down), asked all at
      // once; the first in the list that answers gives the host's name. The token goes where saving sends it: a
      // typed one anywhere, the saved one to the main address and to addresses already saved for this host.
      const known = (a: HostAddr) => before.some(b => (a.entry ? b.entry === a.entry && samePlace(b.url, a.url) : b.url === a.url));
      const tried = found.filter(a => a.url && (a === main || !!token.trim() || known(a)));
      const replies = await Promise.all(tried.map(a => checkHost(a.url, key)));
      const reply = replies.find(r => r.ok);
      if (!reply?.ok) {
        const why = (a: HostAddr, r: (typeof replies)[number]) => (a.entry ? t(`found ${a.url}, `, `解析到 ${a.url}，`) : '') + (r.ok ? '' : connectError(r.status, r.cause));
        setError(tried.length === 1 ? why(tried[0], replies[0]) : tried.map((a, i) => t(`Address ${found.indexOf(a) + 1} (${a.label || a.entry || a.url}): `, `地址 ${found.indexOf(a) + 1}（${a.label || a.entry || a.url}）：`) + why(a, replies[i])).join('\n'));
        // Nowhere answered (a host that is off, a tunnel that is down): that may pass. An answer that refused (the
        // token, another device) would only fail again later.
        if (replies.every(r => !r.ok && r.unreachable)) setUnchecked(formKey);
        return;
      }
      save({ ...place, name: reply.name, color: reply.color, icon: reply.icon });
    } finally {
      setBusy(false);
    }
  }

  const ownColor = editing?.color || PALETTE[0];
  const editor = (
    <form onSubmit={e => void submit(e)} className="flex flex-col gap-4">
      {imported && <p role="status" className="text-ui-sm text-foreground-subtle">
        {t('Configuration filled in. Review it before connecting or saving.', '配置已填入。请核对后再连接或保存。')}
      </p>}
      <Field label={t('Host access token', '宿主访问令牌')}>
        <Input size="lg" type="password" value={token} onChange={e => setToken(e.target.value)}
          placeholder={editing ? t('Leave empty to keep the current token', '留空则保留原令牌') : t('The access token of that host', '该宿主的访问令牌')}
          autoComplete={editing ? 'new-password' : 'current-password'} required={!editing} autoFocus={!mobile && !editing} className={input} />
      </Field>

      {/* Not a Field: its label would make a click on the hint focus the first row. */}
      <div className="flex flex-col gap-1.5">
        <span className="text-ui-sm font-medium text-foreground-subtle">{t('Host addresses', '宿主地址')}</span>
        <HostAddressEditor rows={addrs} onChange={setAddrs} onTest={testRow} mobile={mobile} />
        <span className="text-ui-xs leading-5 text-foreground-subtlest">{t('One address is enough. Add more for the same host reached another way (home network, VPN, a tunnel): they are tried in this order, the first that answers is used, and a better one is taken only once it answers steadily. Each is either typed in (Direct) or an address URL that answers with the address as plain text, such as https://home.example.com:45678, for a tunnel whose port changes (it must allow this page, CORS; it is asked again when the address stops answering). Fix one on this device later on the connection screen or in Settings → Overview & updates; the lightning button tests an address as typed.', '一个地址就够了。同一台宿主还有其他访问方式（家里内网、VPN、隧道）时可以再添加：按这个顺序使用第一个能连上的地址，更靠前的地址要稳定应答后才会切换过去。每个地址可以「直连」，也可以是一个以纯文本返回地址（如 https://home.example.com:45678）的「文本地址」URL，用于端口会变化的隧道（必须允许本页面读取，即 CORS；地址连不上时会重新获取）。之后可在连接界面或 「设置 → 概览与更新」里在本设备上固定某个地址；闪电按钮可以测试填写的地址能否连上。')}</span>
      </div>

      {(editing || imported) && (
        <div className="flex flex-col gap-4 rounded-xl border border-border/70 p-4">
          <Field label={t('Name on this page', '在此页面显示的名称')}>
            <Input size="lg" value={alias} maxLength={40} onChange={e => setAlias(e.target.value)} placeholder={editing?.name || t("The host's own name", '宿主自己的名称')} className={input} />
          </Field>
          <div className="flex flex-col gap-1.5">
            <span className="text-ui-sm font-medium text-foreground-subtle">{t('Colour', '颜色')}</span>
            <ColorChoices value={tint} onChange={setTint} auto={ownColor}
              random={() => randomColor(loadHosts().hosts.filter(x => x.id !== editing?.id).map(shownColor), tint || editing?.color)} />
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-ui-sm font-medium text-foreground-subtle">{t('Icon', '图标')}</span>
            <IconChoices value={emblem} onChange={setEmblem} color={tint || ownColor} auto={editing?.icon || ''} mobile={mobile} />
          </div>
          <p className="text-ui-xs leading-5 text-foreground-subtlest">
            {t("Saved on this device only, over the name, colour and icon set on the host; leave them empty or at Host for the host's own.", '只保存在此设备，覆盖宿主上设置的名称、颜色和图标；名称留空、颜色和图标选「宿主」则使用宿主自己的设置。')}
          </p>
        </div>
      )}

      {!editing && safety.show && <SafetyNotice checked={safety.ack} onChange={safety.setAck} />}
      <ErrorText>{error}</ErrorText>
      {error && unchecked === formKey && (
        <div className="-mt-2 flex flex-col gap-1.5 text-ui-xs leading-5 text-foreground-subtlest">
          <span>{t('No address answered. If the host is only out of reach for now, save without connecting: it is used as entered and checked when it is next reached.', '所有地址都没有应答。如果宿主只是暂时连不上，可以不连接直接保存：按填写的内容保存，下次能连上时再验证。')}</span>
          <Button type="button" variant="outline" size="sm" className="w-fit" disabled={busy} onClick={() => void submit(undefined, true)}>
            {t('Save without connecting', '不连接，直接保存')}
          </Button>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="lg" onClick={onDone} disabled={busy}>{t('Cancel', '取消')}</Button>
        <Button type="submit" size="lg" disabled={busy || (!editing && !safety.ack)}>
          {busy && <Spinner className="size-3.5" />}
          {busy ? t('Connecting…', '连接中…') : editing ? t('Save', '保存') : t('Connect to host', '连接宿主')}
        </Button>
      </div>
      {!editing && !NATIVE && <AllowHint />}
    </form>
  );
  return (
    <Tabs value={tab} onValueChange={setTab} activationMode="manual" className="gap-4">
      <TabsList aria-label={t('Host settings', '宿主设置')} className={cn('self-start', mobile && 'group-data-horizontal/tabs:h-10')}>
        <TabsTrigger ref={editTab} value="edit" className="px-3">
          {editing ? t('Edit connection', '编辑连接') : t('Manual setup', '手动填写')}
        </TabsTrigger>
        <TabsTrigger value="transfer" disabled={busy} className="px-3">
          {editing ? t('Import / Export', '导入 / 导出') : t('Import configuration', '导入配置')}
        </TabsTrigger>
      </TabsList>
      <TabsContent value="edit" forceMount className="data-[state=inactive]:hidden">{editor}</TabsContent>
      <TabsContent value="transfer" className="space-y-5">
        <section className="space-y-3">
          {editing && <h3 className="text-ui-sm font-medium">{t('Import configuration', '导入配置')}</h3>}
          <HostConfigImport onImport={importConfig} />
        </section>
        {editing && <section className="space-y-3 border-t border-border/60 pt-4">
          <h3 className="text-ui-sm font-medium">{t('Export saved configuration', '导出已保存的配置')}</h3>
          <HostConfigExport host={editing} />
        </section>}
      </TabsContent>
    </Tabs>
  );
}
