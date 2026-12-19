import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createDefaultState } from '../src/core/defaults.js';
import { ERROR_LOG_KEY, STORAGE_KEY } from '../src/core/storage.js';

async function localEndpoint(t, label, hits) {
  const server = http.createServer((req, res) => {
    hits.push([label, req.headers.host]);
    if (req.url === '/failures') {
      const port = server.address().port;
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><script src="http://static.news.test:${port}/app.js"></script>
        <img src="http://img.news.test:${port}/missing?should-not-cache">
        <img src="http://img.news.test:${port}/missing?another">
        <img src="http://offline.news.test:${port}/offline"><img src="/missing">`);
      return;
    }
    if (req.url === '/offline') {
      req.socket.destroy();
      return;
    }
    if (req.url.startsWith('/missing')) {
      res.writeHead(404, { 'Content-Type': 'image/png' });
      res.end();
      return;
    }
    if (req.url === '/no-content') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === '/first' || req.url === '/second') {
      const port = server.address().port;
      const name = req.url.slice(1);
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><img src="http://${name}.cdn.test:${port}/photos/1.png">
        <script>addEventListener('pageshow', event => document.title = String(event.persisted))</script>`);
      return;
    }
    if (req.url === '/frames' || req.url === '/child') {
      const port = server.address().port;
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(req.url === '/frames'
        ? `<iframe src="http://frame.test:${port}/child"></iframe>`
        : `<img src="http://child-img.test:${port}/photo.png">`);
      return;
    }
    if (req.url === '/article') {
      const port = server.address().port;
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><img src="http://img.cdn.test:${port}/a.png?private=1">
        <img src="http://img.cdn.test:${port}/b.png"><img src="/local.png">
        <script src="http://static.news.test:${port}/app.js"></script>`);
      return;
    }
    if (req.url.endsWith('/app.js')) {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end();
      return;
    }
    if (label === 'proxy' && req.headers.host.endsWith('auth.test')) {
      const received = req.headers['proxy-authorization'];
      const account = ['first', 'second'].find(id =>
        received === `Basic ${Buffer.from(`${id}:local-test`).toString('base64')}`);
      if (!account) {
        res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="local"' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'close' });
      res.end(account);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'close' });
    res.end(label);
  });
  server.on('connect', (req, socket) => {
    hits.push([label, req.url]);
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  // The direct endpoint deliberately terminates the test TLS handshake.
  server.on('clientError', (_, socket) => {
    if (!socket.destroyed) hits.push([label, 'TLS']);
    socket.destroy();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return server.address().port;
}

async function launch(profile = '', enableBfcache = false, extraArgs = []) {
  const ext = process.cwd();
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    executablePath: process.env.CHROMIUM_PATH,
    headless: true,
    ignoreDefaultArgs: enableBfcache ? ['--disable-back-forward-cache'] : [],
    args: [
      `--disable-extensions-except=${ext}`, `--load-extension=${ext}`,
      '--disable-background-networking',
      '--host-resolver-rules=MAP *.test 127.0.0.1,MAP * ~NOTFOUND,EXCLUDE 127.0.0.1',
      ...extraArgs,
    ],
  });
  context.setDefaultTimeout(6000);
  const errors = [];
  context.on('weberror', error => errors.push(error.error().message));
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const page = await context.newPage();
  await page.goto(new URL('/src/options/options.html', worker.url()).href);
  await page.waitForFunction(() => document.querySelector('#navProxyCount').textContent === '1');
  const send = message => page.evaluate(msg => chrome.runtime.sendMessage(msg), message);
  const status = () => send({ type: 'GET_STATUS' });
  return { context, page, worker, send, status, errors };
}

async function openConnectionPopup(t, failures = null) {
  const { context, worker, errors, page } = await launch();
  t.after(() => context.close());
  const popup = await context.newPage();
  await popup.addInitScript(failures => {
    const originalSendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    window.statusCalls = [];
    window.remainingFailures = failures ?? Infinity;
    chrome.runtime.sendMessage = (message, ...args) => {
      if (message?.type !== 'GET_STATUS') return originalSendMessage(message, ...args);
      window.statusCalls.push(performance.now());
      if (!window.remainingFailures) return originalSendMessage(message, ...args);
      window.remainingFailures--;
      return Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'));
    };
  }, failures);
  await popup.goto(new URL('/src/popup/popup.html', worker.url()).href);
  return { context, popup, page, errors };
}

test('committed documents survive BFCache and cancelled navigation and isolate iframe resources', async t => {
  const port = await localEndpoint(t, 'direct', []);
  const { context, send, errors } = await launch('', true);
  t.after(() => context.close());
  const probe = await context.newPage();
  const base = `http://news.test:${port}`;
  async function resources() {
    const status = await send({ type: 'GET_STATUS', includeRequests: true });
    assert.ok(status.ok, status.error);
    return status.pageRequests;
  }
  await probe.goto(base + '/first');
  const first = await resources();
  assert.deepEqual(Object.keys(first.origins), [`http://first.cdn.test:${port}`]);
  await probe.goto(base + '/second');
  const second = await resources();
  assert.deepEqual(Object.keys(second.origins), [`http://second.cdn.test:${port}`]);
  await probe.goBack({ waitUntil: 'commit' });
  await probe.waitForFunction(() => document.title === 'true');
  assert.equal((await resources()).documentId, first.documentId);
  await assert.rejects(probe.goto(base + '/no-content'), /ERR_ABORTED/);
  await probe.evaluate(port => fetch(`http://late.cdn.test:${port}/data`, { mode: 'no-cors' }).then(() => {}), port);
  assert.deepEqual(Object.keys((await resources()).origins), [`http://first.cdn.test:${port}`, `http://late.cdn.test:${port}`]);
  await probe.goForward({ waitUntil: 'commit' });
  await probe.waitForFunction(() => document.title === 'true');
  assert.equal((await resources()).documentId, second.documentId);
  await probe.goto(base + '/frames');
  assert.deepEqual(Object.keys((await resources()).origins).sort(), [`http://child-img.test:${port}`, `http://frame.test:${port}`]);
  assert.deepEqual(errors, []);
});

test('master switch releases Chrome proxy control, survives restart and restores routing', async t => {
  const profile = mkdtempSync(join(tmpdir(), 'proxypilot-switch-'));
  const fallbackPort = await localEndpoint(t, 'browser', []);
  const proxyPort = await localEndpoint(t, 'proxy', []);
  const openBrowser = () => launch(profile, false, [`--proxy-server=127.0.0.1:${fallbackPort}`]);
  let browser = await openBrowser();
  t.after(async () => {
    await browser.context.close();
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  });
  const { context, page, send } = browser;
  const { state } = await browser.status();
  state.mode = 'global';
  state.proxies[0].port = proxyPort;
  assert.ok((await send({ type: 'SAVE_STATE', state })).ok);
  const probe = await context.newPage();
  const url = 'http://switch.test/';
  await probe.goto(url);
  assert.equal(await probe.locator('body').innerText(), 'proxy');

  const popupOpened = context.waitForEvent('page');
  await page.evaluate(() => chrome.tabs.create({ active: false, url: 'src/popup/popup.html' }));
  const popup = await popupOpened;
  await popup.locator('#masterSwitch:enabled:checked').waitFor();
  await popup.getByRole('switch', { name: 'ProxyPilot 总开关' }).uncheck();
  await popup.locator('#disabledPanel').waitFor();
  await page.locator('#disabledHint').waitFor();
  assert.equal(await page.locator('#masterSwitch').isChecked(), false);
  assert.equal(await page.locator('#globalConflictAlert').isVisible(), false);
  assert.equal(await popup.locator('#siteCard').isVisible(), false);
  const off = await browser.status();
  assert.equal(off.state.enabled, false);
  assert.equal(off.proxyControl.effective, false);
  assert.equal(off.proxyControl.levelOfControl, 'controllable_by_this_extension');
  assert.equal(await page.evaluate(tabId => chrome.action.getBadgeText({ tabId }), off.activeTab.id), '关');
  await probe.goto(url + 'disabled');
  assert.equal(await probe.locator('body').innerText(), 'browser');
  assert.deepEqual(browser.errors, []);
  await context.close();

  browser = await openBrowser();
  await browser.page.locator('#disabledHint').waitFor();
  assert.equal((await browser.status()).proxyControl.levelOfControl, 'controllable_by_this_extension');
  await browser.page.getByRole('switch', { name: 'ProxyPilot 总开关' }).check();
  await browser.page.locator('#disabledHint').waitFor({ state: 'hidden' });
  const resumed = await browser.status();
  assert.equal(resumed.state.mode, 'global');
  assert.equal(resumed.proxyControl.effective, true);
  await browser.page.goto(url + 'resumed');
  assert.equal(await browser.page.locator('body').innerText(), 'proxy');
  assert.deepEqual(browser.errors, []);
});

test('only requests started in the current enabled period count after switching back on', async t => {
  let started;
  const pending = new Promise(resolve => { started = resolve; });
  const server = http.createServer((req, res) => {
    if (req.url === '/slow') return started(res);
    res.writeHead(req.url === '/missing' ? 404 : 200, { 'Content-Type': 'text/html' });
    res.end('<body>test</body>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { context, send, errors } = await launch('', false, ['--no-proxy-server']);
  t.after(() => context.close());
  const toggle = enabled => send({ type: 'CHANGE_CONFIG', change: { type: 'SET_ENABLED', enabled } });
  const probe = await context.newPage();
  const port = server.address().port;
  assert.ok((await toggle(false)).ok);
  await probe.goto(`http://site.test:${port}/`);
  await probe.evaluate(port => {
    window.offRequest = fetch(`http://off.test:${port}/slow`, { mode: 'no-cors' }).then(() => {});
  }, port);
  const response = await pending;
  assert.ok((await toggle(true)).ok);
  response.writeHead(404);
  response.end();
  await probe.evaluate(async port => {
    await window.offRequest;
    await fetch(`http://on.test:${port}/missing`, { mode: 'no-cors' });
  }, port);
  const { pageRequests } = await send({ type: 'GET_STATUS', includeRequests: true });
  assert.deepEqual(Object.keys(pageRequests.origins), [`http://on.test:${port}`]);
  assert.equal(pageRequests.origins[`http://on.test:${port}`].failed, 1);
  assert.deepEqual(errors, []);
});

test('popup lists page resources and routes only the chosen image host', async t => {
  const hits = [];
  const port = await localEndpoint(t, 'direct', hits);
  const proxyPort = await localEndpoint(t, 'proxy', hits);
  const { context, page, send, status, errors } = await launch();
  t.after(() => context.close());
  const { state } = await status();
  state.proxies[0].port = proxyPort;
  assert.ok((await send({ type: 'SAVE_STATE', state })).ok);
  const probe = await context.newPage();
  await probe.goto(`http://www.news.test:${port}/article`);
  const popupOpened = context.waitForEvent('page');
  await page.evaluate(() => chrome.tabs.create({ active: false, url: 'src/popup/popup.html' }));
  const popup = await popupOpened;
  const image = popup.locator('[data-host="img.cdn.test"]');
  await image.waitFor();
  assert.equal(await popup.locator('.resource-row').count(), 2);
  assert.match(await image.innerText(), /图片 · 直连/);
  assert.match(await popup.locator('[data-host="static.news.test"]').innerText(), /脚本/);
  const initialButton = await image.locator('.btn-site-proxy').elementHandle();
  await probe.evaluate(port => fetch(`http://api.other.test:${port}/data`, { mode: 'no-cors' }).then(() => {}), port);
  await popup.waitForSelector('[data-host="api.other.test"]');
  assert.ok(await initialButton.evaluate(button => button.isConnected));
  assert.doesNotMatch(JSON.stringify(await page.evaluate(() => chrome.storage.session.get())), /private|a\.png/);
  await image.getByText('代理', { exact: true }).click();
  await image.locator('.btn-site-proxy.is-active').waitFor();
  assert.match(await popup.locator('#siteStatusPill').innerText(), /直连/);
  assert.deepEqual((await status()).state.rules.map(r => [r.pattern, r.type]), [['img.cdn.test', 'exact']]);
  hits.length = 0;
  await Promise.all([probe.waitForEvent('load'), popup.locator('#btnPromptReload').click()]);
  assert.ok(hits.some(([route, host]) => route === 'proxy' && host === `img.cdn.test:${port}`));
  assert.ok(hits.some(([route, host]) => route === 'direct' && host === `static.news.test:${port}`));
  await image.getByText('直连', { exact: true }).click();
  await image.locator('.btn-site-direct.is-active').waitFor();
  await image.getByText('移除').click();
  await image.getByText('移除').waitFor({ state: 'hidden' });
  assert.equal((await status()).state.rules.length, 0);
  state.rules = [{ id: 'photos', type: 'wildcard', pattern: `http://*.cdn.test:${port}/photos/*`, action: 'proxy', enabled: true }];
  assert.ok((await send({ type: 'SAVE_STATE', state })).ok);
  await image.getByText('图片 · 需刷新').waitFor();
  await probe.goto(`http://www.news.test:${port}/first`);
  const photos = popup.locator('[data-host="first.cdn.test"]');
  await photos.getByText('图片 · 走代理').waitFor();
  assert.ok(hits.some(([route, host]) => route === 'proxy' && host === `first.cdn.test:${port}`));
  await probe.evaluate(port => fetch(`http://first.cdn.test:${port}/public/data`, { mode: 'no-cors' }).then(() => {}), port);
  await photos.getByText(/多种路由/).waitFor();
  await photos.getByText('直连', { exact: true }).click();
  await photos.locator('.btn-site-direct.is-active').waitFor();
  await photos.getByText('移除').click();
  await photos.getByText(/多种路由/).waitFor();
  await probe.goto(`http://www.news.test:${port}/next`);
  await popup.locator('.resource-row').first().waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
});

test('popup bulk-adds proxy rules for all unproxied resource hosts', async t => {
  const hits = [];
  const port = await localEndpoint(t, 'direct', hits);
  const proxyPort = await localEndpoint(t, 'proxy', hits);
  const { context, page, send, status, errors } = await launch();
  t.after(() => context.close());
  const { state } = await status();
  state.proxies[0].port = proxyPort;
  assert.ok((await send({ type: 'SAVE_STATE', state })).ok);
  const probe = await context.newPage();
  await probe.goto(`http://www.news.test:${port}/article`);
  const popupOpened = context.waitForEvent('page');
  await page.evaluate(() => chrome.tabs.create({ active: false, url: 'src/popup/popup.html' }));
  const popup = await popupOpened;
  await popup.waitForSelector('.resource-row');
  assert.equal(await popup.locator('.resource-row').count(), 2);
  assert.equal(await popup.locator('#btnProxyAllResources').isVisible(), true);
  assert.equal(await popup.locator('#btnProxyAllResources').isDisabled(), false);
  await popup.locator('#btnProxyAllResources').click();
  await popup.locator('#reloadPrompt').waitFor({ state: 'visible' });
  assert.match(await popup.locator('#reloadPromptText').innerText(), /2 个域名/);
  const updated = await status();
  assert.deepEqual(
    updated.state.rules.map(r => [r.type, r.pattern, r.action]).sort(),
    [['exact', 'img.cdn.test', 'proxy'], ['exact', 'static.news.test', 'proxy']]
  );
  assert.equal(await popup.locator('#btnProxyAllResources').isDisabled(), true);
  hits.length = 0;
  await Promise.all([probe.waitForEvent('load'), popup.locator('#btnPromptReload').click()]);
  assert.ok(hits.some(([route, host]) => route === 'proxy' && host === `img.cdn.test:${port}`));
  assert.ok(hits.some(([route, host]) => route === 'proxy' && host === `static.news.test:${port}`));
  assert.deepEqual(errors, []);
});

test('JSON import previews and merges only rules, respecting local exceptions and disabled entries', async t => {
  const { context, page, send, status, errors } = await launch();
  t.after(() => context.close());
  const local = createDefaultState();
  local.proxies[0].port = 8999;
  local.settings.autoReloadOnToggle = true;
  local.bypassList.push('work.test');
  local.rules = [
    { id: 'keep', type: 'exact', pattern: 'mail.example.org', action: 'direct', enabled: true },
    { id: 'local', type: 'domain', pattern: 'old.test', action: 'direct', enabled: true, note: '本地备注' },
  ];
  const saved = await send({ type: 'SAVE_STATE', state: local });
  assert.ok(saved.ok, saved.error);
  await page.waitForFunction(() => document.querySelector('#navRuleCount').textContent === '2');
  const backup = createDefaultState();
  backup.mode = 'global';
  backup.rules = [
    { id: 'keep', type: 'domain', pattern: 'example.org', action: 'proxy', enabled: true, note: '新增' },
    { id: 'other', type: 'domain', pattern: 'old.test', action: 'proxy', enabled: false },
  ];
  async function choose(data) {
    const picker = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: '导入 JSON' }).click();
    await (await picker).setFiles({ name: 'rules.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(data)) });
  }
  await choose(backup);
  await page.waitForSelector('#batchPreviewInfo:has-text("新增 1 条")');
  assert.match(await page.locator('#jsonRulePreview').inputValue(), /停用.*old.test/);
  await page.click('#btnCancelBatch');
  assert.deepEqual((await status()).state, saved.state);
  await choose(backup);
  await page.selectOption('#batchResolution', 'skip');
  await page.click('#btnConfirmBatch');
  await page.waitForSelector('#batchModal', { state: 'hidden' });
  const merged = (await status()).state;
  assert.deepEqual({ ...merged, rules: merged.rules.slice(0, 2) }, saved.state);
  assert.equal(merged.rules[2].note, '新增');
  assert.notEqual(merged.rules[2].id, 'keep');
  await choose(backup.rules);
  await page.waitForSelector('#batchPreviewInfo:has-text("重复 1 条")');
  await page.selectOption('#batchResolution', 'replace');
  await page.click('#btnConfirmBatch');
  await page.waitForSelector('#batchModal', { state: 'hidden' });
  const updated = (await status()).state;
  assert.equal(updated.rules.length, 3);
  assert.deepEqual(updated.rules[1], { ...saved.state.rules[1], action: 'proxy', enabled: false });
  await choose(['good.test', { pattern: 'bad host' }]);
  await page.waitForSelector('#toast.show:has-text("第 2 条规则")');
  assert.deepEqual((await status()).state, updated);
  assert.deepEqual(errors, []);
});

test('popup detects HTTP and network failures, filters, adds a selection and undoes it', async t => {
  const port = await localEndpoint(t, 'direct', []);
  const { context, page, status, errors } = await launch();
  t.after(() => context.close());
  const probe = await context.newPage();
  await probe.goto(`http://news.test:${port}/failures`);
  const opened = context.waitForEvent('page');
  await page.evaluate(() => chrome.tabs.create({ active: false, url: 'src/popup/popup.html' }));
  const popup = await opened;
  await popup.waitForSelector('#siteFailures:has-text("HTTP 404")');
  await popup.waitForSelector('[data-filter="failed"]:has-text("失败 2")');
  assert.match(await popup.locator('.resource-row').first().innerText(), /失败 2\/2 · HTTP 404/);
  await popup.click('[data-filter="failed"]');
  assert.equal(await popup.locator('.resource-row').count(), 2);
  assert.match(await popup.locator('[data-host="offline.news.test"]').innerText(), /ERR_|连接|未返回数据/);
  assert.doesNotMatch(JSON.stringify(await page.evaluate(() => chrome.storage.session.get())), /should-not-cache|missing/);
  await popup.locator('[data-host="img.news.test"] input').check();
  await popup.click('#btnProxySelected');
  await popup.waitForSelector('#btnHistory:has-text("批量添加")');
  assert.deepEqual((await status()).state.rules.map(rule => rule.pattern), ['img.news.test']);
  await popup.click('#btnUndo');
  await popup.waitForSelector('#popupUndo', { state: 'hidden' });
  assert.deepEqual((await status()).state.rules, []);
  await probe.goto(`http://news.test:${port}/article`);
  await popup.waitForSelector('[data-filter="failed"]:has-text("失败 0")');
  await assert.rejects(probe.goto(`http://news.test:${port}/missing`), /ERR_HTTP_RESPONSE_CODE_FAILURE/);
  await popup.waitForSelector('#siteFailures:has-text("HTTP 404")');
  await assert.rejects(probe.goto(`http://news.test:${port}/offline`));
  await popup.waitForSelector('#siteFailures:has-text("服务器未返回数据")');
  assert.deepEqual(errors, []);
});

test('popup recovers from a temporary background status failure with automatic retry', async t => {
  const { popup, errors } = await openConnectionPopup(t, 1);
  await popup.locator('#masterSwitch:enabled').waitFor();
  assert.equal(await popup.evaluate(() => window.statusCalls.length), 2);
  await popup.locator('#connectionPanel').waitFor({ state: 'hidden' });
  assert.deepEqual(errors, []);
});

test('a lost write response refreshes status without replaying the change', async t => {
  const { popup, errors } = await openConnectionPopup(t, 0);
  await popup.locator('#masterSwitch:enabled').waitFor();
  await popup.evaluate(() => {
    const send = chrome.runtime.sendMessage;
    window.writes = 0;
    chrome.runtime.sendMessage = async message => {
      if (message.type !== 'CHANGE_CONFIG') return send(message);
      window.writes++;
      await send(message);
      throw new Error('The message port closed before a response was received.');
    };
  });
  await popup.locator('.master-switch').click();
  await popup.locator('#disabledPanel').waitFor();
  await popup.locator('#toast:has-text("后台服务")').waitFor();
  assert.equal(await popup.evaluate(() => window.writes), 1);
  assert.deepEqual(errors, []);
});

test('settings recover from a timed-out read and open the original diagnostics tab', async t => {
  const { context, worker, errors } = await launch();
  t.after(() => context.close());
  const page = await context.newPage();
  await page.addInitScript(() => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = () => {
      chrome.runtime.sendMessage = send;
      return new Promise(() => {});
    };
  });
  await page.goto(new URL('/src/options/options.html#diagnostics', worker.url()).href);
  await page.locator('#tab-diagnostics.active').waitFor();
  assert.match(await page.locator('#connectionMessage').textContent(), /正在重试/);
  assert.equal(await page.locator('#connectionPanel').isVisible(), false);
  assert.deepEqual(errors, []);
});

test('popup reports exhausted background retries, logs the failure and reconnects manually', async t => {
  const { popup, errors } = await openConnectionPopup(t);
  await popup.locator('#btnReconnect:enabled').waitFor();
  assert.match(await popup.locator('#connectionPanel').innerText(), /已重试 3 次，仍无法连接后台服务/);
  assert.equal(await popup.locator('#footerSummary').isVisible(), false);
  const calls = await popup.evaluate(() => window.statusCalls);
  assert.equal(calls.length, 4);
  assert.ok(calls[3] - calls[0] >= 1200);
  await popup.waitForFunction(async key => {
    const stored = await chrome.storage.local.get(key);
    return (stored[key] || []).some(entry => /后台/.test(`${entry.error || ''} ${entry.details || ''}`));
  }, ERROR_LOG_KEY, { polling: 50 });
  await popup.evaluate(() => {
    window.remainingFailures = 0;
  });
  await popup.locator('#btnReconnect').click();
  await popup.locator('#masterSwitch:enabled').waitFor();
  await popup.locator('#connectionPanel').waitFor({ state: 'hidden' });
  assert.deepEqual(errors, []);
});

test('reloading the unpacked extension restarts the worker and preserves settings and diagnostics', async t => {
  const { context, popup, page, errors } = await openConnectionPopup(t);
  const readState = page => page.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'GET_STATUS' })).state);
  const saved = await page.evaluate(() => chrome.runtime.sendMessage({
    type: 'CHANGE_CONFIG', change: { type: 'SET_MODE', mode: 'system' },
  }));
  assert.ok(saved.ok, saved.error);
  const before = await readState(page);
  // Chromium requires developer mode to reload an unpacked extension.
  const manager = await context.newPage();
  await manager.goto('chrome://extensions/');
  const toggle = manager.locator('#devMode');
  if (!await toggle.evaluate(el => el.checked)) await toggle.click();
  await popup.bringToFront();
  const [worker] = await Promise.all([
    context.waitForEvent('serviceworker'),
    popup.locator('#btnReloadExtension').click({ noWaitAfter: true }).catch(error => {
      // The extension reload can close this page before Playwright receives the click result.
      if (!popup.isClosed()) throw error;
    }),
  ]);
  const diagnostics = await context.newPage();
  await diagnostics.goto(new URL('/src/options/options.html#diagnostics', worker.url()).href);
  await diagnostics.locator('#errorLogList .error-log-item:has-text("无法连接后台服务")').waitFor();
  assert.deepEqual(await readState(diagnostics), before);
  assert.deepEqual(errors, []);
});

test('clicking the ungrouped title names all its rules across pages and persists after reload', async t => {
  const { context, page, send, status, errors } = await launch();
  t.after(() => context.close());
  const state = createDefaultState();
  state.rules = Array.from({ length: 84 }, (_, i) => ({
    id: `rule-${i}`, pattern: `site-${i}.test`, type: 'domain', action: 'proxy', enabled: true,
  }));
  const saved = await send({ type: 'SAVE_STATE', state });
  assert.ok(saved.ok, saved.error);
  await page.click('[data-tab="groups"]');
  const ungrouped = page.locator('[data-group=""]');
  await ungrouped.getByText(/84 条规则/).waitFor();
  await ungrouped.getByText('未分组', { exact: true }).click();
  assert.equal(await page.inputValue('#groupName'), '未分组');
  await page.fill('#groupName', '取消测试');
  await page.click('#cancelGroup');
  assert.deepEqual((await status()).state, saved.state);
  await ungrouped.getByText('重命名').click();
  await page.fill('#groupName', '  常用网站  ');
  await page.press('#groupName', 'Enter');
  const renamed = page.locator('[data-group="常用网站"]');
  await renamed.waitFor();
  await page.reload();
  await renamed.getByText(/84 条规则/).waitFor();
  await ungrouped.getByText(/^0 条规则/).waitFor();
  assert.deepEqual((await status()).state.rules, saved.state.rules.map(rule => ({ ...rule, group: '常用网站' })));
  await renamed.getByText('查看规则').click();
  assert.equal(await page.inputValue('#ruleFilterGroup'), '常用网站');
  assert.equal(await page.inputValue('#ruleGroup'), '');
  assert.deepEqual(errors, []);
});

test('two simultaneous ungrouped renames require reviewing new members and preserve the draft', async t => {
  const { context, page, send, status, errors } = await launch();
  t.after(() => context.close());
  const add = id => send({ type: 'CHANGE_CONFIG', change: { type: 'ADD_RULES', rules: [
    { id, pattern: `${id}.test`, type: 'domain', action: 'direct', enabled: true },
  ] } });
  assert.ok((await add('original')).ok);
  await page.click('[data-tab="groups"]');
  const other = await context.newPage();
  await other.goto(page.url());
  for (const tab of [page, other]) {
    const ungrouped = tab.locator('[data-group=""]');
    await ungrouped.getByText('original.test').waitFor();
    await ungrouped.getByText('重命名').click();
  }
  await other.fill('#groupName', '娱乐');
  await page.fill('#groupName', '工作');
  await page.click('#saveGroup');
  await other.waitForSelector('[data-group="工作"]');
  const latest = await add('later');
  assert.ok(latest.ok, latest.error);
  const remaining = other.locator('[data-group=""]');
  await remaining.getByText('later.test').waitFor();
  await other.click('#saveGroup');
  await other.waitForSelector('#toast.show:has-text("分组成员已变化")');
  assert.equal(await other.inputValue('#groupName'), '娱乐');
  assert.deepEqual((await status()).state, latest.state);
  await remaining.getByText('重命名').click();
  assert.equal(await other.inputValue('#groupName'), '娱乐');
  await other.click('#saveGroup');
  await other.waitForSelector('[data-group="娱乐"]');
  assert.deepEqual((await status()).state.rules.map(r => [r.id, r.group]), [['later', '娱乐'], ['original', '工作']]);
  assert.deepEqual(errors, []);
});

test('JSON preview and group selectors distinguish legacy names from the ungrouped option', async t => {
  const { context, page, send, status, errors } = await launch();
  t.after(() => context.close());
  const custom = '未分组（自定义）';
  const second = '未分组（自定义 2）';
  const third = '未分组（自定义 3）';
  const saved = await send({ type: 'SAVE_STATE', state: { ...createDefaultState(), groups: ['未分组'] } });
  assert.ok(saved.ok, saved.error);
  await page.waitForFunction(() => document.querySelector('#navGroupCount').textContent === '1');
  await page.setInputFiles('#rulesFileInput', {
    name: 'legacy.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify([
      { pattern: 'legacy.test', group: '未分组' }, { pattern: 'note.test', note: '常用网站 · 未分组' },
      { pattern: 'named.test', group: second }, { pattern: 'ungrouped.test', group: '' },
    ])),
  });
  await page.waitForSelector('#sourceGroup');
  assert.deepEqual(await page.locator('#sourceGroup option').allTextContents(), ['全部分组', '未分组', third, second]);
  await page.selectOption('#sourceGroup', third);
  assert.equal((await page.inputValue('#jsonRulePreview')).split('\n').length, 2);
  await page.selectOption('#sourceGroup', { label: '全部分组' });
  await page.click('#btnConfirmBatch');
  await page.waitForSelector('#batchModal', { state: 'hidden' });
  assert.deepEqual((await status()).state.rules.map(r => r.group), [third, third, second, '']);
  assert.deepEqual(await page.locator('#ruleGroup option').allTextContents(), ['未分组', custom, third, second]);
  await page.click('[data-tab="groups"]');
  assert.equal(await page.locator('#groupList').getByText('未分组', { exact: true }).count(), 1);
  assert.deepEqual(errors, []);
});

test('group controls, shadowed JSON preview, tester priority and history work together', async t => {
  const { context, page, status, errors } = await launch();
  t.after(() => context.close());
  await page.click('[data-tab="groups"]');
  await page.fill('#groupName', '代码托管');
  await page.click('#saveGroup');
  const group = page.locator('[data-group="代码托管"]');
  await group.waitFor();
  await page.click('[data-tab="rules"]');
  await page.fill('#rulePattern', 'github.com');
  await page.selectOption('#ruleGroup', '代码托管');
  await page.click('#btnSubmitRule');
  await page.waitForSelector('.group-tag:has-text("代码托管")');
  await page.setInputFiles('#rulesFileInput', {
    name: 'rules.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify([{ pattern: 'api.github.com', type: 'exact', action: 'direct' }])),
  });
  await page.waitForSelector('#batchAudit:has-text("1 个体检问题")');
  assert.match(await page.inputValue('#jsonRulePreview'), /路由冲突/);
  await page.click('#btnConfirmBatch');
  await page.waitForSelector('.rule-row .issue-text');
  await page.fill('#testerUrlInput', 'api.github.com');
  assert.equal(await page.locator('#testerMatches button').count(), 2);
  await page.selectOption('#auditFilter', 'shadow');
  assert.equal(await page.locator('.rule-row').count(), 1);
  await page.getByText('移至该规则前').click();
  await page.waitForSelector('#testerRoute:has-text("直接连接")');
  await page.selectOption('#auditFilter', 'all');
  await page.check('#selectRules');
  await page.selectOption('#bulkGroup', '代码托管');
  await page.click('#assignGroup');
  await page.waitForSelector('#bulkActions', { state: 'hidden' });
  await page.click('[data-tab="groups"]');
  await group.locator('.switch').click();
  await group.getByText(/分组已暂停/).waitFor();
  const paused = (await status()).state;
  assert.deepEqual(paused.pausedGroups, ['代码托管']);
  assert.ok(paused.rules.every(rule => rule.enabled && rule.group === '代码托管'));
  await page.click('[data-tab="history"]');
  await page.locator('#historyList .record').first().getByText('撤销').click();
  await page.waitForSelector('#historyList:has-text("已撤销")');
  assert.deepEqual((await status()).state.pausedGroups, []);
  await page.click('[data-tab="groups"]');
  await group.getByText('重命名').click();
  await page.fill('#groupName', '开发');
  await page.click('#saveGroup');
  await page.waitForSelector('[data-group="开发"]');
  assert.ok((await status()).state.rules.every(rule => rule.group === '开发'));
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出 JSON', exact: true }).click();
  assert.equal((await download).suggestedFilename(), 'proxypilot-开发.json');
  await page.getByText('查看规则').click();
  assert.equal(await page.inputValue('#ruleFilterGroup'), '开发');
  assert.deepEqual(errors, []);
});

test('subscription preview and refresh preserve overrides and survive bad JSON', async t => {
  let payload = [{ pattern: 'one.test', note: ' 常用网站 · 资料 ' }, 'two.test'];
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(payload ? JSON.stringify(payload) : 'invalid json');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { context, page, status, errors, send } = await launch();
  t.after(() => context.close());
  await page.click('[data-tab="subscriptions"]');
  await page.fill('#feedName', '测试源');
  await page.fill('#feedUrl', `http://127.0.0.1:${server.address().port}/rules.json`);
  await page.click('#saveFeed');
  await page.waitForSelector('#feedSummary:has-text("新增 2")');
  assert.equal((await status()).state.rules.length, 0);
  await page.click('#applyFeed');
  await page.waitForSelector('#feedPreview', { state: 'hidden' });
  const first = (await status()).state;
  assert.equal(first.rules.length, 2);
  assert.equal(first.rules[0].note, '常用网站 · 资料');
  assert.ok(await page.evaluate(() => chrome.alarms.get('proxypilot:subscriptions')));
  const local = await send({ type: 'QUICK_SITE_ACTION', action: 'direct', targetHost: 'one.test', matchType: 'domain' });
  assert.ok(local.ok, local.error);
  payload = ['one.test', 'three.test'];
  await page.getByText('检查更新', { exact: true }).click();
  await page.waitForSelector('#feedSummary:has-text("移除 1 · 跳过 1")');
  await page.click('#applyFeed');
  await page.waitForSelector('#feedPreview', { state: 'hidden' });
  const second = (await status()).state;
  assert.deepEqual(second.rules.map(rule => [rule.pattern, rule.action]), [['one.test', 'direct'], ['three.test', 'proxy']]);
  payload = null;
  await page.getByText('检查更新', { exact: true }).click();
  await page.waitForSelector('#feedList .form-error');
  assert.deepEqual((await status()).state.rules, second.rules);
  // Leave the UI open with the original field order while the worker restarts.
  const client = await context.newCDPSession(page);
  await client.send('ServiceWorker.enable');
  await client.send('ServiceWorker.stopAllWorkers');
  await page.getByText('暂停', { exact: true }).click();
  await page.waitForSelector('#feedList:has-text("已暂停")');
  assert.equal(await page.evaluate(() => chrome.alarms.get('proxypilot:subscriptions')), undefined);
  page.once('dialog', dialog => dialog.accept());
  await page.getByText('连同规则删除', { exact: true }).click();
  await page.waitForSelector('#feedList:has-text("暂无规则订阅")');
  assert.deepEqual((await status()).state.rules.map(rule => rule.pattern), ['one.test']);
  assert.deepEqual(errors, []);
});

test('Chromium extension routing and multi-page configuration', async t => {
  const hits = [];
  const directPort = await localEndpoint(t, 'direct', hits);
  const proxyPort = await localEndpoint(t, 'proxy', hits);
  const { context, page, worker, send, status, errors } = await launch();
  t.after(() => context.close());
  async function change(change) {
    const result = await send({ type: 'CHANGE_CONFIG', change });
    assert.ok(result.ok, result.error);
    return result;
  }
  const probe = await context.newPage();
  async function request(host, path = '/') {
    await probe.goto(`http://${host}:${directPort}${path}`);
    return probe.locator('body').innerText();
  }

  await t.test('fresh install loads ASCII PAC and routes actual traffic', async () => {
    const initial = await status();
    assert.deepEqual(initial.errors, []);
    assert.equal(initial.proxyControl.value.mode, 'pac_script');
    assert.equal(initial.proxyControl.effective, true);
    await change({ type: 'EDIT_PROXY', proxy: { ...initial.state.proxies[0], port: proxyPort } });
    await page.locator('#rulePattern').fill('alpha.test');
    await page.locator('#btnSubmitRule').click();
    await page.waitForSelector('.rule-row');
    assert.equal(await request('alpha.test'), 'proxy');
    assert.equal(await request('other.test'), 'direct');
  });

  await t.test('disabled status survives editing and two open pages merge actions', async () => {
    await page.locator('.rule-row .switch').click();
    await page.waitForSelector('.rule-row.disabled');
    await page.locator('.rule-row .btn-ghost').first().click();
    await page.locator('#ruleNote').fill('changed');
    await page.locator('#btnSubmitRule').click();
    await page.waitForSelector('.rule-row.disabled .rule-note');
    const popup = await context.newPage();
    await popup.goto(new URL('/src/popup/popup.html', worker.url()).href);
    await popup.waitForSelector('.mode-btn.active');
    const result = await send({
      type: 'QUICK_SITE_ACTION', action: 'proxy', targetHost: 'new.test',
      matchType: 'domain', tabUrl: 'https://new.test/',
    });
    assert.ok(result.ok, result.error);
    await page.locator('#sidebarModeSelect').selectOption('global');
    await popup.waitForSelector('[data-mode="global"].active');
    const { state } = await status();
    assert.equal(state.rules.length, 2);
    assert.equal(state.rules[1].enabled, false);
    assert.equal(state.rules[1].note, 'changed');
    await popup.close();
  });

  await t.test('fixed servers bypass apex and subdomains, preserving LAN exemption', async () => {
    const before = await request('example.test');
    assert.equal(before, 'proxy');
    const direct = await send({
      type: 'QUICK_SITE_ACTION', action: 'direct', targetHost: 'example.test',
      matchType: 'domain', tabUrl: 'http://example.test/',
    });
    assert.ok(direct.ok, direct.error);
    assert.equal(await request('example.test'), 'direct');
    assert.equal(await request('www.example.test'), 'direct');
    const conflict = await send({
      type: 'QUICK_SITE_ACTION', action: 'proxy', targetHost: '192.168.1.4',
      matchType: 'exact', tabUrl: 'http://192.168.1.4/',
    });
    assert.equal(conflict.ok, false);
    assert.ok((await status()).state.bypassList.includes('192.168.0.0/16'));
  });

  await t.test('switch back to PAC, HTTPS paths are hidden from rules', async () => {
    const changed = await change({ type: 'SET_MODE', mode: 'auto' });
    assert.equal(changed.proxyControl.value.mode, 'pac_script');
    await change({ type: 'ADD_RULES', rules: [
      { id: 'path', type: 'wildcard', pattern: '*://*.path.test:*/secret/*', action: 'proxy', enabled: true },
    ] });
    assert.equal(await request('app.path.test', '/secret/token'), 'proxy');
    hits.length = 0;
    await assert.rejects(probe.goto(`https://new.test:${directPort}/secret/token`));
    assert.ok(hits.some(([route, host]) => route === 'proxy' && host === `new.test:${directPort}`));
    hits.length = 0;
    await assert.rejects(probe.goto(`https://app.path.test:${directPort}/secret/token`));
    assert.ok(hits.some(([route, host]) => route === 'direct' && host === 'TLS'));
  });

  await t.test('unsaved bypass text and SOCKS form state survive refresh', async () => {
    await page.locator('[data-tab="proxies"]').click();
    await page.locator('#bypassTextarea').fill('draft.test');
    await page.locator('#proxyScheme').selectOption('socks5');
    assert.equal(await page.locator('#proxyUsername').isDisabled(), true);
    await change({ type: 'SET_MODE', mode: 'direct' });
    await page.waitForFunction(() => document.querySelector('#sidebarModeSelect').value === 'direct');
    assert.equal(await page.locator('#bypassTextarea').inputValue(), 'draft.test');
  });
  await t.test('large batches paginate and filtering includes later pages', async () => {
    await page.locator('[data-tab="rules"]').click();
    await page.locator('#btnOpenBatchModal').click();
    const domains = Array.from({ length: 120 }, (_, index) => `batch-${index}.test`);
    await page.locator('#batchTextarea').fill(domains.join('\n'));
    await page.locator('#btnConfirmBatch').click();
    await page.waitForSelector('#nextPage');
    assert.equal(await page.locator('.rule-row').count(), 50);
    await page.locator('#nextPage').click();
    assert.equal(await page.locator('.rule-pattern').first().textContent(), domains[50]);
    await page.locator('#ruleSearchInput').fill(domains[119]);
    assert.equal(await page.locator('.rule-row').count(), 1);
    assert.equal(await page.locator('.rule-pattern').textContent(), domains[119]);
  });

  await t.test('two live forms merge independent edits and preserve conflicting drafts', async () => {
    const second = await context.newPage();
    await second.goto(page.url());
    await second.locator('#ruleSearchInput').fill('batch-119.test');
    for (const tab of [page, second]) await tab.getByText('编辑', { exact: true }).first().click();
    await page.locator('#ruleNote').fill('local note');
    await second.locator('#ruleAction').selectOption('direct');
    await second.locator('#btnSubmitRule').click();
    await page.waitForSelector('#rulesList .pill-direct');
    await page.locator('#btnSubmitRule').click();
    await page.waitForSelector('.rule-note:text("local note")');
    assert.equal((await status()).state.rules.find(r => r.pattern === 'batch-119.test').action, 'direct');
    for (const tab of [page, second]) {
      await tab.locator('[data-tab="proxies"]').click();
      await tab.locator('#proxiesList').getByText('编辑').click();
    }
    await page.locator('#proxyName').fill('my draft');
    await second.locator('#proxyName').fill('saved elsewhere');
    await second.locator('#btnSubmitProxy').click();
    await page.waitForSelector('.proxy-card-name:has-text("saved elsewhere")');
    assert.equal((await status()).state.proxies[0].name, 'saved elsewhere');
    await page.locator('#btnSubmitProxy').click();
    await page.waitForSelector('#toast.show:text("其他页面")');
    assert.equal(await page.locator('#proxyName').inputValue(), 'my draft');
    assert.equal((await status()).state.proxies[0].name, 'saved elsewhere');
    await second.close();
  });

  await t.test('cross-batch exception preview offers skip and replace and changes traffic', async () => {
    await change({ type: 'SET_MODE', mode: 'auto' });
    await page.locator('[data-tab="rules"]').click();
    assert.equal(await request('batch-1.test'), 'proxy');
    for (const resolution of ['skip', 'replace']) {
      await page.locator('#btnOpenBatchModal').click();
      await page.locator('#batchTextarea').fill('@@||batch-1.test');
      assert.match(await page.locator('#batchPreviewInfo').innerText(), /冲突 1 条/);
      await page.locator('#batchResolution').selectOption(resolution);
      await page.locator('#btnConfirmBatch').click();
      await page.waitForSelector('#batchModal', { state: 'hidden' });
      assert.equal(await request('batch-1.test'), resolution === 'skip' ? 'proxy' : 'direct');
    }
  });

  await t.test('direct shortcut and loopback protection agree with real requests', async () => {
    await change({ type: 'SET_MODE', mode: 'direct' });
    await change({ type: 'SET_DEFAULT_ACTION', action: 'proxy' });
    const shortcut = { type: 'QUICK_SITE_ACTION', targetHost: 'one.test', tabUrl: 'http://one.test/' };
    const direct = await send({ ...shortcut, action: 'direct' });
    assert.equal(direct.state.mode, 'direct');
    assert.equal(await request('other.test'), 'direct');
    const proxy = await send({ ...shortcut, action: 'proxy' });
    assert.equal(proxy.state.autoDefaultAction, 'direct');
    assert.equal(await request('one.test'), 'proxy');
    assert.equal(await request('other.test'), 'direct');
    await change({ type: 'SET_BYPASS', entries: [], original: proxy.state.bypassList });
    await change({ type: 'SET_DEFAULT_ACTION', action: 'proxy' });
    for (const mode of ['auto', 'global']) {
      await change({ type: 'SET_MODE', mode });
      await page.locator('#testerUrlInput').fill(`http://127.0.0.1:${directPort}/${mode}`);
      await page.waitForSelector('#testerResult:has-text("内置直连")');
      assert.equal(await request('127.0.0.1'), 'direct');
      assert.equal(await request('other.test'), 'proxy');
    }
    const { state } = await change({ type: 'SET_MODE', mode: 'auto' });
    const blocked = await send({ type: 'CHANGE_CONFIG', change: { type: 'DELETE_PROXY', id: state.activeProxyId } });
    assert.match(blocked.error, /默认走代理/);
    assert.equal(await request('other.test'), 'proxy');
  });

  await t.test('deleting the default node requires a replacement and migrates bound rules', async () => {
    const { state } = await status();
    await change({ type: 'ADD_PROXY', proxy: { ...state.proxies[0], id: 'spare', name: 'spare' } });
    await change({ type: 'EDIT_RULE', rule: { id: state.rules[0].id, proxyId: state.activeProxyId } });
    await page.locator('[data-tab="proxies"]').click();
    await page.locator('.proxy-card.is-default .btn-danger').click();
    assert.match(await page.locator('#deleteProxyInfo').innerText(), /当前默认节点/);
    await page.locator('#replacementId').selectOption('spare');
    await page.locator('#deleteProxyDialog .btn-danger').click();
    await page.waitForFunction(() => document.querySelector('#navProxyCount').textContent === '1');
    const updated = (await status()).state;
    assert.equal(updated.activeProxyId, 'spare');
    assert.equal(updated.rules[0].proxyId, 'spare');
  });

  await t.test('local proxy identity stays consistent after attempted same-address account switch', async () => {
    const { state } = await status();
    state.mode = 'global';
    state.rules = [];
    state.proxies = ['first', 'second'].map(id => ({
      ...state.proxies[0], id, username: id, password: 'local-test',
    }));
    state.activeProxyId = 'second';
    const saved = await send({ type: 'SAVE_STATE', state });
    assert.ok(saved.ok, saved.error);
    await probe.goto('http://auth.test/');
    assert.equal(await probe.locator('body').innerText(), 'second');
    const swap = await send({ type: 'CHANGE_CONFIG', change: { type: 'SET_ACTIVE_PROXY', id: 'first' } });
    assert.match(swap.error, /缓存/);
    assert.equal((await status()).state.activeProxyId, 'second');
    await probe.goto('http://new.auth.test/');
    assert.equal(await probe.locator('body').innerText(), 'second');
    const otherPort = await localEndpoint(t, 'proxy', hits);
    await change({ type: 'EDIT_PROXY', proxy: { id: 'first', port: otherPort } });
    await change({ type: 'SET_ACTIVE_PROXY', id: 'first' });
    await probe.goto('http://other.auth.test/');
    assert.equal(await probe.locator('body').innerText(), 'first');
  });
  assert.deepEqual(errors, []);
});

test('restart preserves legacy bypass routes and permits fresh authentication', async t => {
  const profile = mkdtempSync(join(tmpdir(), 'proxypilot-profile-'));
  const directPort = await localEndpoint(t, 'direct', []);
  const proxyPort = await localEndpoint(t, 'proxy', []);
  const state = createDefaultState();
  state.mode = 'global';
  state.bypassList = [`office.test:${directPort}`, 'https://portal.test', 'fd00::/8', '*.example.org'];
  state.proxies[0].port = proxyPort;
  state.proxies[0].username = 'first';
  state.proxies[0].password = 'local-test';
  let browser;
  try {
    browser = await launch(profile);
    assert.ok((await browser.send({ type: 'SAVE_STATE', state })).ok);
    await browser.page.goto('http://auth.test/');
    assert.equal(await browser.page.locator('body').innerText(), 'first');
    await browser.worker.evaluate(({ key, state }) => chrome.storage.local.set({ [key]: state }),
      { key: STORAGE_KEY, state: { ...state, legacy: true } });
    await browser.context.close();
    browser = await launch(profile);
    const current = await browser.status();
    assert.deepEqual(current.state.bypassList, state.bypassList);
    assert.ok(current.proxyControl.effective);
    const stored = await browser.page.evaluate(key => chrome.storage.local.get(key), STORAGE_KEY);
    assert.equal(stored[STORAGE_KEY].legacy, true);
    const probe = await browser.context.newPage();
    state.proxies[0].username = 'second';
    state.autoDefaultAction = 'proxy';
    for (const mode of ['global', 'auto']) {
      const result = await browser.send({ type: 'SAVE_STATE', state: { ...state, mode } });
      assert.ok(result.ok, result.error);
      await probe.goto(`http://office.test:${directPort}/${mode}`);
      assert.equal(await probe.locator('body').innerText(), 'direct');
      await probe.goto(`http://portal.test:${directPort}/${mode}`);
      assert.equal(await probe.locator('body').innerText(), 'proxy');
      await probe.goto(`http://auth.test/${mode}`);
      assert.equal(await probe.locator('body').innerText(), 'second');
    }
  } finally {
    await browser?.context.close();
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
});
