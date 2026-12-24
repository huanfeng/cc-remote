// The host's start configuration, read by each section that shows part of it.
import { useEffect, useState } from 'react';
import { useBackend } from '@/backend/backend';
import type { HostSettings } from '@/backend/types';
import { errorMessage } from '@/features/dialogs/common';

/** settings: undefined while loading or after an error, null when the host is too old to have them. */
export function useHostSettings() {
  const backend = useBackend();
  const [settings, setSettings] = useState<HostSettings | null>();
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    backend.hostSettings().then(v => { if (live) setSettings(v ?? null); }, e => { if (live) setError(errorMessage(e)); });
    return () => { live = false; };
  }, [backend]);
  return { settings, setSettings, error };
}
