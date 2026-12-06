import { isTauri } from '@tauri-apps/api/core';

/** Mobile builds use native transport without desktop windows or local Core. */
export const MOBILE = import.meta.env?.MODE === 'mobile';
export const NATIVE = MOBILE || (typeof window !== 'undefined' && isTauri());
export const MOBILE_HOST = MOBILE && new URLSearchParams(location.search).has('mobile-host');
