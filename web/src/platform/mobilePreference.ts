import { useState, useEffect } from 'react';
import { hostKey } from '@/lib/hosts';
import { MOBILE_HOST } from './runtime';

/** Small view preferences only. Credentials and action payloads never enter this store. */
export function useMobilePreference<T extends string | number | boolean>(name: string, initial: T, valid: (value: unknown) => value is T) {
  const key = hostKey(`cc-mobile-view-${name}`);
  const [value, setValue] = useState<T>(() => {
    if (MOBILE_HOST) try { const saved: unknown = JSON.parse(localStorage.getItem(key) || 'null'); if (valid(saved)) return saved; } catch { /* default */ }
    return initial;
  });
  useEffect(() => { if (MOBILE_HOST) try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* unavailable */ } }, [key, value]);
  return [value, setValue] as const;
}
