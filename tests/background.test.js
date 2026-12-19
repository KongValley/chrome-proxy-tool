import assert from 'node:assert/strict';
import test from 'node:test';
import { createDefaultState, normalizeState } from '../src/core/defaults.js';
import { changeConfig } from '../src/core/config.js';
import { historyEntry } from '../src/core/history.js';
import { ERROR_LOG_KEY, HISTORY_KEY, STORAGE_KEY, appendError, clearErrors, loadErrors } from '../src/core/storage.js';

async function setup(t, sessionQuota = 10485760, startupEvent) {
  const storage = { [STORAGE_KEY]: createDefaultState() };
  const calls = [];
  const status = { levelOfControl: 'controlled_by_this_extension', value: { mode: 'direct' } };
  storage[STORAGE_KEY].mode = 'direct';
  let handleMessage;
  let handleAuth;
  let installed;
  let startup;
  let clickMenu;
  let onRequest;
  let onCommitted;
  const frames = new Map();
  let onTabRemoved;
  const session = {};
  const menus = new Map();
  const alarms = new Map();
  let alarmHandler;
  const unused = { addListener() {} };
  const settings = {
    async get() { return structuredClone(status); },
    async clear({ scope }) {
      assert.equal(scope, 'regular');
      calls.push('clear');
      if (status.levelOfControl === 'controlled_by_this_extension') {
        status.levelOfControl = 'controllable_by_this_extension';
        status.value = { mode: 'system' };
      }
    },
    async set({ value }) {
      calls.push(value.mode);
      status.levelOfControl = 'controlled_by_this_extension';
      status.value = structuredClone(value);
    },
  };
  const local = {
    async get(key) { return { [key]: structuredClone(storage[key]) }; },
    async set(data) { Object.assign(storage, structuredClone(data)); },
  };
  globalThis.chrome = {
    alarms: {
      onAlarm: { addListener(fn) { alarmHandler = fn; } },
      get: async name => alarms.get(name),
      create: async (name, info) => alarms.set(name, { name, ...info }),
      clear: async name => alarms.delete(name),
    },
    runtime: {
      onInstalled: { addListener(fn) { installed = fn; } },
      onStartup: startupEvent ?? { addListener(fn) { startup = fn; } },
      onMessage: { addListener(fn) { handleMessage = fn; } },
    },
    proxy: { settings, onProxyError: unused },
    storage: { local, session: {
      QUOTA_BYTES: sessionQuota,
      async get(keys) {
        if (keys === null) return structuredClone(session);
        return Object.fromEntries([].concat(keys).map(key => [key, structuredClone(session[key])]));
      },
      async set(values) { Object.assign(session, structuredClone(values)); },
      async remove(keys) { for (const key of [].concat(keys)) delete session[key]; },
    } },
    tabs: {
      onActivated: unused, onUpdated: unused, query: async () => [],
      onRemoved: { addListener(fn) {
        onTabRemoved = tabId => {
          frames.delete(tabId);
          fn(tabId);
        };
      } },
    },
    contextMenus: {
      onClicked: { addListener(fn) { clickMenu = fn; } },
      async removeAll() { menus.clear(); },
      create(menu) { menus.set(menu.id, menu); },
    },
    webRequest: {
      onAuthRequired: { addListener(fn) { handleAuth = fn; } },
      onBeforeRequest: { addListener(fn) { onRequest = fn; } },
    },
    webNavigation: {
      onCommitted: { addListener(fn) { onCommitted = fn; } },
      getFrame: async ({ tabId }) => frames.get(tabId),
      getAllFrames: async ({ tabId }) => [frames.get(tabId)].filter(Boolean),
    },
  };
  t.after(() => { delete globalThis.chrome; });
  await import(`../src/background/service-worker.js?case=${encodeURIComponent(t.name)}`);
  const send = msg => new Promise(resolve => handleMessage(msg, {}, resolve));
  const change = change => send({ type: 'CHANGE_CONFIG', change });
  const auth = details => new Promise(resolve => handleAuth(details, resolve));
  function commit(tabId, documentId, url, frameId = 0, parentDocumentId, parentFrameId = 0) {
    if (!frameId) frames.set(tabId, { documentId, frameId, url });
    onCommitted({ tabId, documentId, url, frameId, parentDocumentId, parentFrameId });
  }
  return { change, send, auth, status, calls, local, settings, storage, installed, startup, clickMenu,
    menus, onRequest, onTabRemoved, commit, session, alarms, alarmHandler };
}

test('resource shortcuts validate the page and all observed ports before updating an exact rule', async t => {
  const { change, send, onRequest, onTabRemoved, storage, commit } = await setup(t);
  const tab = { id: 7, url: 'https://www.news.test/' };
  chrome.tabs.get = async () => tab;
  const request = (type, url) => onRequest({ tabId: tab.id, type, url, frameId: 0, documentId: 'first' });
  commit(tab.id, 'first', tab.url);
  request('image', 'https://img.test/avatar.png');
  request('script', 'https://img.test:444/app.js');
  const shortcut = {
    type: 'QUICK_SITE_ACTION', targetHost: 'img.test', matchType: 'exact', resource: true,
    action: 'proxy', tabId: tab.id, tabUrl: tab.url, documentId: 'first',
  };
  const original = storage[STORAGE_KEY].bypassList;
  assert.ok((await change({ type: 'SET_BYPASS', original, entries: ['img.test:444'] })).ok);
  assert.match((await send(shortcut)).error, /img.test:444/);
  assert.equal(storage[STORAGE_KEY].rules.length, 0);
  assert.ok((await change({ type: 'SET_BYPASS', original: ['img.test:444'], entries: [] })).ok);
  const result = await send(shortcut);
  assert.ok(result.ok, result.error);
  assert.equal(result.evaluation.route, 'direct');
  assert.equal(result.state.rules[0].type, 'exact');
  commit(tab.id, 'second', tab.url);
  onRequest({ tabId: tab.id, type: 'image', url: 'https://img.test/2', frameId: 0, documentId: 'second' });
  assert.match((await send(shortcut)).error, /页面请求已变化/);
  onTabRemoved(tab.id);
});

test('batch resource shortcut adds exact proxy rules and skips bypass or implicit conflicts', async t => {
  const { change, send, onRequest, storage, commit } = await setup(t);
  const tab = { id: 8, url: 'https://www.news.test/' };
  chrome.tabs.get = async () => tab;
  const request = (type, url) => onRequest({ tabId: tab.id, type, url, frameId: 0, documentId: 'first' });
  commit(tab.id, 'first', tab.url);
  request('image', 'https://img.test/avatar.png');
  request('script', 'https://cdn.test/app.js');
  request('image', 'https://office.test:444/photo.png');
  request('image', 'http://127.0.0.1/pixel.gif');
  const original = storage[STORAGE_KEY].bypassList;
  assert.ok((await change({ type: 'SET_BYPASS', original, entries: [...original, 'office.test:444'] })).ok);
  const batch = {
    type: 'QUICK_SITE_ACTION', operation: 'upsert', action: 'proxy',
    resourceHosts: ['img.test', 'cdn.test', 'office.test', '127.0.0.1'],
    tabId: tab.id, tabUrl: tab.url, documentId: 'first', expectedMode: 'direct',
  };
  assert.match((await send({ ...batch, documentId: 'old' })).error, /页面请求已变化/);
  assert.match((await send({ ...batch, expectedMode: 'global' })).error, /工作模式已变化/);
  assert.equal(storage[STORAGE_KEY].rules.length, 0);
  const result = await send(batch);
  assert.ok(result.ok, result.error);
  assert.equal(result.added, 2);
  assert.equal(result.switchedMode, true);
  assert.deepEqual(result.skipped.map(item => item.host).sort(), ['127.0.0.1', 'office.test']);
  assert.equal(storage[STORAGE_KEY].mode, 'auto');
  assert.equal(storage[STORAGE_KEY].autoDefaultAction, 'direct');
  assert.deepEqual(
    storage[STORAGE_KEY].rules.map(r => [r.type, r.pattern, r.action]).sort(),
    [['exact', 'cdn.test', 'proxy'], ['exact', 'img.test', 'proxy']]
  );
  assert.match(result.skipped.find(item => item.host === 'office.test').reason, /office\.test:444/);
});

test('batch resource proxy reloads only when autoReloadOnBatchProxy is enabled', async t => {
  const { change, send, onRequest, commit } = await setup(t);
  const tab = { id: 9, url: 'https://www.news.test/' };
  chrome.tabs.get = async () => tab;
  const reloaded = [];
  chrome.tabs.reload = async tabId => { reloaded.push(tabId); };
  const request = url => onRequest({ tabId: tab.id, type: 'image', url, frameId: 0, documentId: 'first' });
  commit(tab.id, 'first', tab.url);
  request('https://one.test/a.png');
  request('https://two.test/b.png');
  const batch = (hosts, expectedMode) => ({
    type: 'QUICK_SITE_ACTION', operation: 'upsert', action: 'proxy', resourceHosts: hosts,
    tabId: tab.id, tabUrl: tab.url, documentId: 'first', expectedMode,
  });
  await change({ type: 'SET_PREFERENCES', settings: { autoReloadOnToggle: true } });
  const first = await send(batch(['one.test'], 'direct'));
  assert.ok(first.ok, first.error);
  assert.deepEqual(reloaded, []);
  await change({ type: 'SET_PREFERENCES', settings: { autoReloadOnBatchProxy: true } });
  const second = await send(batch(['two.test'], 'auto'));
  assert.ok(second.ok, second.error);
  assert.deepEqual(reloaded, [tab.id]);
});

test('page requests are isolated by tab and ignore late requests after a same-origin navigation', async t => {
  const { onRequest, onTabRemoved, send, commit } = await setup(t);
  const tab = { id: 4, url: 'https://news.test/' };
  chrome.tabs.query = async () => [tab];
  const image = (tabId, documentId, host) => onRequest({
    tabId, documentId, frameId: 0, type: 'image', url: `https://${host}/photo.png`,
  });
  const status = () => send({ type: 'GET_STATUS', includeRequests: true });
  commit(4, 'old', tab.url);
  commit(5, 'other', tab.url);
  image(4, 'old', 'img.test');
  image(5, 'other', 'other.test');
  assert.deepEqual((await status()).pageRequests.origins, { 'https://img.test': { types: ['image'] } });
  commit(4, 'child', 'https://child.test', 2, 'old');
  commit(4, 'new', tab.url);
  onRequest({ tabId: 4, frameId: 2, documentId: 'child', type: 'image', url: 'https://old-child.test/i' });
  image(4, 'old', 'late.test');
  image(4, 'new', 'next.test');
  assert.deepEqual((await status()).pageRequests.origins, { 'https://next.test': { types: ['image'] } });
  onTabRemoved(4);
  onTabRemoved(5);
  assert.equal((await status()).pageRequests, null);
});

test('resource cache respects the global budget and retries quota errors without removing proxy session data', async t => {
  const { commit, session, onRequest } = await setup(t, 8192);
  session['auth:test'] = 'reserved';
  const saved = chrome.storage.session.set;
  const attempts = [];
  let markFlushed;
  const flushed = new Promise(resolve => { markFlushed = resolve; });
  chrome.storage.session.set = async values => {
    attempts.push(Object.keys(values));
    if (attempts.length === 1) throw new Error('QUOTA_BYTES exceeded');
    await saved(values);
    markFlushed();
  };
  for (let tabId = 1; tabId <= 12; tabId++) {
    const documentId = `doc-${tabId}`;
    commit(tabId, documentId, 'https://news.test/');
    onRequest({ tabId, documentId, frameId: 0, type: 'image', url: `https://img${tabId}.test/photo` });
  }
  await flushed;
  assert.ok(attempts[0].length < 12);
  assert.ok(attempts[1].length < attempts[0].length);
  assert.ok(session['pageRequests:doc-12']);
  assert.equal(session['auth:test'], 'reserved');
});

test('auto reload failure reports a retryable error after saving the rule', async t => {
  const { change, send, storage } = await setup(t);
  await change({ type: 'SET_PREFERENCES', settings: { autoReloadOnToggle: true } });
  chrome.tabs.reload = async () => { throw new Error('tab unavailable'); };
  const result = await send({
    type: 'QUICK_SITE_ACTION', targetHost: 'news.test', action: 'proxy', tabId: 3, tabUrl: 'https://news.test/',
  });
  assert.ok(result.ok && result.changed);
  assert.equal(result.reloadError, 'tab unavailable');
  assert.equal(storage[STORAGE_KEY].rules[0].pattern, 'news.test');
});

test('rejected settings and failed persistence never report success or replace the saved mode', async t => {
  const { change, send, local, settings, status, calls, storage } = await setup(t);
  const original = settings.set;
  settings.set = async () => { throw new Error('set rejected'); };
  const failure = await change({ type: 'SET_MODE', mode: 'auto' });
  assert.equal(failure.ok, false);
  assert.match(failure.error, /set rejected/);
  assert.equal((await send({ type: 'GET_STATUS' })).state.mode, 'direct');
  settings.set = original;
  const save = local.set;
  local.set = data => {
    if (data[STORAGE_KEY]) throw new Error('quota exceeded');
    return save(data);
  };
  const result = await change({ type: 'SET_MODE', mode: 'global' });
  assert.equal(result.ok, false);
  assert.deepEqual(calls, ['fixed_servers', 'direct']);
  assert.equal(status.value.mode, 'direct');
  assert.equal(storage[STORAGE_KEY].mode, 'direct');
  assert.equal((await loadErrors()).length, 2);
});

test('the master switch is local and survives config edits, imports and undo', async t => {
  const { change, send, calls, storage, menus, startup, status } = await setup(t);
  delete storage[STORAGE_KEY].enabled;
  await startup();
  assert.ok(menus.size);
  assert.equal((await send({ type: 'GET_STATUS' })).state.enabled, true);
  assert.equal((await change({ type: 'SET_ENABLED', enabled: 'false' })).ok, false);
  const off = await change({ type: 'SET_ENABLED', enabled: false });
  assert.equal(off.state.mode, 'direct');
  assert.equal(off.proxyControl.effective, false);
  assert.equal(menus.size, 0);
  const shortcut = await send({ type: 'QUICK_SITE_ACTION', targetHost: 'x.test', action: 'proxy' });
  assert.equal(shortcut.ok, false);
  const imported = await send({ type: 'SAVE_STATE', state: createDefaultState() });
  assert.equal(imported.state.enabled, false);
  assert.equal(imported.state.mode, 'auto');
  const edit = await change({ type: 'SET_MODE', mode: 'global' });
  assert.equal((await send({ type: 'UNDO', id: edit.undoId })).state.mode, 'auto');
  assert.deepEqual(calls, ['clear']);
  status.levelOfControl = 'controlled_by_other_extensions';
  assert.equal((await change({ type: 'SET_ENABLED', enabled: true })).ok, false);
  assert.equal(storage[STORAGE_KEY].enabled, false);
  assert.equal(menus.size, 0);
  status.levelOfControl = 'controllable_by_this_extension';
  const on = await change({ type: 'SET_ENABLED', enabled: true });
  assert.equal(on.proxyControl.effective, true);
  assert.deepEqual(calls, ['clear', 'pac_script']);
  assert.ok(menus.size);
});

test('failed master switch writes roll Chrome control back in both directions', async t => {
  const { change, send, local, status, calls, storage } = await setup(t);
  const save = local.set;
  const reject = data => {
    if (data[STORAGE_KEY]) throw new Error('write failed');
    return save(data);
  };
  local.set = reject;
  assert.equal((await change({ type: 'SET_ENABLED', enabled: false })).ok, false);
  assert.deepEqual(calls, ['clear', 'direct']);
  assert.equal(storage[STORAGE_KEY].enabled, true);
  assert.equal((await send({ type: 'GET_STATUS' })).proxyControl.effective, true);
  local.set = save;
  assert.ok((await change({ type: 'SET_ENABLED', enabled: false })).ok);
  local.set = reject;
  assert.equal((await change({ type: 'SET_ENABLED', enabled: true })).ok, false);
  assert.equal(status.levelOfControl, 'controllable_by_this_extension');
  assert.equal(storage[STORAGE_KEY].enabled, false);
  assert.deepEqual(calls.slice(-2), ['direct', 'clear']);
});

test('switching off cancels subscriptions and stops request tracking and proxy auth', async t => {
  const { change, send, auth, session, commit, onRequest, alarms, alarmHandler, storage } = await setup(t);
  const feed = { id: 'a', name: '站点', url: 'https://feed.test/', interval: 1, group: '', enabled: true, autoApply: true };
  const state = storage[STORAGE_KEY];
  state.mode = 'global';
  state.proxies[0].username = 'account';
  await change({ type: 'SAVE_SUBSCRIPTION', feed, original: null });
  const tab = { id: 1, url: 'https://site.test/' };
  chrome.tabs.query = async () => [tab];
  const details = { isProxy: true, url: tab.url, requestId: 'req', challenger: { host: '127.0.0.1', port: 7890 } };
  assert.equal((await auth(details)).authCredentials.username, 'account');
  const request = host => onRequest({ tabId: tab.id, frameId: 0, documentId: 'doc', type: 'image', url: 'https://' + host });
  commit(tab.id, 'doc', tab.url);
  request('first.test');
  const status = () => send({ type: 'GET_STATUS', includeRequests: true });
  assert.ok((await status()).pageRequests.origins['https://first.test']);
  let started;
  const downloading = new Promise(resolve => { started = resolve; });
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = (_, { signal }) => new Promise((resolve, reject) => {
    started(signal);
    signal.addEventListener('abort', () => reject(signal.reason));
  });
  const checking = alarmHandler([...alarms.values()][0]);
  const signal = await downloading;
  assert.ok((await change({ type: 'SET_ENABLED', enabled: false })).ok);
  assert.ok(signal.aborted);
  await checking;
  assert.equal(alarms.size, 0);
  assert.equal((await send({ type: 'CHECK_SUBSCRIPTION', id: feed.id })).ok, false);
  assert.deepEqual(await auth(details), {});
  request('disabled.test');
  const off = await status();
  assert.equal(off.pageRequests, undefined);
  assert.equal(off.evaluation, null);
  assert.equal(off.state.subscriptions[0].check, null);
  assert.ok(session['auth:http://127.0.0.1:7890']);
  assert.ok((await change({ type: 'SET_ENABLED', enabled: true })).ok);
  assert.equal(alarms.size, 1);
  assert.deepEqual((await status()).pageRequests.origins, {});
});

test('serial writes preserve independent changes and preferences skip proxy application', async t => {
  const { change, send, calls } = await setup(t);
  const results = await Promise.all([
    send({ type: 'QUICK_SITE_ACTION', targetHost: 'alpha.test', action: 'proxy', tabUrl: 'https://alpha.test/' }),
    change({ type: 'SET_MODE', mode: 'global' }),
    change({ type: 'SET_PREFERENCES', settings: { autoReloadOnToggle: true } }),
  ]);
  assert.ok(results.every(r => r.ok));
  assert.deepEqual(calls, ['pac_script', 'fixed_servers']);
  const { state } = await send({ type: 'GET_STATUS' });
  assert.equal(state.rules[0].pattern, 'alpha.test');
  assert.equal(state.mode, 'global');
  assert.equal(state.settings.autoReloadOnToggle, true);
});

test('readback detects an outdated PAC even when the mode is correct', async t => {
  const { change, send, status, settings } = await setup(t);
  assert.equal((await change({ type: 'SET_MODE', mode: 'auto' })).ok, true);
  const original = status.value.pacScript.data;
  const write = settings.set;
  settings.set = async ({ value }) => {
    if (value.pacScript.data === original) return write({ value });
    status.value.pacScript.data = 'stale';
  };
  const result = await change({ type: 'SET_DEFAULT_ACTION', action: 'proxy' });
  assert.equal(result.ok, false);
  assert.equal(status.value.pacScript.data, original);
  assert.equal((await send({ type: 'GET_STATUS' })).state.autoDefaultAction, 'direct');
});

test('proxy auth requires distinct endpoints for simultaneous accounts and pins supplied identity', async t => {
  const { send, auth, status } = await setup(t);
  const state = createDefaultState();
  state.proxies = ['first', 'second'].map(id => ({ ...state.proxies[0], id, username: id }));
  state.activeProxyId = 'second';
  state.autoDefaultAction = 'proxy';
  state.rules = [{ id: 'one', type: 'exact', pattern: 'a.test', enabled: true, action: 'proxy', proxyId: 'first' }];
  assert.match((await send({ type: 'SAVE_STATE', state })).error, /区分账号/);
  state.proxies[0].port = 7891;
  assert.ok((await send({ type: 'SAVE_STATE', state })).ok);
  const details = {
    isProxy: true, requestId: '1', url: 'https://b.test/', challenger: { host: '127.0.0.1', port: 7890 },
  };
  assert.equal((await auth(details)).authCredentials.username, 'second');
  const other = { ...details, requestId: '2', url: 'https://a.test/', challenger: { host: '127.0.0.1', port: 7891 } };
  assert.equal((await auth(other)).authCredentials.username, 'first');
  state.proxies[1].password = 'changed';
  assert.match((await send({ type: 'SAVE_STATE', state })).error, /缓存/);
  state.proxies[1].password = '';
  const direct = { ...state, proxies: [], activeProxyId: null, rules: [], mode: 'direct', autoDefaultAction: 'direct' };
  assert.ok((await send({ type: 'SAVE_STATE', state: direct })).ok);
  const recreated = { ...state.proxies[1], id: 'new', username: 'recreated' };
  const replacement = { ...state, rules: [], proxies: [recreated], activeProxyId: 'new' };
  assert.match((await send({ type: 'SAVE_STATE', state: replacement })).error, /缓存/);
  assert.ok((await send({ type: 'SAVE_STATE', state })).ok);
  status.levelOfControl = 'controlled_by_other_extensions';
  assert.deepEqual(await auth({ ...details, requestId: '3' }), {});
  assert.equal((await send({ type: 'SAVE_STATE', state })).ok, false);
});

test('startup preserves legacy entries and unrelated changes do not remove them', async t => {
  const { storage, startup, change, send } = await setup(t);
  const entries = ['office.test:443', 'https://portal.test', 'fd00::/8', '*.example.org', 'unknown/entry'];
  storage[STORAGE_KEY].bypassList = entries;
  storage[STORAGE_KEY].legacy = true;
  await startup();
  assert.equal(storage[STORAGE_KEY].legacy, true);
  assert.ok((await change({ type: 'SET_MODE', mode: 'global' })).ok);
  assert.deepEqual(storage[STORAGE_KEY].bypassList, entries);
  assert.match((await send({ type: 'GET_STATUS' })).errors[0].details, /unknown/);
  assert.equal((await change({ type: 'SET_BYPASS', entries: ['bad/entry'], original: entries })).ok, false);
});

test('install, update and browser startup failures carry phases, redact data and deduplicate', async t => {
  const { installed, startup, local, settings, send } = await setup(t);
  const get = local.get;
  local.get = async key => {
    if (key === STORAGE_KEY) {
      throw new Error('read https://alice:hunter2@proxy.test/state?token=abc123 password=hunter2');
    }
    return get(key);
  };
  await installed({ reason: 'install' });
  await installed({ reason: 'install' });
  let errors = await loadErrors();
  assert.equal(errors.length, 1);
  assert.equal(errors[0].error, '后台初始化失败（安装）');
  assert.equal(errors[0].count, 2);
  assert.equal(errors[0].details, 'read [地址已隐藏] [凭据已隐藏]');
  assert.doesNotMatch(errors[0].details, /alice|hunter2|proxy\.test|abc123/);

  local.get = get;
  assert.ok((await send({ type: 'GET_STATUS' })).ok);
  const settingsGet = settings.get;
  settings.get = async () => { throw new Error('proxy control denied'); };
  await installed({ reason: 'update' });
  await startup();
  errors = await loadErrors();
  assert.deepEqual(errors.map(item => item.error), [
    '后台初始化失败（浏览器启动）',
    '后台初始化失败（更新）',
    '后台初始化失败（安装）',
  ]);
  assert.equal(errors[0].details, 'proxy control denied');
  settings.get = settingsGet;
});

test('ordinary wake records first-load failures and diagnostic write failures stay isolated', async t => {
  t.mock.method(console, 'error', () => {});
  const { send, startup, local, storage, menus } = await setup(t);
  const get = local.get;
  const failure = new Error('load failed for https://user:secret@example.test/state?token=abc123');
  local.get = async key => {
    if (key === STORAGE_KEY) throw failure;
    return get(key);
  };
  assert.equal((await send({ type: 'GET_STATUS' })).error, failure.message);
  assert.equal((await send({ type: 'GET_STATUS' })).error, failure.message);
  let errors = await loadErrors();
  assert.equal(errors.length, 1);
  assert.equal(errors[0].error, '后台初始化失败（普通唤醒）');
  assert.equal(errors[0].count, 2);
  assert.doesNotMatch(errors[0].details, /user|secret|example\.test|abc123/);

  const set = local.set;
  local.set = async data => {
    if (Object.hasOwn(data, ERROR_LOG_KEY)) throw new Error('diagnostic quota exceeded');
    return set(data);
  };
  local.get = get;
  storage[STORAGE_KEY].bypassList.push('unknown/entry');
  await startup();
  assert.ok(menus.size);
  assert.ok(storage[STORAGE_KEY].bypassList.includes('unknown/entry'));
});

test('synchronous startup listener registration failures do not block other listeners', async t => {
  const { send } = await setup(t, 10485760, {
    addListener() { throw new Error('startup hook unavailable'); },
  });
  await new Promise(resolve => setImmediate(resolve));
  const errors = await loadErrors();
  assert.equal(errors.length, 1);
  assert.equal(errors[0].error, '后台初始化失败（浏览器启动）');
  assert.equal(errors[0].details, 'startup hook unavailable');
  assert.equal((await send({ type: 'GET_STATUS' })).ok, true);
});

test('direct and system shortcuts respect current mode and the context menu warning', async t => {
  const { change, send, calls, menus, clickMenu, startup } = await setup(t);
  await startup();
  await change({ type: 'SET_DEFAULT_ACTION', action: 'proxy' });
  await change({ type: 'SET_PREFERENCES', settings: { autoReloadOnToggle: true } });
  const shortcut = { type: 'QUICK_SITE_ACTION', targetHost: 'x.test', action: 'direct', tabUrl: 'https://x.test/', tabId: 1 };
  assert.equal((await send(shortcut)).changed, false);
  assert.equal(menus.get('proxypilot_direct_site_direct').enabled, false);
  assert.deepEqual(calls, []);
  await change({ type: 'SET_MODE', mode: 'system' });
  assert.match((await send(shortcut)).error, /退出系统代理/);
  assert.match(menus.get('proxypilot_direct_site_system').title, /退出系统代理/);
  await clickMenu({ menuItemId: 'proxypilot_direct_site_system', pageUrl: shortcut.tabUrl });
  const { state } = await send({ type: 'GET_STATUS' });
  assert.equal(state.mode, 'auto');
  assert.equal(state.autoDefaultAction, 'direct');
  assert.match((await send({ ...shortcut, action: 'proxy', tabUrl: 'http://127.0.0.1/' })).error, /内置直连/);
});

test('missing nodes invalidate legacy routing and adding a node repairs it', async t => {
  const { storage, change, send } = await setup(t);
  const state = storage[STORAGE_KEY];
  const [proxy] = state.proxies;
  Object.assign(state, { mode: 'auto', proxies: [], activeProxyId: null, autoDefaultAction: 'proxy' });
  assert.equal((await send({ type: 'GET_STATUS' })).proxyControl.effective, false);
  assert.equal((await send({ type: 'SAVE_STATE', state })).ok, false);
  assert.ok((await change({ type: 'ADD_PROXY', proxy })).proxyControl.effective);
  assert.match((await change({ type: 'DELETE_PROXY', id: proxy.id })).error, /默认走代理/);
  assert.equal((await send({ type: 'GET_STATUS' })).state.proxies.length, 1);
});

test('concurrent logs retain distinct failures, merge repeats and respect clearing order', async t => {
  await setup(t);
  await Promise.all(['A', 'B', 'A', 'C'].map(error => appendError({ error })));
  assert.deepEqual((await loadErrors()).map(r => [r.error, r.count]), [['C', 1], ['A', 2], ['B', 1]]);
  await Promise.all([appendError({ error: 'old' }), clearErrors(), appendError({ error: 'new' })]);
  assert.deepEqual((await loadErrors()).map(r => r.error), ['new']);
});

for (const deleted of [false, true]) {
  test(`legacy group migration preserves undo for ${deleted ? 'deleted' : 'active'} groups`, async t => {
    const { storage, send } = await setup(t);
    const custom = '未分组（自定义）';
    const original = normalizeState({ ...storage[STORAGE_KEY], groups: [custom],
      rules: [{ pattern: 'legacy.test', subscriptionId: 'f' }],
      subscriptions: [{ id: 'f', name: '订阅', url: 'https://feed.test/' }],
    });
    const legacy = { ...original, groups: [custom, '未分组'], pausedGroups: ['未分组'],
      rules: [{ ...original.rules[0], group: '未分组' }],
      subscriptions: [{ ...original.subscriptions[0], group: '未分组' }],
    };
    const imported = historyEntry(original, legacy, { type: 'SAVE_STATE' });
    const history = [imported];
    let state = legacy;
    for (const group of deleted ? [custom, '未分组'] : [custom]) {
      const change = { type: 'DELETE_GROUP', group };
      const next = changeConfig(state, change);
      history.unshift(historyEntry(state, next, change));
      state = next;
    }
    storage[STORAGE_KEY] = state;
    storage[HISTORY_KEY] = history;
    const undo = async entry => {
      const result = await send({ type: 'UNDO', id: entry.id });
      assert.ok(result.ok, result.error);
      return result.state;
    };
    const migrated = deleted ? await undo(history[0]) : (await send({ type: 'GET_STATUS' })).state;
    const alias = '未分组（自定义 2）';
    assert.deepEqual(migrated.groups, [alias]);
    assert.deepEqual(migrated.pausedGroups, [alias]);
    assert.equal(migrated.rules[0].group, alias);
    assert.equal(migrated.subscriptions[0].group, alias);
    assert.deepEqual((await undo(history.at(-2))).groups, [custom, alias]);
    const restored = await undo(imported);
    assert.deepEqual(restored.groups, [custom]);
    assert.deepEqual(restored.rules, original.rules);
    assert.equal(restored.subscriptions[0].group, '');
  });
}

test('undo validates subsequent operations, rolls back failed writes and retains only successful history', async t => {
  const { change, send, local, status } = await setup(t);
  const read = () => send({ type: 'GET_STATUS', includeHistory: true });
  const shortcut = await send({ type: 'QUICK_SITE_ACTION', targetHost: 'news.test', action: 'proxy' });
  const undo = { type: 'UNDO', id: shortcut.undoId };
  const later = await change({ type: 'SET_PREFERENCES', settings: { autoReloadOnToggle: true } });
  const write = local.set;
  local.set = async data => {
    if (data[STORAGE_KEY]) throw new Error('write failed');
    return write(data);
  };
  assert.equal((await send(undo)).ok, false);
  assert.equal(status.value.mode, 'pac_script');
  local.set = write;
  const res = await send(undo);
  assert.ok(res.ok, res.error);
  assert.equal(res.state.mode, 'direct');
  assert.equal(res.state.rules.length, 0);
  assert.equal(res.state.settings.autoReloadOnToggle, true);
  assert.equal((await send(undo)).ok, false);
  const history = (await read()).history;
  assert.deepEqual(history.map(entry => entry.undone), [false, true]);
  assert.equal(history[0].id, later.undoId);
  assert.equal(history[0].patch, undefined);
  await send({ type: 'CLEAR_HISTORY' });
  assert.deepEqual((await read()).history, []);
});

test('undoing an addition requires undoing later dependent moves first', async t => {
  const { change, send } = await setup(t);
  const add = targetHost => send({ type: 'QUICK_SITE_ACTION', action: 'proxy', targetHost });
  const undo = result => send({ type: 'UNDO', id: result.undoId });
  const first = await add('first.test');
  const second = await add('second.test');
  const moved = await change({ type: 'MOVE_RULE', id: second.state.rules[0].id, delta: 1 });
  assert.match((await undo(second)).error, /先撤销/);
  assert.match((await undo(first)).error, /先撤销/);
  const independent = await add('third.test');
  assert.ok((await undo(moved)).ok);
  assert.ok((await undo(second)).ok);
  assert.deepEqual((await undo(independent)).state.rules, first.state.rules);
});

test('scheduled subscriptions apply changes once, protect exceptions and reject stale previews', async t => {
  const { change, send, alarms, alarmHandler } = await setup(t);
  const saved = { id: 'a', name: '站点', url: 'https://feed.test/sites', interval: 1, group: '', enabled: true, autoApply: true };
  const result = await change({ type: 'SAVE_SUBSCRIPTION', original: null, feed: saved });
  assert.ok(result.ok, result.error);
  let requests = 0;
  let items = ['one.test', 'two.test'];
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url, options) => {
    assert.equal(url, saved.url);
    assert.equal(options.credentials, 'omit');
    requests++;
    return Response.json({ rules: items });
  };
  const alarm = [...alarms.values()][0];
  assert.ok(alarm.periodInMinutes);
  await alarmHandler(alarm);
  await alarmHandler(alarm);
  assert.equal(requests, 1);
  const status = () => send({ type: 'GET_STATUS', includeHistory: true });
  const first = await status();
  assert.deepEqual(first.state.rules.map(rule => rule.pattern), items);
  assert.equal(first.history.length, 2);
  assert.equal(first.state.subscriptions[0].check.pending, false);
  items = ['two.test', 'three.test'];
  const preview = await send({ type: 'CHECK_SUBSCRIPTION', id: 'a' });
  assert.ok(preview.check.pending);
  assert.equal(preview.check.counts.removed, 1);
  await change({ type: 'DELETE_RULE', id: first.state.rules[1].id });
  const stale = await send({ type: 'APPLY_SUBSCRIPTION', id: 'a', version: preview.version, items: preview.items });
  assert.match(stale.error, /重新检查/);
  const next = await send({ type: 'CHECK_SUBSCRIPTION', id: 'a' });
  assert.equal(next.check.counts.skipped, 1);
  const applied = await send({ type: 'APPLY_SUBSCRIPTION', id: 'a', version: next.version, items: next.items });
  assert.ok(applied.ok, applied.error);
  assert.deepEqual(applied.state.rules.map(rule => rule.pattern), ['three.test']);
  const restored = await send({ type: 'UNDO', id: applied.undoId });
  assert.deepEqual(restored.state.rules.map(rule => rule.pattern), ['one.test']);
  await alarmHandler(alarm);
  assert.deepEqual((await status()).state.rules.map(rule => rule.pattern), ['one.test']);
  assert.match((await change({ type: 'DELETE_SUBSCRIPTION', id: 'a', removeRules: true, ruleIds: [] })).error, /已变化/);
  const removed = await change({ type: 'DELETE_SUBSCRIPTION', id: 'a', removeRules: false });
  assert.equal(removed.state.rules[0].subscriptionId, null);
  assert.equal(alarms.size, 0);
});

test('a subscription request in flight permits unrelated writes and cannot restore a deleted source', async t => {
  const { change, send } = await setup(t);
  const feed = { id: 'x', name: '源', url: 'https://feed.test/x', group: '', interval: 0, enabled: true, autoApply: false };
  assert.ok((await change({ type: 'SAVE_SUBSCRIPTION', feed, original: null })).ok);
  let release;
  let started;
  const downloading = new Promise(resolve => { started = resolve; });
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = () => new Promise(resolve => {
    release = resolve;
    started();
  });
  const check = send({ type: 'CHECK_SUBSCRIPTION', id: feed.id });
  await downloading;
  assert.ok((await change({ type: 'SET_MODE', mode: 'auto' })).ok);
  assert.ok((await change({ type: 'DELETE_SUBSCRIPTION', id: 'x' })).ok);
  release(Response.json(['one.test']));
  assert.match((await check).error, /已删除/);
  const { state } = await send({ type: 'GET_STATUS' });
  assert.equal(state.mode, 'auto');
  assert.deepEqual(state.subscriptions, []);
  assert.deepEqual(state.rules, []);
});
