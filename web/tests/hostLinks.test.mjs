import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isNetworkLocalHost } from '../src/domain/hostLinks.ts';

test('network-local hosts are told from public ones', () => {
  for (const h of ['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '10.1.2.3', '172.16.0.1', '172.31.255.1', '192.168.1.5', '169.254.1.1', '100.100.1.1', 'devbox', 'nas.local', 'router.lan', 'svc.internal', '[fd12::1]']) {
    assert.equal(isNetworkLocalHost(h), true, h);
  }
  for (const h of ['example.com', '8.8.8.8', '172.32.0.1', '100.128.0.1', '192.169.0.1', 'github.com', '']) {
    assert.equal(isNetworkLocalHost(h), false, h);
  }
});
