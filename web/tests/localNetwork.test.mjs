// Which addresses Android 17 counts as the local network (the app needs ACCESS_LOCAL_NETWORK to reach them).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isLocalNetworkHost } from '../src/domain/localNetwork.ts';

test('private, link-local and mDNS addresses are on the local network', () => {
  for (const url of ['http://192.168.2.30:8787', 'http://10.0.0.5', 'http://172.16.0.1', 'http://172.31.255.1', 'http://169.254.1.2',
    'http://[fd00::1]:8787', 'http://[fe80::1]', 'http://nas.local:8787', 'http://router.lan', 'http://desktop:8787', 'http://pc.home.arpa']) {
    assert.equal(isLocalNetworkHost(url), true, url);
  }
});

test('public addresses, this device and nonsense are not', () => {
  for (const url of ['https://home.example.com:45678', 'http://172.32.0.1', 'http://8.8.8.8', 'http://100.64.0.1',
    'http://localhost:8787', 'http://[2001:db8::1]', 'nonsense', 'http://999.1.1.1']) {
    assert.equal(isLocalNetworkHost(url), false, url);
  }
});
