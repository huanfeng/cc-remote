// The host's engines on one page, a tab each: whether pages offer it, then its
// defaults. One that is not installed keeps only the line saying so.
import { useState } from 'react';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/components/lib/utils';
import { useBackend } from '@/backend/backend';
import type { Provider } from '@/backend/types';
import { hostProviders, providerAvailable, providerName, shownProviders } from '@/domain/providers';
import { ErrorText, errorMessage } from '@/features/dialogs/common';
import { GroupCard, Row } from '@/features/dialogs/SurfaceShell';
import { ProviderIcon } from '@/features/session/ProviderIcon';
import { t } from '@/lib/i18n';
import { hasFeature, useApp } from '@/store/app';
import { DefaultsSection } from './DefaultsSection';
import { SectionHeader, useGuard } from './parts';

/** The tab last looked at, until the page is reloaded. */
let last: Provider | undefined;

const nameOf = (p: Provider) => (p === 'claude' ? 'Claude Code' : providerName(p));

export function EnginesSection({ mobile, initial }: { mobile: boolean; initial?: string }) {
  const info = useApp(s => s.info);
  const guard = useGuard();
  const all = hostProviders(info);
  const shown = shownProviders(info);
  const [picked, setPicked] = useState<Provider | undefined>(() => all.find(p => p === initial) ?? last);
  const provider = picked && all.includes(picked) ? picked : shown[0];
  const choose = (p: Provider) => guard(() => { last = p; setPicked(p); });

  return (
    <div>
      {!mobile && <SectionHeader title={t('Engines', '引擎')} description={t('Which engines this host offers, and what their new sessions start with.', '此宿主提供哪些引擎，以及新会话使用的默认值。')} />}
      {all.length > 1 && (
        <Tabs value={provider} onValueChange={v => choose(v as Provider)} className="mb-4">
          <TabsList className={cn(mobile && 'w-full')}>
            {all.map(p => (
              <TabsTrigger key={p} value={p} className={cn(!shown.includes(p) && p !== provider && 'opacity-60')}>
                <span aria-hidden className="inline-flex"><ProviderIcon provider={p} /></span>{nameOf(p)}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      )}
      <Visibility key={provider} provider={provider} />
      {providerAvailable(info, provider) && <div className="mt-6"><DefaultsSection key={provider} mobile={mobile} provider={provider} /></div>}
    </div>
  );
}

function Visibility({ provider }: { provider: Provider }) {
  const backend = useBackend();
  const info = useApp(s => s.info);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const name = nameOf(provider);
  if (!providerAvailable(info, provider)) return (
    <GroupCard><Row label={t(`${name} is not installed`, `未安装 ${name}`)}
      description={t('It is left out when you create a session. Install it on the host, then reload this page.', '新建会话时已自动隐藏。在宿主上安装后，刷新页面即可使用。')} /></GroupCard>
  );
  const hidden = !!info?.hiddenEngines?.includes(provider);
  const supported = hasFeature(info, 'engine-visibility');
  const shown = shownProviders(info);
  // Something has to be left to create sessions with.
  const only = !hidden && shown.length === 1;
  const change = async (on: boolean) => {
    setBusy(true); setError('');
    try {
      const hiddenEngines = await backend.setEngineHidden(provider, !on);
      const app = useApp.getState();
      if (app.info) app.setInfo({ ...app.info, hiddenEngines });
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  };
  return (
    <>
      <GroupCard>
        <Row inline label={t(`Show ${name}`, `显示 ${name}`)}
          description={!supported ? t('Upgrade this host to hide engines you do not use.', '升级此宿主后，可隐藏不使用的引擎。')
            : only ? t('The only engine shown, so it cannot be hidden.', '这是唯一显示的引擎，不能隐藏。')
              : t('When off, it is left out of new sessions, native history and suppliers on every device. Existing sessions keep working.', '关闭后，所有设备的新建会话、原生历史和供应商中都不再显示。已有会话不受影响。')}
          control={supported && <Switch checked={!hidden} disabled={busy || only} onCheckedChange={on => void change(on)} aria-label={t(`Show ${name}`, `显示 ${name}`)} />} />
      </GroupCard>
      {error && <div className="mt-2"><ErrorText>{error}</ErrorText></div>}
    </>
  );
}
