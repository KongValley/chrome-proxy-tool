import assert from 'node:assert/strict';
import test from 'node:test';
import { createDefaultState } from '../src/core/defaults.js';
import { STORAGE_KEY, appendError, clearErrors, loadErrors } from '../src/core/storage.js';

async function setup(t, sessionQuota = 10485760) {
  const storage = { [STORAGE_KEY]: createDefaultState() };
  const calls = [];
  const status = { levelOfControl: 'controlled_by_this_extension', value: { mode: 'direct' } };
  storage[STORAGE_KEY].mode = 'direct';
  let handleMessage;
  let handleAuth;
  let startup;
  let clickMenu;
  let onRequest;
  let onCommitted;
  const frames = new Map();
  let onTabRemoved;
  const session = {};
  const menus = new Map();
  const unused = { addListener() {} };
  const settings = {
    async get() { return structuredClone(status); },
    async set({ value }) {
      calls.push(value.mode);
      status.value = structuredClone(value);
    },
  };
  const local = {
    async get(key) { return { [key]: structuredClone(storage[key]) }; },
    async set(data) { Object.assign(storage, structuredClone(data)); },
  };
  globalThis.chrome = {
    runtime: {
      onInstalled: unused, onStartup: { addListener(fn) { startup = fn; } },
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
  return { change, send, auth, status, calls, local, settings, storage, startup, clickMenu, menus, onRequest, onTabRemoved, commit, session };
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
