// A native client: several hosts, http addresses allowed. ?phone=shell or ?phone=host: one of a phone's pages.
const phone = new URL(import.meta.url).searchParams.get('phone');
export const MOBILE = !!phone, NATIVE = true, MOBILE_HOST = phone === 'host';
