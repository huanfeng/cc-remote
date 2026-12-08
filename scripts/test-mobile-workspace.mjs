// Browser integration against `pnpm --dir web dev:mobile`; native IPC is simulated.
// PLAYWRIGHT_MODULE can point to an existing Playwright installation (no production dependency).
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'msedge', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 412, height: 850 }, locale: 'zh-CN' });
  const errors = [];
  page.on('pageerror', error => { errors.push(error.message); console.error('PAGE', error.message); });
  await page.addInitScript(() => {
    const ids = new URLSearchParams(location.search).has('empty') ? [] : ['a', 'b', 'c', 'd'];
    const hosts = ids.map(id => ({ id, url: `https://${id}.example.test`, token: `test-${id}`, alias: `Server ${id}` }));
    let update = JSON.parse(sessionStorage.getItem('test-update') || 'null') || { phase: 'idle', currentVersion: '0.1.0', downloaded: 0, total: 100, installAllowed: false };
    window.__testCommands = [];
    window.__testNotifications = [];
    window.__testPostedNotifications = {};
    window.__testSessionRequests = [];
    window.__testSessions = Object.fromEntries(ids.map(id => [id, [{ id: 'notice', title: `Job ${id}`, status: 'running', updatedAt: 'before' }]]));
    window.__testNotificationTarget = JSON.parse(sessionStorage.getItem('test-notification-launch') || 'null');
    if (window === window.top) sessionStorage.removeItem('test-notification-launch');
    let allowed = false;
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      invoke: async (command, args, options) => {
        window.__testCommands.push(command);
        if (command === 'plugin:mobile|vault_read') return { value: ids.length && sessionStorage.getItem('test-host-vault') || JSON.stringify({ current: ids[0] || '', hosts }) };
        if (command === 'plugin:mobile|vault_write') { sessionStorage.setItem('test-host-vault', args.value); return {}; }
        if (command === 'plugin:mobile|notification_status') return { allowed };
        if (command === 'plugin:mobile|notification_request') { allowed = true; return { allowed }; }
        if (command === 'plugin:mobile|notification_show') {
          const { hostId, sessionId } = args.notification;
          window.__testNotifications.push(args.notification);
          window.__testPostedNotifications[JSON.stringify([hostId, sessionId])] = args.notification;
          return {};
        }
        if (command === 'plugin:mobile|notification_dismiss') {
          delete window.__testPostedNotifications[JSON.stringify([args.hostId, args.sessionId])];
          return {};
        }
        if (command === 'plugin:mobile|notification_take_target') {
          const target = window.__testNotificationTarget;
          delete window.__testNotificationTarget;
          return target ?? {};
        }
        if (command === 'http_request') {
          const { url } = JSON.parse(decodeURIComponent(options.headers['x-cc-meta']));
          const id = new URL(url).hostname.split('.')[0];
          window.__testSessionRequests.push(id);
          const encoder = new TextEncoder();
          const header = encoder.encode(JSON.stringify({ status: 200, headers: [] }));
          const body = encoder.encode(JSON.stringify(window.__testSessions[id]));
          const buffer = new Uint8Array(4 + header.length + body.length);
          new DataView(buffer.buffer).setUint32(0, header.length);
          buffer.set(header, 4); buffer.set(body, 4 + header.length);
          return buffer.buffer;
        }
        if (command === 'plugin:mobile|check') update = { ...update, phase: 'available', versionName: '0.2.0' };
        if (command === 'plugin:mobile|download') update = { ...update, phase: 'downloading' };
        if (command === 'plugin:mobile|status' && update.phase === 'downloading') update = { ...update, phase: 'ready', downloaded: 100, fileName: 'test.apk' };
        if (command === 'plugin:mobile|authorize') update = { ...update, installAllowed: true };
        if (command === 'plugin:mobile|install') window.__testCommands.push(update.installAllowed ? 'system-installer' : 'system-downloads');
        if (command.startsWith('plugin:mobile|')) { sessionStorage.setItem('test-update', JSON.stringify(update)); return update; }
        throw new Error(`Unexpected IPC ${command} ${JSON.stringify(args)}`);
      },
    };
  });
  await page.goto('http://localhost:5176/?mock=1');
  await page.waitForSelector('iframe');
  const frame = async id => {
    await page.waitForFunction(id => !!document.querySelector(`iframe[src*="host=${id}"]`)?.contentWindow?.__CC_MOBILE_FLUSH__, id);
    return page.frames().find(f => new URL(f.url()).searchParams.has('mobile-host') && new URL(f.url()).searchParams.get('host') === id);
  };
  const a = await frame('a');
  assert.equal(await page.locator('header').count(), 0, 'workspace adds no toolbar above the active host');
  const bounds = await page.locator('iframe:visible').boundingBox();
  assert.equal(bounds.y, 0, 'host starts at the top of the mobile viewport');
  assert.equal(bounds.height, 850, 'host uses the complete mobile viewport');
  await a.evaluate(async () => { const { useApp } = await import('/src/store/app.ts'); useApp.getState().open({ type: 'status' }); window.__identity = 'original-a'; });
  await a.waitForSelector('[role=dialog]').catch(async error => { console.error((await a.locator('body').innerText()).slice(0, 3000)); throw error; });
  let active = 'a';
  const openSwitcher = async () => {
    const currentFrame = await frame(active);
    await currentFrame.getByRole('button', { name: '切换服务器', exact: true }).click();
    return currentFrame.getByRole('menu', { name: '切换服务器', exact: true });
  };
  const openServers = async () => {
    const menu = await openSwitcher();
    await menu.getByRole('menuitem', { name: '服务器管理', exact: true }).click();
    return page.getByRole('dialog', { name: '服务器管理', exact: true });
  };
  const choose = async id => {
    const menu = await openSwitcher();
    await menu.getByRole('menuitem', { name: `Server ${id}`, exact: true }).click();
    await menu.waitFor({ state: 'hidden' });
    active = id;
  };
  let menu = await openSwitcher();
  assert.equal(await menu.getByRole('menuitem').first().getAttribute('aria-current'), 'true');
  assert.equal(await page.evaluate(() => window.__CC_MOBILE_BACK__()), true, 'Android back closes the anchored switcher');
  await menu.waitFor({ state: 'hidden' });
  let manager = await openServers();
  await manager.waitFor();
  assert.equal(await manager.getByRole('button', { name: '编辑 Server a' }).count(), 1, 'server editing remains accessible');
  assert.equal(await page.evaluate(() => window.__CC_MOBILE_BACK__()), true, 'Android back closes the manager before touching the host page');
  await manager.waitFor({ state: 'hidden' });
  await choose('b');
  const b = await frame('b');
  await b.evaluate(async () => { const { useApp } = await import('/src/store/app.ts'); useApp.getState().set({ sidebarTab: 'history' }); });
  for (let n = 0; n < 10; n++) for (const id of ['c', 'a', 'b']) { await choose(id); await frame(id); }
  await choose('a');
  menu = await openSwitcher();
  assert.deepEqual((await menu.getByRole('menuitem').allTextContents()).slice(0, 3), ['Server a', 'Server b', 'Server c']);
  await page.evaluate(() => window.__CC_MOBILE_BACK__());
  await menu.waitFor({ state: 'hidden' });
  assert.equal(await a.evaluate(() => window.__identity), 'original-a');
  assert.equal(await a.evaluate(async () => (await import('/src/store/app.ts')).useApp.getState().surface.type), 'status');
  assert.equal(await b.evaluate(async () => (await import('/src/store/app.ts')).useApp.getState().sidebarTab), 'history');
  assert.equal(await page.locator('iframe').count(), 3);
  // Evict then restore A: safe surfaces persist even though the JS realm is new.
  await choose('b'); await choose('c'); await choose('d'); await frame('d'); await choose('a');
  const restored = await frame('a');
  assert.equal(await restored.evaluate(async () => (await import('/src/store/app.ts')).useApp.getState().surface.type), 'status');
  await page.reload();
  const restarted = await frame('a');
  assert.equal(await restarted.evaluate(async () => (await import('/src/store/app.ts')).useApp.getState().surface.type), 'status');
  menu = await openSwitcher();
  assert.deepEqual((await menu.getByRole('menuitem').allTextContents()).slice(0, 3), ['Server a', 'Server d', 'Server c']);
  await page.evaluate(() => window.__CC_MOBILE_BACK__());
  await menu.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => localStorage.getItem('cc-hosts:v1')), null, 'tokens never enter localStorage');
  const assertInlineControl = async (surface, label, role) => {
    const title = await surface.getByText(label, { exact: true }).boundingBox();
    const control = await surface.getByRole(role, { name: label, exact: true }).boundingBox();
    assert.ok(title && control, `${label} label and control are visible`);
    assert.ok(title.x + title.width <= control.x + 1, `${label} control is to the right of its label`);
    assert.ok(title.y < control.y + control.height && control.y < title.y + title.height, `${label} is on the same row as its control`);
    assert.ok(control.x + control.width < page.viewportSize().width, `${label} control fits the viewport`);
  };
  const openHostSurface = type => restarted.evaluate(async type => (await import('/src/store/app.ts')).useApp.getState().open({ type }), type);
  await openHostSurface('settings');
  await restarted.getByRole('button', { name: '应用设置', exact: true }).click();
  let settings = page.getByRole('dialog', { name: '应用设置', exact: true });
  await settings.waitFor();
  for (const width of [412, 320]) {
    await page.setViewportSize({ width, height: 850 });
    await assertInlineControl(settings, '主题', 'combobox');
    await assertInlineControl(settings, '隐藏服务器地址', 'switch');
    await assertInlineControl(settings, '已完成', 'switch');
  }
  assert.equal(await page.evaluate(() => window.__CC_MOBILE_BACK__()), true);
  await settings.waitFor({ state: 'hidden' });
  await restarted.getByRole('dialog', { name: '设置', exact: true }).waitFor();
  await restarted.getByRole('button', { name: /^外观与交互/ }).click();
  const appearance = restarted.getByRole('dialog', { name: '外观与交互', exact: true });
  await assertInlineControl(appearance, '主题', 'combobox');
  await assertInlineControl(appearance, '发送键', 'combobox');
  await page.setViewportSize({ width: 412, height: 850 });
  const settingsHome = restarted.getByRole('dialog', { name: '设置', exact: true });
  const androidBack = () => page.evaluate(() => window.__CC_MOBILE_BACK__());
  assert.equal(await androidBack(), true, 'Android back returns from a settings section to the settings list');
  await settingsHome.waitFor();
  await settingsHome.getByRole('button', { name: /^服务器 组件更新/ }).click();
  const hostSettings = restarted.getByRole('dialog', { name: '服务器', exact: true });
  const hostName = hostSettings.locator('input[maxlength="40"]');
  await hostName.fill('Unsaved test name');
  assert.equal(await androidBack(), true);
  const discard = restarted.getByRole('alertdialog', { name: '放弃未保存的修改？', exact: true });
  await discard.waitFor();
  assert.equal(await androidBack(), true, 'Android back dismisses the confirmation first');
  await discard.waitFor({ state: 'hidden' });
  assert.equal(await hostName.inputValue(), 'Unsaved test name', 'cancelling preserves the draft');
  assert.equal(await androidBack(), true);
  await discard.getByRole('button', { name: '放弃', exact: true }).click();
  await settingsHome.waitFor();
  assert.equal(await androidBack(), true, 'Android back closes the settings list');
  await settingsHome.waitFor({ state: 'hidden' });
  await openHostSurface('status');
  manager = await openServers();
  await manager.getByRole('button', { name: /^应用设置/ }).click();
  const autoCheck = () => settings.getByRole('switch', { name: '自动检查更新', exact: true });
  assert.equal(await autoCheck().isChecked(), true, 'automatic checks are enabled by default');
  await autoCheck().click();
  await settings.getByRole('switch', { name: '隐藏服务器地址', exact: true }).click();
  await settings.getByRole('combobox', { name: '主题', exact: true }).click();
  await page.getByRole('option', { name: '深色', exact: true }).click();
  await restarted.waitForFunction(() => document.documentElement.classList.contains('dark'));
  assert.equal(await page.evaluate(() => window.__CC_MOBILE_BACK__()), true, 'Android back closes app settings before the host page');
  await settings.waitFor({ state: 'hidden' });
  manager = await openServers();
  await manager.getByText('地址已隐藏', { exact: true }).first().waitFor();
  assert.equal(await manager.getByText('地址已隐藏', { exact: true }).count(), 4);
  await page.evaluate(() => localStorage.removeItem('cc-mobile-update-check'));
  await page.reload();
  await frame('a');
  await page.waitForFunction(() => window.__testCommands.includes('plugin:mobile|status'));
  manager = await openServers();
  await manager.getByRole('button', { name: /^应用设置/ }).click();
  settings = page.getByRole('dialog', { name: '应用设置', exact: true });
  assert.equal(await autoCheck().isChecked(), false, 'disabling automatic checks survives a restart');
  assert.equal(await page.evaluate(() => window.__testCommands.includes('plugin:mobile|check')), false, 'startup skips the manifest while automatic checks are disabled');
  await settings.getByRole('button', { name: '检查更新', exact: true }).click();
  await page.waitForFunction(() => window.__testCommands.includes('plugin:mobile|check'));
  await settings.getByRole('button', { name: '下载更新', exact: true }).click();
  await page.waitForFunction(() => window.__testCommands.includes('system-downloads'));
  await page.getByRole('button', { name: '授权安装', exact: true }).click();
  await page.getByRole('button', { name: '安装更新', exact: true }).click();
  await page.waitForFunction(() => window.__testCommands.includes('system-installer'));
  assert.equal(await page.evaluate(() => window.__CC_MOBILE_BACK__()), true);
  await settings.waitFor({ state: 'hidden' });
  const resumeFrame = await frame('a');
  const resumeRoute = await resumeFrame.evaluate(async () => {
    const { useApp, select } = await import('/src/store/app.ts');
    const { sessions } = useApp.getState();
    if (sessions.length < 2) throw new Error('Expected two demo sessions');
    useApp.getState().set({ surface: null, drawerOpen: false });
    select({ kind: 'session', id: sessions[0].id });
    select({ kind: 'session', id: sessions[1].id });
    return sessions[1].id;
  });
  await resumeFrame.getByRole('dialog').first().waitFor({ state: 'hidden' });
  await resumeFrame.waitForFunction(id => location.hash === `#/s/${encodeURIComponent(id)}`, resumeRoute);
  const sessionSwitcher = resumeFrame.locator('header').getByRole('button', { name: '切换服务器', exact: true });
  const sessionSwitcherBounds = await sessionSwitcher.boundingBox();
  assert.ok(sessionSwitcherBounds && sessionSwitcherBounds.x < 24, 'session switcher replaces the top-left back button');
  await sessionSwitcher.click();
  menu = resumeFrame.getByRole('menu', { name: '切换服务器', exact: true });
  const sessionMenuBounds = await menu.boundingBox();
  assert.ok(sessionMenuBounds && sessionMenuBounds.y < 120, 'server choices open near the top-left button');
  assert.equal(await page.evaluate(() => window.__CC_MOBILE_BACK__()), true);
  await menu.waitFor({ state: 'hidden' });
  await resumeFrame.locator('header').getByRole('button', { name: '更多', exact: true }).click();
  const more = resumeFrame.getByRole('menu');
  await more.getByRole('menuitem', { name: '会话详情', exact: true }).waitFor();
  assert.equal(await more.getByRole('menuitem', { name: '服务器管理', exact: true }).count(), 0);
  await resumeFrame.locator('body').press('Escape');
  await more.waitFor({ state: 'hidden' });

  await resumeFrame.getByRole('button', { name: '打开文件栏', exact: true }).click();
  await page.setViewportSize({ width: 320, height: 850 });
  const files = resumeFrame.getByRole('complementary', { name: '文件栏' });
  const hostFolders = files.getByRole('button', { name: '浏览宿主目录', exact: true });
  const hostButton = await hostFolders.boundingBox();
  const projectPath = await files.getByRole('navigation', { name: '项目路径' }).boundingBox();
  assert.ok(hostButton?.width <= 40 && hostButton.height >= 44, 'host folders uses a compact touch button');
  assert.ok(projectPath?.width >= 140, 'the mobile file toolbar leaves room for the path');
  await hostFolders.click();
  const address = files.getByRole('textbox', { name: '宿主目录绝对路径' });
  const longDirectory = '/example/one/two/' + 'long-directory-name-'.repeat(12) + 'end';
  await address.fill(longDirectory);
  await files.getByRole('button', { name: '前往', exact: true }).click();
  await files.getByRole('region', { name: longDirectory, exact: true }).getByRole('button', { name: 'host-notes.txt' }).waitFor();
  const hostPath = files.getByRole('navigation', { name: '宿主路径' });
  assert.ok(await hostPath.evaluate(nav => {
    const leaf = nav.querySelector('[aria-current="location"]');
    return nav.scrollWidth > nav.clientWidth && leaf.scrollWidth > leaf.clientWidth
      && leaf.getBoundingClientRect().width <= nav.clientWidth
      && nav.scrollLeft > 0;
  }), 'long host paths scroll within the toolbar and keep the current directory in view');
  await files.getByRole('button', { name: '返回项目根目录', exact: true }).click();
  await files.getByRole('navigation', { name: '项目路径' }).waitFor();
  await files.getByRole('button', { name: '关闭文件栏', exact: true }).click();
  await page.setViewportSize({ width: 412, height: 850 });
  assert.equal(await page.evaluate(() => window.__CC_MOBILE_BACK__()), false, 'Android back backgrounds the app from an unobstructed session');
  assert.equal(await resumeFrame.evaluate(() => location.hash), `#/s/${encodeURIComponent(resumeRoute)}`, 'backgrounding preserves the active session');
  await page.reload();
  await (await frame('a')).waitForFunction(id => location.hash === `#/s/${encodeURIComponent(id)}`, resumeRoute);
  await page.evaluate(() => window.__CC_MOBILE__.openAppSettings());
  await settings.getByRole('switch', { name: '会话通知', exact: true }).click();
  await page.waitForFunction(() => window.__testSessionRequests.includes('d'));
  assert.deepEqual(await page.evaluate(() => window.__testNotifications), [], 'first observations stay quiet');
  await settings.getByRole('switch', { name: 'Server b', exact: true }).click();
  await settings.getByRole('switch', { name: '已完成', exact: true }).click();
  await page.evaluate(() => {
    window.__testSessions.a[0].status = 'waiting';
    window.__testSessions.b[0].status = 'waiting';
    window.__testSessions.c[0].status = 'completed';
    window.__testSessions.d[0].status = 'waiting';
    window.dispatchEvent(new Event('mobile-hosts'));
  });
  await page.waitForFunction(() => window.__testNotifications.length === 2);
  assert.deepEqual(await page.evaluate(() => window.__testNotifications.map(({ hostId, event, publicTitle }) => [hostId, event, publicTitle]).sort()), [
    ['a', 'waiting', '需要你操作'], ['d', 'waiting', '需要你操作'],
  ]);
  assert.ok(!(await page.locator('iframe[src*="host=d"]').count()), 'notifications also check servers without an open frame');
  await page.evaluate(() => window.__CC_MOBILE_BACK__());
  await settings.waitFor({ state: 'hidden' });
  await choose('d');
  const d = await frame('d');
  await d.evaluate(async () => {
    const { select } = await import('/src/store/app.ts');
    select({ kind: 'session', id: 'notice' });
  });
  await page.waitForFunction(() => !window.__testPostedNotifications[JSON.stringify(['d', 'notice'])]);
  assert.deepEqual(await page.evaluate(() => Object.keys(window.__testPostedNotifications)), [JSON.stringify(['a', 'notice'])],
    'manual navigation dismisses only the notification for the selected server and session');
  await page.evaluate(() => {
    window.__testNotificationTarget = { hostId: 'a', sessionId: 'notice' };
    window.dispatchEvent(new Event('mobile-notification-click'));
  });
  await (await frame('a')).waitForFunction(() => location.hash === '#/s/notice');
  await page.waitForFunction(() => Object.keys(window.__testPostedNotifications).length === 0);
  await page.evaluate(() => sessionStorage.setItem('test-notification-launch', JSON.stringify({ hostId: 'a', sessionId: 'cold-notice' })));
  await page.reload();
  await (await frame('a')).waitForFunction(() => location.hash === '#/s/cold-notice');
  await page.goto('http://localhost:5176/?mock=1&empty=1');
  assert.equal(await page.locator('iframe').count(), 0, 'empty workspace has no host frame');
  await page.getByRole('button', { name: '添加服务器', exact: true }).click();
  await page.getByRole('dialog').waitFor();
  assert.equal(await page.evaluate(() => window.__CC_MOBILE_BACK__()), true, 'Android back closes the initial host form');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: /^应用设置/ }).click();
  await page.getByRole('dialog', { name: '应用设置' }).waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS: mobile workspace, 30 server switches, status restoration, back navigation, update/install fallback, notification filters and cross-server notification routing');
} finally { await browser.close(); }
