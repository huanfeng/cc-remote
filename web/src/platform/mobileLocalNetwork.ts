// Android 17 cuts an app that targets it off the local network until the user allows it (ACCESS_LOCAL_NETWORK):
// a host at 192.168.x.x then never answers, while a browser on the same phone reaches it. A host page on a LAN
// address checks the permission as it opens, asks for it while the system still can ask, and otherwise says
// why the host does not answer, with a way to switch it on in the app's settings.
import { create } from 'zustand';
import { isLocalNetworkHost } from '@/domain/localNetwork';
import { connLog } from '@/lib/connectionLog';
import { t } from '@/lib/i18n';
import { mobileBridge, type LocalNetworkPermission } from './mobileBridge';
import { MOBILE } from './runtime';

/** blocked: the address is on the local network and the app may not reach it. */
export const useLocalNetwork = create<{ blocked: boolean; state?: LocalNetworkPermission['state'] }>(() => ({ blocked: false }));

let address = '';

function apply(permission: LocalNetworkPermission) {
  const blocked = permission.required && !permission.allowed;
  const was = useLocalNetwork.getState().blocked;
  useLocalNetwork.setState({ blocked, state: permission.state });
  return blocked !== was;
}

/** Checks the permission for a page working with url; asks for it once, when the system can still ask.
 * Resolves true when the app may reach the local network now and could not a moment ago. */
export async function ensureLocalNetwork(url: string, ask = true): Promise<boolean> {
  const bridge = mobileBridge();
  if (!MOBILE || !bridge?.localNetwork || !isLocalNetworkHost(url)) return false;
  address = url;
  let permission: LocalNetworkPermission;
  try { permission = await bridge.localNetwork(false); } catch { return false; }
  if (!permission.required) return false;
  if (permission.allowed) {
    const changed = apply(permission);
    if (changed) connLog(t('Local network access allowed', '已获得局域网访问权限'), 'ok');
    return changed;
  }
  apply(permission);
  connLog(t(`Android has not allowed this app on the local network: ${url} cannot be reached until it does`, `系统未允许本应用访问局域网：在允许之前，${url} 会一直连接超时`), 'error');
  if (!ask || permission.state !== 'prompt') return false;
  return requestLocalNetwork();
}

/** Asks for the permission (or, once refused for good, opens the app's settings). True when it is allowed now. */
export async function requestLocalNetwork(): Promise<boolean> {
  const bridge = mobileBridge();
  if (!bridge?.localNetwork) return false;
  connLog(t('Asking Android for local network access', '向系统申请局域网访问权限'));
  try {
    const permission = await bridge.localNetwork(true);
    apply(permission);
    connLog(permission.allowed ? t('Local network access allowed', '已获得局域网访问权限') : t('Local network access not allowed', '未获得局域网访问权限'), permission.allowed ? 'ok' : 'error');
    return permission.allowed;
  } catch (error) {
    connLog(t(`Could not ask for local network access: ${error}`, `无法申请局域网访问权限：${error}`), 'error');
    return false;
  }
}

/** Back from the app's settings, the permission may have changed: checks again without asking. */
export function recheckLocalNetwork(): Promise<boolean> {
  return address ? ensureLocalNetwork(address, false) : Promise.resolve(false);
}
