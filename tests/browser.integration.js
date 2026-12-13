import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createDefaultState } from '../src/core/defaults.js';
import { STORAGE_KEY } from '../src/core/storage.js';

async function localEndpoint(t, label, hits) {
  const server = http.createServer((req, res) => {
    hits.push([label, req.headers.host]);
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

async function launch(profile = '') {
  const ext = process.cwd();
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    executablePath: process.env.CHROMIUM_PATH,
    headless: true,
    args: [
      `--disable-extensions-except=${ext}`, `--load-extension=${ext}`,
      '--disable-background-networking',
      '--host-resolver-rules=MAP *.test 127.0.0.1,MAP * ~NOTFOUND,EXCLUDE 127.0.0.1',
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
