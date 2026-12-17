import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';
import { transpileModule, ModuleKind, JsxEmit } from 'typescript';
import * as jsx from 'react/jsx-runtime';
import * as hostConfig from '../src/domain/hostConnectionConfig.ts';
import * as hostRoute from '../src/domain/hostRoute.ts';

const source = readFileSync(new URL('../src/features/standalone/HostForm.tsx', import.meta.url), 'utf8');
const { outputText } = transpileModule(source, { compilerOptions: { module: ModuleKind.CommonJS, jsx: JsxEmit.ReactJSX } });
const existing = { id: 'saved-host', url: 'https://old.example.com', token: 'saved-test-token', name: 'My host' };

// Exercise the real form and its event handlers with isolated hook state and host I/O.
function formHarness({ editing = existing, ack = false, reachable = true, entries = {} } = {}) {
  const states = [], calls = [];
  let cursor = 0;
  const modules = {
    react: { useRef: current => ({ current }), useState(initial) {
      const index = cursor++;
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
      return [states[index], value => { states[index] = value; }];
    } },
    'react/jsx-runtime': jsx,
    '@/components/ui/button': { Button: 'button' },
    '@/components/ui/input': { Input: 'input' },
    '@/components/ui/spinner': { Spinner: 'spinner' },
    '@/components/ui/tabs': { Tabs: 'tabs', TabsContent: 'tab-panel', TabsList: 'tab-list', TabsTrigger: 'tab' },
    '@/components/lib/utils': { cn: () => '' },
    '@/domain/hostConnectionConfig': hostConfig,
    '@/domain/hostRoute': hostRoute,
    './HostAddressEditor': { HostAddressEditor: 'address-editor', newAddrId: () => 'new-id' },
    '@/lib/hosts': {
      PALETTE: ['#123456'], blockedHttp: () => false,
      normalizeHostUrl: value => { try { return new URL(value).origin; } catch { return ''; } },
      checkHost: async (url, token) => { calls.push(['check', url, token]); const up = typeof reachable === 'function' ? reachable(url, token) : reachable;
        // false: nothing answers; 'refused': the host answers 401 (another token).
        return up === true ? { ok: true, status: 200, name: 'My host' } : up === 'refused' ? { ok: false, status: 401 } : { ok: false, status: 0, unreachable: true }; },
      connectError: () => 'Host is unreachable', findHost: () => undefined,
      loadHosts: () => ({ hosts: [existing] }), randomColor: () => '#123456',
      rememberHost: record => { calls.push(['remember', structuredClone(record)]); return { ...record, id: 'new-host' }; },
      reopen: id => calls.push(['reopen', id]), samePlace: (a, b) => new URL(a).hostname === new URL(b).hostname, resolveEntry: async entry => { calls.push(['resolve', entry]); if (entry in entries) return entries[entry]; throw new Error('Unexpected entry lookup'); },
      shownColor: () => '#123456', shownName: host => host.name,
      probeWithoutToken: async url => { calls.push(['probe', url]); return { status: 'ok', ms: 7 }; },
      probeText: probe => probe.status,
      updateHost: (id, change) => calls.push(['update', id, structuredClone(change)]),
    },
    '@/lib/i18n': { t: en => en },
    '@/features/dialogs/SurfaceShell': { SurfaceShell: 'dialog', TOUCH: '' },
    '@/features/dialogs/common': { ErrorText: 'error-text' },
    '@/features/auth/SafetyNotice': { SafetyNotice: 'safety-notice', useSafetyAck: () => ({ ack, show: !ack, setAck() {} }) },
    './parts': { AllowHint: 'allow-hint', ColorChoices: 'colors', IconChoices: 'icons' },
    './HostFormTransfer': { HostConfigImport: 'host-config-import', HostConfigExport: 'host-config-export' },
    '@/platform/runtime': { NATIVE: false },
  };
  const exports = {};
  runInNewContext(outputText, { exports, require: name => {
    assert.ok(name in modules, `Unexpected form dependency: ${name}`);
    return modules[name];
  }, location: new URL('https://frontend.example.com/') });
  const entry = exports.HostFormDialog({ open: true, editing, mobile: false, onOpenChange: () => calls.push(['done']) });
  function render() {
    const component = entry.props.children;
    assert.ok(component, 'Connection form is not open');
    cursor = 0;
    return component.type(component.props);
  }
  function find(node, predicate) {
    if (!node || typeof node !== 'object') return undefined;
    if (predicate(node)) return node;
    for (const child of [node.props?.children].flat(Infinity)) {
      const match = find(child, predicate);
      if (match) return match;
    }
  }
  return {
    calls, render,
    tab: () => render().props.value,
    selectTab: value => render().props.onValueChange(value),
    addresses: () => find(render(), node => node.type === 'address-editor')?.props,
    exportHost: () => find(render(), node => node.type === 'host-config-export')?.props.host,
    save: () => find(render(), node => node.type === 'button' && node.props.type === 'submit'),
    saveAnyway: () => find(render(), node => node.type === 'button' && [node.props.children].flat().includes('Save without connecting')),
    notice: () => find(render(), node => node.type === 'safety-notice'),
    error: () => find(render(), node => node.type === 'error-text')?.props.children,
    import(config) {
      render().props.onValueChange('transfer');
      find(render(), node => node.type === 'host-config-import').props.onImport(config);
    },
    /** Types an address into the main row, the one the host is known by. */
    address(url) {
      const editor = find(render(), node => node.type === 'address-editor').props;
      editor.onChange(editor.rows.map(row => (row.main ? { ...row, url, entry: undefined } : row)));
    },
    input(placeholder, value) {
      const input = find(render(), node => node.type === 'input' && node.props.placeholder === placeholder);
      assert.ok(input, `Missing input: ${placeholder}`);
      input.props.onChange({ target: { value } });
    },
    async submit() {
      find(render(), node => node.type === 'form').props.onSubmit({ preventDefault() {} });
      await setImmediate();
    },
  };
}

test('editing an existing host enables Save even when the first-use acknowledgment is absent', () => {
  const form = formHarness();
  assert.equal(form.notice(), undefined);
  assert.equal(form.save().props.disabled, false);
});

test('changing an unreachable host address checks the new address and preserves its ID and token', async () => {
  const form = formHarness();
  form.address('https://new.example.com');
  await form.submit();
  assert.deepEqual(form.calls[0], ['check', 'https://new.example.com', existing.token]);
  const update = form.calls.find(call => call[0] === 'update');
  assert.equal(update?.[1], existing.id);
  assert.equal(update?.[2].url, 'https://new.example.com');
  assert.equal(update?.[2].token, existing.token);
  assert.ok(form.calls.some(call => call[0] === 'done'));
});

test('an unsuccessful new connection shows its error and leaves the saved host unchanged', async () => {
  const form = formHarness({ reachable: false });
  form.address('https://new.example.com');
  await form.submit();
  assert.deepEqual(form.calls, [['check', 'https://new.example.com', existing.token]]);
  assert.equal(form.error(), 'Host is unreachable');
  assert.equal(form.save().props.disabled, false);
});

test('editing a local display name still saves while the host is offline', async () => {
  const form = formHarness({ reachable: false });
  form.input(existing.name, 'New display name');
  await form.submit();
  assert.equal(form.calls[0]?.[0], 'update');
  assert.equal(form.calls[0]?.[2].alias, 'New display name');
  assert.ok(!form.calls.some(call => call[0] === 'check'));
});

test('existing host tabs preserve pending edits and export the saved connection', async () => {
  const form = formHarness();
  assert.equal(form.tab(), 'edit');
  form.input(existing.name, 'Unsaved name');
  form.selectTab('transfer');
  assert.equal(form.exportHost(), existing);
  form.selectTab('edit');
  await form.submit();
  assert.equal(form.calls[0]?.[2].alias, 'Unsaved name');
});

test('adding a host still requires the visible first-use acknowledgment', async () => {
  const form = formHarness({ editing: null });
  form.address('https://new.example.com');
  form.input('The access token of that host', 'new-test-token');
  assert.ok(form.notice());
  assert.equal(form.save().props.disabled, true);
  await form.submit();
  assert.deepEqual(form.calls, []);
});

test('adding a host after acknowledging still checks and opens it', async () => {
  const form = formHarness({ editing: null, ack: true });
  form.address('https://new.example.com');
  form.input('The access token of that host', 'new-test-token');
  assert.equal(form.save().props.disabled, false);
  await form.submit();
  assert.deepEqual(form.calls[0], ['check', 'https://new.example.com', 'new-test-token']);
  assert.ok(form.calls.some(call => call[0] === 'remember'));
  assert.ok(form.calls.some(call => call[0] === 'reopen'));
});

test('import fills the form without connecting and saves only after a token is entered', async () => {
  const form = formHarness({ editing: null, ack: true });
  assert.equal(form.tab(), 'edit');
  assert.equal(form.exportHost(), undefined);
  form.import({ via: 'direct', url: 'https://new.example.com', alias: '办公室', tint: '#293c2e' });
  assert.equal(form.tab(), 'edit');
  assert.deepEqual(form.calls, []);
  await form.submit();
  assert.deepEqual(form.calls, []);
  assert.match(form.error(), /Enter the access token/);
  form.input('The access token of that host', 'new-test-token');
  await form.submit();
  assert.deepEqual(form.calls[0], ['check', 'https://new.example.com', 'new-test-token']);
  assert.equal(form.calls.find(call => call[0] === 'remember')?.[1].alias, '办公室');
});

test('tokenless imports cannot forward a saved token to a changed host or LAN address', async () => {
  for (const change of [
    { url: 'https://new.example.com' },
    { via: 'text', url: 'https://new.example.com/resolve' },
    { lan: 'https://new.example.com' },
  ]) {
    const form = formHarness();
    form.import({ via: 'direct', url: existing.url, ...change });
    assert.deepEqual(form.calls, []);
    await form.submit();
    assert.deepEqual(form.calls, []);
    assert.match(form.error(), /Enter an access token/);
  }
});

test('editing with a tokenless import can update a name on the same host', async () => {
  const form = formHarness();
  form.import({ via: 'direct', url: existing.url, alias: 'Office' });
  assert.equal(form.tab(), 'edit');
  await form.submit();
  assert.equal(form.calls[0]?.[0], 'update');
  assert.equal(form.calls[0]?.[2].alias, 'Office');
  assert.equal(Object.hasOwn(form.calls[0]?.[2], 'token'), false);
});

test('addresses are listed in the order set, the main one by position, and saved without the old lan field', async () => {
  const form = formHarness();
  const rows = form.addresses().rows;
  assert.deepEqual(rows.map(row => [row.main, row.url]), [[true, existing.url]]);
  form.addresses().onChange([{ id: 'v', label: ' VPN ', url: 'http://10.8.0.2:8787', main: false }, ...rows]);
  form.addresses().onChange([...form.addresses().rows, { id: 'blank', label: '', url: '', main: false }]);
  await form.submit();
  const update = form.calls.find(call => call[0] === 'update');
  assert.deepEqual(update?.[2].addrs, [{ id: 'v', url: 'http://10.8.0.2:8787', label: 'VPN' }, { id: 'main', main: true, url: '' }]);
  assert.equal(Object.hasOwn(update[2], 'lan'), true);
  assert.equal(update[2].lan, undefined);
});

test('an address that is not an address is refused before anything is checked', async () => {
  const form = formHarness();
  form.addresses().onChange([{ id: 'x', label: 'Home', url: 'not a url', main: false }, ...form.addresses().rows]);
  await form.submit();
  assert.deepEqual(form.calls, []);
  assert.match(form.error(), /Enter the address/);
});

test('an imported list of addresses fills the editor, and a new one needs the token again', async () => {
  const form = formHarness();
  form.import({ via: 'direct', url: existing.url, addrs: [{ url: 'https://new.example.com', label: 'Home' }, { main: true }] });
  assert.deepEqual(form.addresses().rows.map(row => [row.id, row.label, row.main]), [['new-id', 'Home', false], ['main', '', true]]);
  await form.submit();
  assert.deepEqual(form.calls, []);
  assert.match(form.error(), /Enter an access token/);
  // Reordering or renaming addresses already saved sends the token nowhere new.
  const same = formHarness({ editing: { ...existing, addrs: [{ id: 'h', url: 'https://home.example.com' }, { id: 'main', main: true, url: '' }] } });
  same.import({ via: 'direct', url: existing.url, addrs: [{ main: true }, { url: 'https://home.example.com', label: 'Home' }] });
  await same.submit();
  assert.equal(same.calls[0]?.[0], 'update');
  assert.deepEqual(same.calls[0][2].addrs.map(a => a.main ? 'main' : a.url), ['main', 'https://home.example.com']);
});

test('every address is on one level: the first kept becomes the main one, each is direct or found through an entry', async () => {
  const entries = { 'https://example.com/home.txt': 'https://home.example.com:45678' };
  const form = formHarness({ editing: null, ack: true, entries });
  form.input('The access token of that host', 'new-test-token');
  const editor = form.addresses();
  assert.deepEqual([...editor.rows.map(row => [row.id, row.main])], [['main', true]]);
  // The first row is left empty and removed from the list on save; the entry row after it carries the host.
  editor.onChange([...editor.rows, { id: 'tun', label: ' Home ', url: '', entry: 'https://example.com/home.txt', main: false }, { id: 'v', label: '', url: 'https://vpn.example.com', main: false }]);
  await form.submit();
  assert.deepEqual(form.calls.slice(0, 2), [['resolve', 'https://example.com/home.txt'], ['check', 'https://home.example.com:45678', 'new-test-token']]);
  const saved = form.calls.find(call => call[0] === 'remember')[1];
  assert.deepEqual([saved.url, saved.entry, saved.via], ['https://home.example.com:45678', 'https://example.com/home.txt', 'text']);
  assert.equal(JSON.stringify(saved.addrs), JSON.stringify([
    { id: 'main', main: true, url: '', label: 'Home' }, { id: 'v', url: 'https://vpn.example.com' },
  ]));
});

test('an address left as it was is not looked up again when only its name changes', async () => {
  const saved = { ...existing, entry: 'https://example.com/main.txt', via: 'text', addrs: [{ id: 'main', main: true, url: '' }, { id: 't', url: 'https://t.example.com:1', entry: 'https://example.com/t.txt' }] };
  const form = formHarness({ editing: saved });
  form.input(existing.name, 'Renamed');
  await form.submit();
  assert.ok(!form.calls.some(call => call[0] === 'resolve' || call[0] === 'check'));
  assert.deepEqual([...form.calls.find(call => call[0] === 'update')[2].addrs.map(a => a.entry)], [undefined, 'https://example.com/t.txt']);
});

test('without a token typed again, a saved entry may only move within its place', async () => {
  const entry = 'https://example.com/t.txt';
  const saved = { ...existing, addrs: [{ id: 'main', main: true, url: '' }, { id: 't', url: 'https://t.example.com:1', entry }] };
  // The saved entry becomes the address the host is known by: it is asked, and a new port is followed ...
  const make = answer => {
    const form = formHarness({ editing: saved, entries: { [entry]: answer } });
    const editor = form.addresses();
    editor.onChange(editor.rows.map(row => (row.main ? { ...row, entry, url: '' } : row)));
    return form;
  };
  const moved = make('https://t.example.com:9');
  await moved.submit();
  assert.deepEqual([...moved.calls.find(call => call[0] === 'check').slice(1)], ['https://t.example.com:9', existing.token]);
  // ... another place is not, without the token.
  const elsewhere = make('https://evil.example.net');
  await elsewhere.submit();
  assert.match(elsewhere.error(), /Enter the access token/);
  assert.ok(!elsewhere.calls.some(call => call[0] === 'check' || call[0] === 'update'));
});

test('testing an address sends the saved token only where saving would, and says how it went', async () => {
  const form = formHarness({ entries: { 'https://addr.example.com/p1': 'https://old.example.com:4000', 'https://addr.example.com/evil': 'https://evil.example.com' } });
  const { onTest, rows } = form.addresses();
  const main = rows.find(row => row.main);
  // The saved address, with the saved token: a full check.
  let result = await onTest({ ...main, url: 'https://old.example.com' });
  assert.deepEqual(form.calls.at(-1), ['check', 'https://old.example.com', existing.token]);
  assert.equal(result.level, 'ok');
  // A new address without a token typed: only whether a host answers there, without the token.
  form.calls.length = 0;
  result = await onTest({ ...main, url: 'https://new.example.com' });
  assert.deepEqual(form.calls, [['probe', 'https://new.example.com']]);
  assert.equal(result.level, 'warn');
  assert.match(result.text, /token was not checked/);
  // An entry leading to the saved host on a new port is that host; one leading elsewhere is not.
  const saved = { id: 'tunnel', label: '', url: 'https://old.example.com:3000', main: false, entry: 'https://addr.example.com/p1' };
  form.addresses().onChange([main, saved]);
  form.calls.length = 0;
  const editing = { ...existing, addrs: [{ id: 'main', main: true, url: '' }, saved] };
  const withEntry = formHarness({ editing, entries: { 'https://addr.example.com/p1': 'https://old.example.com:4000', 'https://addr.example.com/evil': 'https://evil.example.com' } });
  result = await withEntry.addresses().onTest(saved);
  assert.deepEqual(withEntry.calls.slice(-1), [['check', 'https://old.example.com:4000', existing.token]]);
  assert.match(result.text, /gave https:\/\/old\.example\.com:4000/);
  withEntry.calls.length = 0;
  result = await withEntry.addresses().onTest({ ...saved, entry: 'https://addr.example.com/evil' });
  assert.ok(!withEntry.calls.some(call => call[0] === 'check'), JSON.stringify(withEntry.calls));
  // With the token typed in, anywhere is checked with it.
  form.input('Leave empty to keep the current token', 'typed-token');
  form.calls.length = 0;
  await form.addresses().onTest({ ...main, url: 'https://new.example.com' });
  assert.deepEqual(form.calls.at(-1), ['check', 'https://new.example.com', 'typed-token']);
});

test('a new token is saved when any address takes it, even with the main one a tunnel that is down', async () => {
  // Added through its tunnel (the main address), with the home address added later; the host was reinstalled.
  const tunnel = { id: 'main', main: true, url: '' };
  const home = { id: 'home', label: 'Home', url: 'https://home.example.com' };
  const editing = { ...existing, url: 'https://old.example.com:4000', entry: 'https://addr.example.com/p1', via: 'text', addrs: [home, tunnel] };
  const form = formHarness({ editing, reachable: url => url === home.url, entries: {} });
  form.input('Leave empty to keep the current token', 'new-token');
  await form.submit();
  // Both asked at once with the typed token; the entry that does not answer keeps its saved address.
  assert.deepEqual(form.calls.filter(c => c[0] === 'check').map(c => c[1]).sort(), ['https://home.example.com', 'https://old.example.com:4000']);
  const update = form.calls.find(call => call[0] === 'update');
  assert.ok(update, JSON.stringify(form.calls) + ' ' + form.error());
  assert.equal(update[2].token, 'new-token');
  assert.equal(update[2].url, 'https://old.example.com:4000', 'the host is still known by its main address');
});

test('when no address takes the token, each one says why', async () => {
  const home = { id: 'home', label: 'Home', url: 'https://home.example.com' };
  const form = formHarness({ editing: { ...existing, addrs: [home, { id: 'main', main: true, url: '' }] }, reachable: false });
  form.input('Leave empty to keep the current token', 'new-token');
  await form.submit();
  assert.match(form.error(), /Address 1 \(Home\): Host is unreachable\nAddress 2 \(https:\/\/old\.example\.com\): Host is unreachable/);
  assert.ok(!form.calls.some(call => call[0] === 'update'));
});

test('without a token typed, the saved token goes only to the main address and addresses already saved', async () => {
  const home = { id: 'home', label: 'Home', url: 'https://home.example.com' };
  const form = formHarness({ editing: { ...existing, addrs: [home, { id: 'main', main: true, url: '' }] } });
  const editor = form.addresses();
  // The main address changes (so it is checked) and a new address is added: the new one is not sent the token.
  editor.onChange([...editor.rows.map(r => (r.main ? { ...r, url: 'https://moved.example.com' } : r)), { id: 'x', label: '', url: 'https://new.example.com', main: false }]);
  await form.submit();
  const checked = form.calls.filter(c => c[0] === 'check').map(c => c[1]).sort();
  assert.deepEqual(checked, ['https://home.example.com', 'https://moved.example.com']);
});

test('when no address answers, the form can be saved without connecting, as it was checked', async () => {
  const form = formHarness({ reachable: false });
  form.input('Leave empty to keep the current token', 'new-token');
  await form.submit();
  assert.ok(form.error());
  const anyway = form.saveAnyway();
  assert.ok(anyway, 'offered after nothing answered');
  form.calls.length = 0;
  anyway.props.onClick();
  await setImmediate();
  assert.ok(!form.calls.some(call => call[0] === 'check'), 'nothing goes out');
  const update = form.calls.find(call => call[0] === 'update');
  assert.equal(update?.[2].token, 'new-token');
  assert.ok(!('name' in update[2]), 'the saved name stays');
  assert.ok(form.calls.some(call => call[0] === 'done'));
});

test('a refused token is not offered for saving anyway, and a changed form needs checking again', async () => {
  const refused = formHarness({ reachable: () => 'refused' });
  refused.input('Leave empty to keep the current token', 'wrong-token');
  await refused.submit();
  assert.ok(refused.error());
  assert.equal(refused.saveAnyway(), undefined);
  const form = formHarness({ reachable: false });
  form.input('Leave empty to keep the current token', 'new-token');
  await form.submit();
  assert.ok(form.saveAnyway());
  form.input('Leave empty to keep the current token', 'other-token');
  assert.equal(form.saveAnyway(), undefined);
});
