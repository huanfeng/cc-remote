import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';
import { transpileModule, ModuleKind, JsxEmit } from 'typescript';
import * as jsx from 'react/jsx-runtime';

const source = readFileSync(new URL('../src/features/standalone/HostForm.tsx', import.meta.url), 'utf8');
const { outputText } = transpileModule(source, { compilerOptions: { module: ModuleKind.CommonJS, jsx: JsxEmit.ReactJSX } });
const existing = { id: 'saved-host', url: 'https://old.example.com', token: 'saved-test-token', name: 'My host' };

// Exercise the real form and its event handlers with isolated hook state and host I/O.
function formHarness({ editing = existing, ack = false, reachable = true } = {}) {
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
    '@/lib/hosts': {
      PALETTE: ['#123456'], blockedHttp: () => false,
      normalizeHostUrl: value => { try { return new URL(value).origin; } catch { return ''; } },
      checkHost: async (url, token) => { calls.push(['check', url, token]); return { ok: reachable, status: reachable ? 200 : 0, name: 'My host' }; },
      connectError: () => 'Host is unreachable', findHost: () => undefined,
      loadHosts: () => ({ hosts: [existing] }), randomColor: () => '#123456',
      rememberHost: record => { calls.push(['remember', structuredClone(record)]); return { ...record, id: 'new-host' }; },
      reopen: id => calls.push(['reopen', id]), resolveEntry: async () => { throw new Error('Unexpected entry lookup'); },
      shownColor: () => '#123456', shownName: host => host.name,
      updateHost: (id, change) => calls.push(['update', id, structuredClone(change)]),
    },
    '@/lib/i18n': { t: en => en },
    '@/features/dialogs/SurfaceShell': { SurfaceShell: 'dialog', TOUCH: '' },
    '@/features/dialogs/common': { ErrorText: 'error-text' },
    '@/features/auth/SafetyNotice': { SafetyNotice: 'safety-notice', useSafetyAck: () => ({ ack, show: !ack, setAck() {} }) },
    './parts': { AllowHint: 'allow-hint', ColorChoices: 'colors', IconChoices: 'icons' },
    './HostFormTransfer': { HostConfigImport: 'host-config-import', HostConfigExport: 'host-config-export' },
    '@/platform/desktop': { DESKTOP: false },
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
    exportHost: () => find(render(), node => node.type === 'host-config-export')?.props.host,
    save: () => find(render(), node => node.type === 'button' && node.props.type === 'submit'),
    notice: () => find(render(), node => node.type === 'safety-notice'),
    error: () => find(render(), node => node.type === 'error-text')?.props.children,
    import(config) {
      render().props.onValueChange('transfer');
      find(render(), node => node.type === 'host-config-import').props.onImport(config);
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
  form.input('https://ccr.example.com', 'https://new.example.com');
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
  form.input('https://ccr.example.com', 'https://new.example.com');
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
  form.input('https://ccr.example.com', 'https://new.example.com');
  form.input('The access token of that host', 'new-test-token');
  assert.ok(form.notice());
  assert.equal(form.save().props.disabled, true);
  await form.submit();
  assert.deepEqual(form.calls, []);
});

test('adding a host after acknowledging still checks and opens it', async () => {
  const form = formHarness({ editing: null, ack: true });
  form.input('https://ccr.example.com', 'https://new.example.com');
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
