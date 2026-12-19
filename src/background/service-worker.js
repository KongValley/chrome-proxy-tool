import { MODES, RULE_ACTIONS, RULE_TYPES, UNGROUPED_LABEL, normalizeState, routingRules } from '../core/defaults.js';
import { parseUrlInfo } from '../core/domain.js';
import { changeConfig, equalConfig, parseConfig, validateProxyDependencies } from '../core/config.js';
import { historyEntry, historySummary, migrateGroupHistory, undoEntry } from '../core/history.js';
import { downloadRules, parseFeed, planSubscription, preserveLocalEdits } from '../core/subscriptions.js';
import { canonicalHost, parseBypass } from '../core/hosts.js';
import { evaluateUrl, implicitBypass, isWindows, removeSiteRule, upsertSiteRule } from '../core/matcher.js';
import { buildChromeProxyConfig, generatePacScript } from '../core/pac.js';
import { observePageRequests } from './page-requests.js';
import {
  appendError,
  clearErrors,
  loadErrors,
  HISTORY_KEY,
  loadHistory,
  loadState,
  saveState,
  saveWithHistory,
} from '../core/storage.js';

const MENU_ROOT = 'proxypilot_root';
const MENU_PROXY_SITE = 'proxypilot_proxy_site';
const MENU_DIRECT_SITE = 'proxypilot_direct_site';
const MENU_OPEN_OPTIONS = 'proxypilot_open_options';

let cachedState = null;
let loading = null;
let routingError = '';
let cachedConfig = null;
let badgeStatus = null;
const authAttempts = new Map();
let writes = Promise.resolve();

async function logStartupFailure(phase, error) {
  const raw = String(error?.message || error || '未知错误');
  const reason = /[{}]/.test(raw) ? '异常详情已隐藏' : raw
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[地址已隐藏]')
    .replace(/\b(?:password|passwd|token|secret|username|user)\s*[:=]\s*\S+/gi, '[凭据已隐藏]')
    .slice(0, 160);
  await appendError({
    error: `后台初始化失败（${phase}）`,
    details: reason,
    fatal: true,
  }).catch(console.error);
}

function enqueue(operation) {
  const result = writes.then(operation);
  writes = result.catch(() => {});
  return result;
}

async function getState(phase = '') {
  if (cachedState) return cachedState;
  loading ??= loadState().then(async state => {
    try {
      if (state.enabled) await validateRouting(state);
    } catch (error) {
      routingError = error.message;
    }
    cachedState = state;
    return state;
  }).catch(async error => {
    if (!phase) await logStartupFailure('普通唤醒', error);
    throw error;
  }).finally(() => { loading = null; });
  return loading;
}

function authEndpoint(proxy) {
  return `auth:${proxy.scheme}://${proxy.host}:${proxy.port}`;
}

async function identityDigest(proxy) {
  const bytes = new TextEncoder().encode(JSON.stringify([proxy.username, proxy.password]));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).join('.');
}

// Chrome may reuse an authenticated proxy connection without another auth event.
// Keep the identity across service worker restarts, including after node deletion.
async function validateRouting(state) {
  validateProxyDependencies(state);
  if (state.mode === MODES.DIRECT || state.mode === MODES.SYSTEM) return;
  const used = new Set();
  if (state.mode === MODES.GLOBAL || state.autoDefaultAction === RULE_ACTIONS.PROXY) {
    used.add(state.activeProxyId);
  }
  if (state.mode === MODES.AUTO) {
    for (const rule of routingRules(state)) {
      if (rule.enabled && rule.action === RULE_ACTIONS.PROXY) used.add(rule.proxyId || state.activeProxyId);
    }
  }
  const endpoints = new Map();
  for (const proxy of state.proxies) {
    if (!used.has(proxy.id) || proxy.scheme.startsWith('socks')) continue;
    const key = authEndpoint(proxy);
    const prior = endpoints.get(key);
    if (prior && (prior.username !== proxy.username || prior.password !== proxy.password)) {
      throw new Error('同一代理地址和端口无法按网站区分账号，请使用不同地址或端口');
    }
    endpoints.set(key, proxy);
  }
  if (!endpoints.size) return;
  const identities = await chrome.storage.session.get([...endpoints.keys()]);
  for (const [key, proxy] of endpoints) {
    if (identities[key] && identities[key] !== await identityDigest(proxy)) {
      throw new Error('Chrome 已缓存该代理的认证信息。请使用不同地址或端口，或完全退出浏览器后重新选择账号');
    }
  }
}

async function getProxyControlStatus() {
  try {
    const details = await chrome.proxy.settings.get({ incognito: false });
    return {
      levelOfControl: details.levelOfControl,
      value: details.value,
      controlledByOther:
        details.levelOfControl === 'controlled_by_other_extensions' ||
        details.levelOfControl === 'not_controllable',
    };
  } catch (err) {
    return {
      levelOfControl: 'unknown',
      value: null,
      controlledByOther: false,
      error: err?.message || String(err),
    };
  }
}

function isEffective(config, control) {
  if (control.levelOfControl !== 'controlled_by_this_extension') return false;
  const actual = control.value;
  if (actual?.mode !== config.mode) return false;
  if (config.mode === 'pac_script') return actual.pacScript?.data === config.pacScript.data;
  if (config.mode !== 'fixed_servers') return true;
  const proxy = actual.rules?.singleProxy;
  const expected = config.rules.singleProxy;
  return proxy?.scheme === expected.scheme &&
    canonicalHost(proxy.host) === canonicalHost(expected.host) && proxy.port === expected.port &&
    JSON.stringify(actual.rules.bypassList || []) === JSON.stringify(config.rules.bypassList);
}

function stateIsEffective(state, control) {
  if (!state.enabled || state !== cachedState || routingError) return false;
  cachedConfig ??= buildChromeProxyConfig(state);
  return isEffective(cachedConfig, control);
}

async function applyProxySettings(config, previous) {
  if (previous.error || previous.controlledByOther) {
    throw new Error(previous.error || '代理设置由其他扩展或系统策略控制');
  }
  await chrome.proxy.settings.set({ value: config, scope: 'regular' });
}

async function restoreProxy(previous) {
  if (previous.levelOfControl === 'controlled_by_this_extension') {
    await chrome.proxy.settings.set({ value: previous.value, scope: 'regular' });
  } else {
    await chrome.proxy.settings.clear({ scope: 'regular' });
  }
}

async function commitState(next, { initialize = false, preferencesOnly = false, change, history } = {}) {
  const prior = cachedState;
  const enabledChanged = prior?.enabled !== next.enabled;
  let entry;
  if (change) {
    entry = historyEntry(prior, next, change);
    if (entry) history = [entry, ...await loadHistory()];
  }
  const previous = await getProxyControlStatus();
  let config = cachedConfig;
  let control = previous;
  let applied = false;
  let storedHistory;
  try {
    if (!next.enabled && (initialize || enabledChanged)) {
      // Clear our own setting even when a higher-priority extension masks it.
      await chrome.proxy.settings.clear({ scope: 'regular' });
      applied = true;
      config = null;
      control = await getProxyControlStatus();
      if (control.error || control.levelOfControl === 'controlled_by_this_extension') {
        throw new Error(control.error || 'Chrome 未释放代理控制权');
      }
    } else if (next.enabled && !preferencesOnly) {
      await validateRouting(next);
      config = buildChromeProxyConfig(next);
      if (!isEffective(config, previous)) {
        await applyProxySettings(config, previous);
        applied = true;
        control = await getProxyControlStatus();
        if (!isEffective(config, control)) throw new Error(control.error || 'Chrome 未应用所选代理配置');
      }
    }
    if (history) storedHistory = await saveWithHistory(next, history);
    else if (!initialize) await saveState(next);
    if (!preferencesOnly) routingError = '';
    cachedState = next;
    cachedConfig = config;
  } catch (err) {
    let reason = err.message;
    if (applied) {
      try {
        await restoreProxy(previous);
      } catch (rollbackError) {
        reason += `，恢复旧配置失败：${rollbackError.message}`;
      }
    }
    if (!initialize) {
      await appendError({ error: '保存或应用代理设置失败', details: reason, fatal: true }).catch(console.error);
    }
    throw new Error(reason);
  }
  if (!next.enabled && (initialize || enabledChanged)) {
    authAttempts.clear();
    for (const controller of inFlight.values()) controller.abort();
    await clearPageRequests().catch(console.error);
  }
  if (!preferencesOnly && (next.enabled || initialize || enabledChanged)) {
    badgeStatus = stateIsEffective(next, control);
    await refreshAllActiveTabBadges(next);
  }
  if (initialize || enabledChanged || prior?.mode !== next.mode || prior?.settings.enableContextMenu !== next.settings.enableContextMenu) {
    await syncContextMenus(next);
  }
  if (!initialize && (enabledChanged || next.subscriptions !== prior?.subscriptions)) await syncAlarm(next).catch(console.error);
  control.effective = stateIsEffective(next, control);
  const historyFull = Boolean(entry && !storedHistory?.[0]?.patch);
  return { ok: true, state: next, proxyControl: control, undoId: historyFull ? null : entry?.id, historyFull };
}

async function updateBadgeForTab(tabId, url, state) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  if (state.enabled && badgeStatus === null) {
    const status = await getProxyControlStatus();
    if (state === cachedState) badgeStatus = stateIsEffective(state, status);
  }
  if (state !== cachedState) return;

  const result = state.enabled ? evaluateUrl(state, url || '') : null;
  let text = '';
  let color = '#64748b';
  let title = 'ProxyPilot 代理管家';

  if (!state.enabled) {
    text = '关';
    title = 'ProxyPilot · 已关闭';
  } else if (!badgeStatus) {
    text = '!';
    color = '#dc2626';
    title = 'ProxyPilot · 配置未生效，请查看诊断';
  } else if (state.mode === MODES.SYSTEM) {
    text = '系';
    color = '#64748b';
    title = 'ProxyPilot · 系统代理';
  } else if (state.mode === MODES.DIRECT) {
    text = '直';
    color = '#64748b';
    title = result.manageable
      ? `ProxyPilot · 直接连接\n${result.host} → 直连`
      : 'ProxyPilot · 直接连接';
  } else if (!result.manageable) {
    if (state.mode === MODES.GLOBAL) {
      const active = state.proxies.find((p) => p.id === state.activeProxyId) || state.proxies[0];
      text = '全';
      color = active?.color || '#2563eb';
      title = active
        ? `ProxyPilot · 全局代理 (${active.name})`
        : 'ProxyPilot · 全局代理 (未配置代理)';
    } else {
      text = '规';
      color = '#0ea5e9';
      title = 'ProxyPilot · 智能分流';
    }
  } else if (result.route === 'proxy') {
    text = state.mode === MODES.GLOBAL ? '全' : '代';
    color = result.proxy?.color || '#2563eb';
    const proxyLabel = result.proxy
      ? `${result.proxy.name} (${result.proxy.scheme.toUpperCase()} ${result.proxy.host}:${result.proxy.port})`
      : '代理';
    title = `ProxyPilot · 走代理\n${result.host} → ${proxyLabel}`;
  } else {
    text = '直';
    color = '#64748b';
    title = `ProxyPilot · 直连\n${result.host} → 直接连接`;
  }

  try {
    await chrome.action.setBadgeText({ tabId, text });
    await chrome.action.setBadgeBackgroundColor({ tabId, color });
    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ tabId, color: '#ffffff' });
    }
    await chrome.action.setTitle({ tabId, title });
  } catch {
    // Tab may have closed before update completed
  }
}

async function refreshAllActiveTabBadges(state) {
  try {
    const tabs = await chrome.tabs.query({ active: true });
    await Promise.all(tabs.map((tab) => updateBadgeForTab(tab.id, tab.url, state)));
  } catch {
    // Ignore tab query errors
  }
}

let menuSyncQueue = Promise.resolve();

function syncContextMenus(state) {
  menuSyncQueue = menuSyncQueue.then(async () => {
    try {
      await chrome.contextMenus.removeAll();
      if (!state.enabled || !state.settings?.enableContextMenu) return;

      chrome.contextMenus.create({
        id: MENU_ROOT,
        title: 'ProxyPilot 代理管家',
        contexts: ['page', 'action'],
      });
      const switchMode = state.mode === MODES.DIRECT || state.mode === MODES.SYSTEM;
      const switchHint = state.mode === MODES.SYSTEM
        ? '（退出系统代理，启用分流规则，默认直连）'
        : '（启用分流规则，默认直连）';
      chrome.contextMenus.create({
        id: `${MENU_PROXY_SITE}_${state.mode}`,
        parentId: MENU_ROOT,
        title: '将当前网站主域名设为走代理' + (switchMode ? switchHint : ''),
        contexts: ['page'],
      });
      chrome.contextMenus.create({
        id: `${MENU_DIRECT_SITE}_${state.mode}`,
        parentId: MENU_ROOT,
        title: '将当前网站主域名设为直连' + (state.mode === MODES.SYSTEM ? switchHint : ''),
        enabled: state.mode !== MODES.DIRECT,
        contexts: ['page'],
      });
      chrome.contextMenus.create({
        id: MENU_OPEN_OPTIONS,
        parentId: MENU_ROOT,
        title: '管理分流规则与代理服务器…',
        contexts: ['page', 'action'],
      });
    } catch {
      // Ignore context menu race conditions during startup
    }
  });
  return menuSyncQueue;
}

async function initializeExtension(phase) {
  try {
    const state = await getState(phase);
    await syncAlarm(state).catch(error => logStartupFailure('订阅定时器', error));
    const unknown = state.bypassList.filter(entry => !parseBypass(entry));
    if (state.enabled && unknown.length) {
      await appendError({ error: '已保留未识别的旧白名单条目，请核对', details: unknown.join('、') }).catch(console.error);
    }
    await commitState(state, { initialize: true });
  } catch (error) {
    await logStartupFailure(phase, error);
  }
}

function registerRuntimeListener(event, phase, listener) {
  try {
    event.addListener(listener);
  } catch (error) {
    void logStartupFailure(phase, error);
  }
}

registerRuntimeListener(chrome.runtime.onInstalled, '安装/更新', details =>
  enqueue(() => initializeExtension(details?.reason === 'install' ? '安装' : '更新')));
registerRuntimeListener(chrome.runtime.onStartup, '浏览器启动', () =>
  enqueue(() => initializeExtension('浏览器启动')));
const { getPageRequests, clearPageRequests } = observePageRequests(getState);

const FEED_ALARM = 'proxypilot:subscriptions';
const inFlight = new Map();

async function syncAlarm(state) {
  if (!chrome.alarms) return;
  const active = state.enabled && state.subscriptions.some(item => item.enabled && item.interval);
  const alarm = await chrome.alarms.get(FEED_ALARM);
  if (active && !alarm) await chrome.alarms.create(FEED_ALARM, { delayInMinutes: 1, periodInMinutes: 15 });
  if (!active && alarm) await chrome.alarms.clear(FEED_ALARM);
}

function activeFeed(state, id) {
  if (!state.enabled) throw new Error('请先开启 ProxyPilot');
  const feed = state.subscriptions.find(item => item.id === id);
  if (!feed?.enabled) throw new Error('订阅已暂停或已删除');
  return feed;
}

async function feedVersion(state, feed, items) {
  // Chrome may reorder keys in persisted status objects on worker restart.
  // Bind the confirmation to both the previewed rules and current routing inputs.
  const content = JSON.stringify([
    state.rules, state.pausedGroups, state.bypassList, state.activeProxyId, state.proxies,
    { ...feed, check: feed.check?.time }, items,
  ]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
  return Array.from(new Uint8Array(digest)).join('.');
}

function withFeed(state, feed) {
  return { ...state, subscriptions: state.subscriptions.map(item => item.id === feed.id ? feed : item) };
}

async function applySubscription(state, feed, plan) {
  const now = Date.now();
  const updated = { ...feed, updatedAt: now, check: { time: now, pending: false, counts: plan.counts } };
  const next = { ...withFeed(state, updated), rules: plan.rules };
  return commitState(parseConfig(next, state.bypassList), { change: { title: `更新订阅 · ${feed.name}` } });
}

async function checkSubscription(id, scheduled = false) {
  if (inFlight.has(id)) throw new Error('正在检查该订阅');
  const controller = new AbortController();
  inFlight.set(id, controller);
  let original;
  try {
    await writes;
    original = activeFeed(await getState(), id);
    if (scheduled && !dueForCheck(original)) return;
    // Keep the network wait outside the write queue. A proxy authentication
    // event for this download can itself need the queue.
    const items = await downloadRules(original.url, controller.signal);
    return await enqueue(async () => {
      controller.signal.throwIfAborted();
      const state = await getState();
      const feed = activeFeed(state, id);
      if (!equalConfig(feed, original)) throw new Error('订阅已修改，请重新检查');
      const plan = planSubscription(state, feed, items);
      if (scheduled && feed.autoApply && plan.changed && !plan.counts.warnings) {
        return applySubscription(state, feed, plan);
      }
      const check = { time: Date.now(), pending: plan.changed, counts: plan.counts };
      const checked = { ...feed, check };
      const next = withFeed(state, checked);
      await commitState(next, { preferencesOnly: true });
      return { ok: true, items, preview: plan.preview, check, version: await feedVersion(next, checked, items) };
    });
  } catch (error) {
    const reason = error.name === 'TimeoutError' ? '订阅下载超时' : error.message;
    if (original) await enqueue(async () => {
      if (controller.signal.aborted) return;
      const state = await getState();
      const current = state.subscriptions.find(item => item.id === id);
      if (!equalConfig(current, original)) return;
      const updated = { ...current, check: { time: Date.now(), error: reason } };
      await commitState(withFeed(state, updated), { preferencesOnly: true });
    });
    if (controller.signal.aborted && scheduled) return;
    throw new Error(controller.signal.aborted ? 'ProxyPilot 已关闭，订阅检查已取消' : reason);
  } finally {
    inFlight.delete(id);
  }
}

function dueForCheck(feed) {
  return feed.enabled && feed.interval && Date.now() - (feed.check?.time || 0) >= feed.interval * 3600000;
}

chrome.alarms?.onAlarm.addListener(async alarm => {
  if (alarm.name !== FEED_ALARM) return;
  const state = await getState();
  if (!state.enabled) return;
  for (const feed of state.subscriptions) {
    if (!dueForCheck(feed) || inFlight.has(feed.id)) continue;
    await checkSubscription(feed.id, true).catch(error => console.warn(error.message));
  }
});

chrome.proxy.settings.onChange?.addListener(async () => {
  await writes;
  const state = await getState();
  if (!state.enabled) return;
  const status = await getProxyControlStatus();
  if (state !== cachedState) return;
  const effective = stateIsEffective(state, status);
  if (effective === badgeStatus) return;
  badgeStatus = effective;
  await refreshAllActiveTabBadges(state);
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const [tab, state] = await Promise.all([chrome.tabs.get(tabId), getState()]);
    await updateBadgeForTab(tabId, tab?.url, state);
  } catch {
    // Ignore closed tab
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!changeInfo.url && changeInfo.status !== 'complete') return;
  const state = await getState();
  await updateBadgeForTab(tabId, changeInfo.url || tab?.url, state);
});

chrome.proxy.onProxyError.addListener(async (details) => {
  if ((await getState()).enabled) await appendError(details).catch(console.error);
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === MENU_OPEN_OPTIONS) {
    chrome.runtime.openOptionsPage();
    return;
  }

  const expectedMode = Object.values(MODES).find(mode =>
    info.menuItemId === `${MENU_PROXY_SITE}_${mode}` || info.menuItemId === `${MENU_DIRECT_SITE}_${mode}`);
  if (!expectedMode) return;

  const url = tab?.url || info.pageUrl || '';
  const parsed = parseUrlInfo(url);
  if (!parsed.manageable) return;

  const action = info.menuItemId === `${MENU_PROXY_SITE}_${expectedMode}` ? RULE_ACTIONS.PROXY : RULE_ACTIONS.DIRECT;
  const targetHost = parsed.baseDomain || parsed.host;
  const matchType = parsed.isIp ? RULE_TYPES.EXACT : RULE_TYPES.DOMAIN;
  await enqueue(() => quickSiteAction({ targetHost, matchType, action, expectedMode, tabId: tab?.id, tabUrl: url }))
    .catch(err => appendError({ error: '快捷切换失败', details: err.message }));
});

async function quickResourceBatch(message, state) {
  if (message.expectedMode && message.expectedMode !== state.mode) {
    throw new Error('工作模式已变化，请重新操作');
  }
  if (state.mode === MODES.SYSTEM && !message.expectedMode) {
    throw new Error('请确认退出系统代理并启用智能分流');
  }
  if (message.operation && message.operation !== 'upsert') {
    throw new Error('不支持的资源规则操作');
  }
  if (message.action !== RULE_ACTIONS.PROXY) {
    throw new Error('仅支持批量加入代理规则');
  }
  if (!state.proxies.length) throw new Error('请先配置代理节点');
  if (message.proxyId && !state.proxies.some(p => p.id === message.proxyId)) {
    throw new Error('指定的代理节点已删除，请重新选择');
  }
  const hosts = [...new Set((message.resourceHosts || []).map(canonicalHost).filter(Boolean))];
  if (!hosts.length) throw new Error('没有可添加的其他域名');

  const tab = await chrome.tabs.get(message.tabId);
  const page = await getPageRequests(tab);
  if (!tab || !message.tabUrl || tab.url !== message.tabUrl ||
      !page || page.documentId !== message.documentId) {
    throw new Error('页面请求已变化，请重新打开弹窗');
  }
  const pageHost = parseUrlInfo(tab.url).host;
  const originByHost = new Map();
  for (const origin of Object.keys(page.origins || {})) {
    const host = parseUrlInfo(origin).host;
    if (!host) continue;
    if (!originByHost.has(host)) originByHost.set(host, []);
    originByHost.get(host).push(origin);
  }
  for (const host of hosts) {
    if (host === pageHost || !originByHost.has(host)) {
      throw new Error('页面请求已变化，请重新打开弹窗');
    }
  }

  let next = state;
  let switchedMode = false;
  const added = [];
  const skipped = [];
  for (const host of hosts) {
    if (implicitBypass(host, isWindows)) {
      skipped.push({ host, reason: 'Chrome 内置直连' });
      continue;
    }
    const outcome = upsertSiteRule(next, {
      targetHost: host,
      matchType: RULE_TYPES.EXACT,
      action: RULE_ACTIONS.PROXY,
      proxyId: message.proxyId || null,
    });
    if (outcome.paused) {
      skipped.push({ host, reason: `分组“${outcome.paused}”已暂停` });
      continue;
    }
    if (outcome.conflict) {
      skipped.push({ host, reason: `直连白名单 ${outcome.conflict}` });
      continue;
    }
    const blocked = originByHost.get(host)
      .map(origin => evaluateUrl(outcome.state, origin))
      .find(check => check.route !== RULE_ACTIONS.PROXY);
    if (blocked) {
      skipped.push({
        host,
        reason: blocked.matchedBypass ? `直连白名单 ${blocked.matchedBypass}` : '无法设为走代理',
      });
      continue;
    }
    next = outcome.state;
    switchedMode = switchedMode || Boolean(outcome.switchedMode);
    if (outcome.changed) added.push(host);
  }

  const evaluation = evaluateUrl(next, message.tabUrl);
  if (!added.length) {
    const proxyControl = await getProxyControlStatus();
    proxyControl.effective = stateIsEffective(state, proxyControl);
    return { ok: true, state, proxyControl, changed: false, switchedMode: false, evaluation, added: 0, skipped };
  }
  const saved = await commitState(normalizeState(preserveLocalEdits(state, next)), {
    change: { title: `批量添加代理 · ${pageHost}` },
  });
  let reloadError = '';
  if (saved.state.settings.autoReloadOnBatchProxy && typeof message.tabId === 'number') {
    try {
      await chrome.tabs.reload(message.tabId);
    } catch (error) {
      reloadError = error.message || '刷新失败';
    }
  }
  return { ...saved, changed: true, switchedMode, evaluation, reloadError, added: added.length, skipped };
}

async function quickSiteAction(message) {
  const state = await getState();
  if (!state.enabled) throw new Error('请先开启 ProxyPilot');
  if (Array.isArray(message.resourceHosts)) return quickResourceBatch(message, state);
  const { operation, targetHost, matchType, action, tabId, tabUrl } = message;
  if (message.expectedMode && message.expectedMode !== state.mode) throw new Error('工作模式已变化，请重新操作');
  if (state.mode === MODES.SYSTEM && operation !== 'remove' && !message.expectedMode) {
    throw new Error('请确认退出系统代理并启用智能分流');
  }
  let targetUrls = tabUrl ? [tabUrl] : [];
  if (message.resource) {
    const tab = await chrome.tabs.get(tabId);
    const page = await getPageRequests(tab);
    targetUrls = Object.keys(page?.origins || {}).filter(origin => parseUrlInfo(origin).host === targetHost);
    if (matchType !== RULE_TYPES.EXACT || !targetUrls.length || tab.url !== tabUrl ||
        page.documentId !== message.documentId) {
      throw new Error('页面请求已变化，请重新打开弹窗');
    }
  }
  const host = parseUrlInfo(targetUrls[0]).host || canonicalHost(targetHost);
  if (action === RULE_ACTIONS.PROXY && implicitBypass(host, isWindows)) {
    throw new Error('Chrome 对此地址内置直连，无法通过网站规则启用代理');
  }
  if (action === RULE_ACTIONS.PROXY && message.proxyId && !state.proxies.some(p => p.id === message.proxyId)) {
    throw new Error('指定的代理节点已删除，请重新选择');
  }
  const result = operation === 'remove'
    ? removeSiteRule(state, targetHost, matchType)
    : upsertSiteRule(state, { targetHost, matchType, action, proxyId: message.proxyId });
  if (result.paused) throw new Error(`请先恢复分组“${result.paused}”`);
  if (result.conflict) throw new Error(`请先调整直连白名单中的 ${result.conflict}`);
  if (operation !== 'remove') {
    for (const url of targetUrls) {
      const check = evaluateUrl(result.state, url);
      if (check.route !== action) {
        throw new Error(check.matchedBypass ? `请先调整直连白名单中的 ${check.matchedBypass}` : '请先配置代理节点');
      }
    }
  }
  const evaluation = tabUrl ? evaluateUrl(result.state, tabUrl) : null;
  if (!result.changed) {
    const proxyControl = await getProxyControlStatus();
    proxyControl.effective = stateIsEffective(state, proxyControl);
    return { ok: true, state, proxyControl, changed: false, evaluation };
  }
  const verb = operation === 'remove' ? '移除规则' : action === 'proxy' ? '设为代理' : '设为直连';
  const saved = await commitState(normalizeState(preserveLocalEdits(state, result.state)), {
    change: { title: `${verb} · ${targetHost}` },
  });
  let reloadError = '';
  if (saved.state.settings.autoReloadOnToggle && typeof tabId === 'number') {
    try {
      await chrome.tabs.reload(tabId);
    } catch (error) {
      reloadError = error.message || '刷新失败';
    }
  }
  return { ...saved, changed: true, switchedMode: Boolean(result.switchedMode), evaluation, reloadError };
}

// Proxy authentication handler for proxies configured with username/password
if (chrome.webRequest?.onAuthRequired) {
  chrome.webRequest.onAuthRequired.addListener(
    (details, asyncCallback) => {
      if (!details.isProxy || cachedState?.enabled === false) {
        asyncCallback({});
        return;
      }

      const attempts = (authAttempts.get(details.requestId) || 0) + 1;
      if (attempts > 2) {
        authAttempts.delete(details.requestId);
        asyncCallback({ cancel: false });
        return;
      }
      authAttempts.set(details.requestId, attempts);
      if (authAttempts.size > 200) {
        const firstKey = authAttempts.keys().next().value;
        authAttempts.delete(firstKey);
      }

      enqueue(async () => {
        const [state, control] = await Promise.all([getState(), getProxyControlStatus()]);
        if (!stateIsEffective(state, control)) return {};
        const challengerHost = canonicalHost(details.challenger?.host);
        const challengerPort = Number(details.challenger?.port || 0);
        const matched = evaluateUrl(state, details.url).proxy;
        if (!matched?.username || matched.scheme.startsWith('socks') ||
            matched.host !== challengerHost || matched.port !== challengerPort) return {};
        await chrome.storage.session.set({ [authEndpoint(matched)]: await identityDigest(matched) });
        return { authCredentials: { username: matched.username, password: matched.password || '' } };
      }).then(asyncCallback, () => asyncCallback({}));
    },
    { urls: ['<all_urls>'] },
    ['asyncBlocking']
  );
}

registerRuntimeListener(chrome.runtime.onMessage, '注册消息监听器', (message, _sender, sendResponse) => {
  (async () => {
    switch (message?.type) {
      case 'GET_STATUS': {
        await writes;
        const [state, proxyControl, errors, tabs] = await Promise.all([
          getState(),
          getProxyControlStatus(),
          loadErrors(),
          chrome.tabs.query({ active: true, currentWindow: true }),
        ]);
        const activeTab = tabs[0]
          ? { id: tabs[0].id, url: tabs[0].url || '', title: tabs[0].title || '' }
          : null;
        const evaluation = state.enabled && activeTab ? evaluateUrl(state, activeTab.url) : null;
        proxyControl.effective = stateIsEffective(state, proxyControl);
        if (routingError) proxyControl.error = routingError;
        const pageRequests = state.enabled && message.includeRequests ? await getPageRequests(activeTab) : undefined;
        const history = message.includeHistory ? historySummary(state, await loadHistory()) : undefined;
        sendResponse({ ok: true, state, proxyControl, errors, activeTab, evaluation, pageRequests, history });
        return;
      }

      case 'SAVE_STATE': {
        sendResponse(await enqueue(async () => {
          // Imports and resets replace configuration, keeping the local power switch.
          const { enabled } = await getState();
          const next = parseConfig(message.state);
          return commitState({ ...next, enabled }, { change: { type: message.reset ? 'RESET' : 'SAVE_STATE' } });
        }));
        return;
      }

      case 'CHANGE_CONFIG': {
        sendResponse(await enqueue(async () => {
          const state = await getState();
          const change = message.change;
          let next = changeConfig(state, change);
          if (change.type === 'SET_ENABLED') return commitState(next);
          if (change.type !== 'DELETE_SUBSCRIPTION') next = preserveLocalEdits(state, next);
          const preferencesOnly = message.change.type === 'SET_PREFERENCES';
          const saved = await commitState(preferencesOnly ? next : parseConfig(next, state.bypassList), { preferencesOnly, change });
          return { ...saved, added: next.rules.length - state.rules.length };
        }));
        return;
      }

      case 'QUICK_SITE_ACTION': {
        sendResponse(await enqueue(() => quickSiteAction(message)));
        return;
      }

      case 'UNDO': {
        sendResponse(await enqueue(async () => {
          const state = await getState();
          const history = await loadHistory();
          const index = history.findIndex(item => item.id === message.id);
          const entry = history[index];
          let next = undoEntry(state, entry, history.slice(0, index));
          const preferencesOnly = Object.keys(entry.patch).every(key => key === 'settings');
          delete entry.patch;
          // An older deletion may have kept the reserved group only in history.
          if (next.groups.includes(UNGROUPED_LABEL)) {
            const name = migrateGroupHistory(next.groups, history);
            next = changeConfig(next, { type: 'RENAME_GROUP', group: UNGROUPED_LABEL, name });
          }
          return commitState(preferencesOnly ? next : parseConfig(next, next.bypassList), { preferencesOnly, history });
        }));
        return;
      }

      case 'CLEAR_HISTORY': {
        await enqueue(() => chrome.storage.local.set({ [HISTORY_KEY]: [] }));
        sendResponse({ ok: true });
        return;
      }

      case 'CHECK_SUBSCRIPTION': {
        sendResponse(await checkSubscription(message.id));
        return;
      }

      case 'APPLY_SUBSCRIPTION': {
        sendResponse(await enqueue(async () => {
          const state = await getState();
          const feed = activeFeed(state, message.id);
          const items = parseFeed(message.items);
          if (message.version !== await feedVersion(state, feed, items)) throw new Error('规则或订阅已变化，请重新检查更新');
          const plan = planSubscription(state, feed, items);
          return applySubscription(state, feed, plan);
        }));
        return;
      }

      case 'RELOAD_TAB': {
        if (typeof message.tabId === 'number') {
          await chrome.tabs.reload(message.tabId);
        }
        sendResponse({ ok: true });
        return;
      }

      case 'CLEAR_ERRORS': {
        await clearErrors();
        sendResponse({ ok: true });
        return;
      }

      case 'GET_PAC_SCRIPT': {
        const state = await getState();
        sendResponse({ ok: true, pacScript: generatePacScript(state) });
        return;
      }

      default:
        sendResponse({ ok: false, error: 'Unknown message type' });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: err?.message || String(err) });
  });

  return true;
});
