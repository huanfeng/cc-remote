import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  FAIL_LIMIT, MAIN_ID, UPGRADE_OK, addedUrls, candidates, decide, livePin, makePin, moved, newState, parsePin, ranked, record, standing, storedAddrs, upgradeHold,
} from '../src/domain/hostRoute.ts';

const host = { url: 'https://tunnel.example.com' };
const home = { id: 'home', label: '家里', url: 'https://home.example.com' };
const vpn = { id: 'vpn', label: 'VPN', url: 'http://10.8.0.2:8787' };
const list = candidates({ ...host, addrs: [home, vpn, { id: 'main', main: true, url: '' }] });
const ok = (state, id, n = 1, now = 0) => { for (let i = 0; i < n; i++) state = record(state, id, { status: 'ok', ms: 20 }, now); return state; };
const miss = (state, id, n = 1, now = 0) => { for (let i = 0; i < n; i++) state = record(state, id, { status: 'down' }, now); return state; };

test('a host saved with only a home-network address ranks it before the main one', () => {
  const old = candidates({ ...host, lan: 'https://lan.example.com' });
  assert.deepEqual(old.map(a => a.url), ['https://lan.example.com', host.url]);
  assert.equal(old[1].main, true);
  assert.deepEqual(candidates(host).map(a => a.id), [MAIN_ID]);
});

test('the main address follows the host url and sits where the user put it', () => {
  assert.deepEqual(list.map(a => a.id), ['home', 'vpn', MAIN_ID]);
  assert.equal(list[2].url, host.url);
  const moved = candidates({ url: 'https://tunnel.example.com:9000', addrs: [{ id: 'main', main: true, url: '' }, home] });
  assert.deepEqual(moved.map(a => a.url), ['https://tunnel.example.com:9000', home.url]);
});

test('an address typed twice, or the main one typed as an extra, is not listed twice', () => {
  assert.equal(candidates({ ...host, addrs: [home, { id: 'x', url: home.url }] }).filter(a => a.url === home.url).length, 1);
  const same = candidates({ ...host, addrs: [{ id: 'x', url: host.url }, home] });
  assert.deepEqual(same.map(a => [a.id, a.main]), [[MAIN_ID, true], ['home', false]]);
});

test('storedAddrs keeps a lone main address as nothing and the main one by position', () => {
  assert.equal(storedAddrs(candidates(host)), undefined);
  assert.deepEqual(storedAddrs(list)?.map(a => a.id), ['home', 'vpn', MAIN_ID]);
  assert.deepEqual(candidates({ ...host, addrs: storedAddrs(list) }), list);
});

test('addedUrls names the addresses a saved token would newly reach', () => {
  const before = candidates({ ...host, addrs: [home, { id: 'main', main: true, url: '' }] });
  assert.deepEqual(addedUrls(before, list), [vpn.url]);
  assert.deepEqual(addedUrls(list, before), []);
});

test('nothing is decided before anything is known', () => {
  assert.equal(decide({ list, current: MAIN_ID, state: newState(), now: 0 }), undefined);
});

test('one missed answer does not leave the current address; FAIL_LIMIT in a row does', () => {
  // The current address worked on this page (one that never did: see below).
  let state = ok(ok(newState(), MAIN_ID), 'home', 1);
  state = miss(state, MAIN_ID, FAIL_LIMIT - 1);
  assert.equal(decide({ list, current: MAIN_ID, state, now: 0 }), undefined);
  state = miss(state, MAIN_ID, 1);
  assert.deepEqual(decide({ list, current: MAIN_ID, state, now: 0 }), { to: 'home', reason: 'down' });
});

test('with nothing else answering, a failed address is kept', () => {
  const state = miss(newState(), MAIN_ID, 5);
  assert.equal(decide({ list, current: MAIN_ID, state, now: 0 }), undefined);
});

test('a better address is taken only after UPGRADE_OK answers in a row', () => {
  let state = ok(newState(), MAIN_ID);
  state = ok(state, 'home', UPGRADE_OK - 1);
  assert.equal(decide({ list, current: MAIN_ID, state, now: 0 }), undefined);
  state = ok(state, 'home');
  assert.deepEqual(decide({ list, current: MAIN_ID, state, now: 0 }), { to: 'home', reason: 'better' });
  // One miss resets the count.
  state = miss(state, 'home');
  state = ok(state, 'home', UPGRADE_OK - 1);
  assert.equal(decide({ list, current: MAIN_ID, state, now: 0 }), undefined);
});

test('a working address is not left for a lower one, and the best of those answering is chosen', () => {
  const state = ok(ok(miss(newState(), 'home', FAIL_LIMIT), 'vpn'), MAIN_ID);
  assert.equal(decide({ list, current: 'vpn', state, now: 0 }), undefined);
  assert.deepEqual(decide({ list, current: 'home', state, now: 0 }), { to: 'vpn', reason: 'down' });
});

test('a flapping VPN holds the page where it is for longer after each move', () => {
  const vpnFirst = candidates({ ...host, addrs: [vpn, { id: 'main', main: true, url: '' }] });
  let state = newState();
  for (let i = 0; i < 3; i++) state = moved(state, i * 60_000);
  assert.equal(upgradeHold(state.moves, 180_000), 120_000);
  state = ok(ok(state, 'vpn', UPGRADE_OK, 200_000), MAIN_ID, 1, 200_000);
  assert.equal(decide({ list: vpnFirst, current: MAIN_ID, state, now: 200_000 }), undefined, 'inside the hold');
  assert.deepEqual(decide({ list: vpnFirst, current: MAIN_ID, state, now: 120_000 + 120_000 }), { to: 'vpn', reason: 'better' });
  // Moves older than the window no longer count; a failed current address still moves at once.
  assert.equal(upgradeHold(state.moves, 10 * 60_000 + 200_000), 0);
  state = miss(ok(newState(), 'vpn'), MAIN_ID, FAIL_LIMIT);
  state = moved(moved(moved(state, 1), 2), 3);
  assert.deepEqual(decide({ list: vpnFirst, current: MAIN_ID, state, now: 4 }), { to: 'vpn', reason: 'down' });
});

test('a host that answers with another token, or cannot prove itself, is never chosen', () => {
  for (const status of ['mismatch', 'old']) {
    const state = record(ok(newState(), MAIN_ID, 1), 'home', { status }, 0);
    assert.equal(standing(state.health.home), 'down');
    assert.equal(decide({ list, current: MAIN_ID, state, now: 0 }), undefined);
  }
});

test('a forced address is used whatever answers, and never left', () => {
  const pin = makePin('vpn', true, 'forever', 0);
  const state = ok(miss(newState(), 'vpn', 9), MAIN_ID, 9);
  assert.deepEqual(decide({ list, current: MAIN_ID, state, pin, now: 1 }), { to: 'vpn', reason: 'pinned' });
  assert.equal(decide({ list, current: 'vpn', state, pin, now: 1 }), undefined);
});

test('a preferred address goes first at once when it answers, and is given up when it does not', () => {
  const pin = makePin(MAIN_ID, false, 'forever', 0);
  let state = ok(ok(newState(), 'home'), MAIN_ID);
  assert.deepEqual(decide({ list, current: 'home', state, pin, now: 1 }), { to: MAIN_ID, reason: 'pinned' });
  state = miss(newState(), MAIN_ID, FAIL_LIMIT);
  state = ok(state, 'home');
  assert.deepEqual(decide({ list, current: MAIN_ID, state, pin, now: 1 }), { to: 'home', reason: 'down' });
  assert.deepEqual(ranked(list, pin).map(a => a.id), [MAIN_ID, 'home', 'vpn']);
});

test('a pin lapses with its time, names only addresses that exist, and round-trips', () => {
  const hour = makePin('vpn', true, 'hour', 1000);
  assert.ok(livePin(hour, list, 1000 + 3_599_000));
  assert.equal(livePin(hour, list, 1000 + 3_600_000), undefined);
  assert.equal(livePin(makePin('gone', true, 'forever', 0), list, 0), undefined);
  assert.equal(livePin(undefined, list, 0), undefined);
  for (const pin of [hour, makePin('home', false, 'network', 0), makePin('home', false, 'forever', 0)]) assert.deepEqual(parsePin(JSON.stringify(pin)), pin);
  assert.equal(parsePin('not json'), undefined);
  assert.equal(parsePin('{"force":true}'), undefined);
});

test('an address found through a text entry keeps its entry, the main one takes the host\'s', () => {
  const found = { id: 'tun', label: '隧道', url: 'https://tun.example.com:45678', entry: 'https://example.com/tun.txt' };
  const all = candidates({ ...host, entry: 'https://example.com/main.txt', addrs: [found, home, { id: 'main', main: true, url: '' }] });
  assert.deepEqual(all.map(a => a.entry), ['https://example.com/tun.txt', undefined, 'https://example.com/main.txt']);
  assert.deepEqual(storedAddrs(all)?.map(a => [a.id, a.entry]), [['tun', 'https://example.com/tun.txt'], ['home', undefined], [MAIN_ID, undefined]]);
});

test('an address that has not answered once on this page is left at its first miss for a higher one that answers', () => {
  // At home, the page opens on the tunnel used last time, which the home network cannot reach.
  let state = ok(miss(newState(), MAIN_ID), 'home');
  assert.deepEqual(decide({ list, current: MAIN_ID, state, now: 0 }), { to: 'home', reason: 'better' });
  // Even while the page has been moving: it never worked here.
  for (let i = 1; i <= 4; i++) state = moved(state, i);
  assert.deepEqual(decide({ list, current: MAIN_ID, state, now: 5 }), { to: 'home', reason: 'better' });
  // An address that did answer on this page keeps the usual rules: one miss is a blip.
  const worked = ok(miss(ok(newState(), MAIN_ID), MAIN_ID), 'home');
  assert.equal(decide({ list, current: MAIN_ID, state: worked, now: 0 }), undefined);
  // Nothing better answering, or only a lower one: the usual rules too.
  assert.equal(decide({ list, current: 'vpn', state: ok(miss(newState(), 'vpn'), MAIN_ID), now: 0 }), undefined);
});
