import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listenChanged, listenDraft, listenExposed, listenHosts, listenImpact, listenPort } from '../src/features/settings/listenState.ts';

const host = (hosts, port = 8790) => ({
  editable: true, port, activePort: port, hosts, retained: [],
  addresses: [
    { interface: 'Ethernet', ip: '192.168.1.20', kind: 'lan' }, { interface: 'Ethernet', ip: '2001:db8::20', kind: 'public' },
    { interface: 'Tailscale', ip: '100.64.0.20', kind: 'vpn' },
  ],
});

test('saved hosts map to a mode and back; the port is the host\'s own', () => {
  for (const [hosts, mode] of [[['127.0.0.1'], 'local'], [['127.0.0.1', 'lan'], 'lan'], [['127.0.0.1', 'lan', '100.64.0.20'], 'pick'], [['0.0.0.0'], 'all4'], [['::'], 'all6']]) {
    const saved = host(hosts), draft = listenDraft(saved);
    assert.equal(draft.mode, mode);
    assert.equal(draft.port, '8790');
    assert.equal(listenChanged(draft, saved), false);
    assert.deepEqual(listenHosts(draft), hosts.filter(h => h !== '127.0.0.1'));
  }
});

test('ports outside 1-65535 are refused', () => {
  const at = port => listenPort({ port, mode: 'local', picked: [] });
  assert.equal(at('9000'), 9000);
  for (const bad of ['', '0', '65536', '80a']) assert.equal(at(bad), undefined);
});

test('wildcards, public and unknown addresses need a confirmation', () => {
  const saved = host(['127.0.0.1']);
  const pick = (...picked) => listenExposed({ port: '1', mode: 'pick', picked }, saved);
  assert.equal(pick('lan', '192.168.1.20', '100.64.0.20'), false);
  assert.equal(pick('2001:db8::20'), true);
  assert.equal(pick('203.0.113.9'), true);
  assert.equal(listenExposed({ port: '1', mode: 'all4', picked: [] }, saved), true);
});

test('the effect on the page\'s own connection', () => {
  const saved = host(['127.0.0.1', 'lan']), draft = listenDraft(saved);
  const lan = 'http://192.168.1.20:8790';
  assert.deepEqual(listenImpact(lan, draft, saved), { kind: 'same' });
  assert.deepEqual(listenImpact(lan, { ...draft, port: '9000' }, saved), { kind: 'moved', url: 'http://192.168.1.20:9000' });
  assert.deepEqual(listenImpact(lan, { ...draft, mode: 'local' }, saved), { kind: 'lost' });
  assert.deepEqual(listenImpact('http://localhost:8790', { ...draft, mode: 'local' }, saved), { kind: 'same' });
  assert.deepEqual(listenImpact('http://demo.lan:8790', { ...draft, mode: 'local' }, saved), { kind: 'lost' });
  assert.deepEqual(listenImpact('http://[2001:db8::20]:8790', { ...draft, mode: 'all4' }, saved), { kind: 'lost' });
  assert.deepEqual(listenImpact('http://[2001:db8::20]:8790', { ...draft, mode: 'all6' }, saved), { kind: 'same' });
  assert.deepEqual(listenImpact('https://ccr.example.com', { ...draft, port: '9000' }, saved), { kind: 'relayed' });
  assert.deepEqual(listenImpact('https://ccr.example.com', { ...draft, mode: 'local' }, saved), { kind: 'same' });
});
