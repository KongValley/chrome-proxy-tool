import { MODES, RULE_ACTIONS, RULE_TYPES, createDefaultState, normalizeState } from '../core/defaults.js';
import { parseUrlInfo } from '../core/domain.js';
import { evaluateUrl, removeSiteRule, upsertSiteRule } from '../core/matcher.js';
import { buildChromeProxyConfig, generatePacScript } from '../core/pac.js';
import {
  STORAGE_KEY,
  appendError,
  clearErrors,
  loadErrors,
  loadState,
  saveState,
} from '../core/storage.js';

const MENU_ROOT = 'proxypilot_root';
const MENU_PROXY_SITE = 'proxypilot_proxy_site';
const MENU_DIRECT_SITE = 'proxypilot_direct_site';
const MENU_OPEN_OPTIONS = 'proxypilot_open_options';

let cachedState = null;
const authAttempts = new Map();

async function getState() {
  if (!cachedState) {
    cachedState = await loadState();
  }
  return cachedState;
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

async function applyProxySettings(state) {
  const config = buildChromeProxyConfig(state);
  try {
    await chrome.proxy.settings.set({
      value: config,
      scope: 'regular',
    });
  } catch (err) {
    await appendError({
      error: '应用代理设置失败',
      details: err?.message || String(err),
      fatal: true,
    });
  }
  await refreshAllActiveTabBadges(state);
}

async function updateBadgeForTab(tabId, url, state) {
  if (typeof tabId !== 'number' || tabId < 0) return;

  const result = evaluateUrl(state, url || '');
  let text = '';
  let color = '#64748b';
  let title = 'ProxyPilot 代理管家';

  if (state.mode === MODES.SYSTEM) {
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
      if (!state.settings?.enableContextMenu) return;

      chrome.contextMenus.create({
        id: MENU_ROOT,
        title: 'ProxyPilot 代理管家',
        contexts: ['page', 'action'],
      });
      chrome.contextMenus.create({
        id: MENU_PROXY_SITE,
        parentId: MENU_ROOT,
        title: '将当前网站主域名设为走代理',
        contexts: ['page'],
      });
      chrome.contextMenus.create({
        id: MENU_DIRECT_SITE,
        parentId: MENU_ROOT,
        title: '将当前网站主域名设为直连',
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

async function initializeExtension() {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  let state;
  if (!stored[STORAGE_KEY]) {
    state = createDefaultState();
    await saveState(state);
  } else {
    state = normalizeState(stored[STORAGE_KEY]);
  }
  cachedState = state;
  await applyProxySettings(state);
  await syncContextMenus(state);
}

chrome.runtime.onInstalled.addListener(() => {
  initializeExtension();
});

chrome.runtime.onStartup.addListener(() => {
  initializeExtension();
});

chrome.storage.onChanged.addListener(async (changes, areaName) => {
  if (areaName !== 'local' || !changes[STORAGE_KEY]) return;
  const next = normalizeState(changes[STORAGE_KEY].newValue);
  const prevEnableMenu = cachedState?.settings?.enableContextMenu;
  cachedState = next;
  await applyProxySettings(next);
  if (prevEnableMenu !== next.settings?.enableContextMenu) {
    await syncContextMenus(next);
  }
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

chrome.proxy.onProxyError.addListener((details) => {
  appendError(details);
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === MENU_OPEN_OPTIONS) {
    chrome.runtime.openOptionsPage();
    return;
  }

  if (info.menuItemId !== MENU_PROXY_SITE && info.menuItemId !== MENU_DIRECT_SITE) {
    return;
  }

  const url = tab?.url || info.pageUrl || '';
  const parsed = parseUrlInfo(url);
  if (!parsed.manageable) return;

  const state = await getState();
  const action = info.menuItemId === MENU_PROXY_SITE ? RULE_ACTIONS.PROXY : RULE_ACTIONS.DIRECT;
  const targetHost = parsed.baseDomain || parsed.host;
  const matchType = parsed.isIp ? RULE_TYPES.EXACT : RULE_TYPES.DOMAIN;
  const { state: nextState } = upsertSiteRule(state, {
    targetHost,
    matchType,
    action,
    proxyId: null,
  });

  cachedState = await saveState(nextState);
  await applyProxySettings(cachedState);

  if (cachedState.settings?.autoReloadOnToggle && tab?.id) {
    chrome.tabs.reload(tab.id);
  }
});

// Proxy authentication handler for proxies configured with username/password
if (chrome.webRequest?.onAuthRequired) {
  chrome.webRequest.onAuthRequired.addListener(
    (details, asyncCallback) => {
      if (!details.isProxy) {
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

      getState()
        .then((state) => {
          const challengerHost = String(details.challenger?.host || '').toLowerCase();
          const challengerPort = Number(details.challenger?.port || 0);
          const matched = (state.proxies || []).find(
            (p) =>
              p.username &&
              p.host.toLowerCase() === challengerHost &&
              Number(p.port) === challengerPort
          );
          if (matched) {
            asyncCallback({
              authCredentials: {
                username: matched.username,
                password: matched.password || '',
              },
            });
          } else {
            asyncCallback({});
          }
        })
        .catch(() => {
          asyncCallback({});
        });
    },
    { urls: ['<all_urls>'] },
    ['asyncBlocking']
  );
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    switch (message?.type) {
      case 'GET_STATUS': {
        const [state, proxyControl, errors, tabs] = await Promise.all([
          getState(),
          getProxyControlStatus(),
          loadErrors(),
          chrome.tabs.query({ active: true, currentWindow: true }),
        ]);
        const activeTab = tabs[0]
          ? { id: tabs[0].id, url: tabs[0].url || '', title: tabs[0].title || '' }
          : null;
        const evaluation = activeTab ? evaluateUrl(state, activeTab.url) : null;
        sendResponse({ ok: true, state, proxyControl, errors, activeTab, evaluation });
        return;
      }

      case 'SAVE_STATE': {
        const next = await saveState(message.state);
        cachedState = next;
        await applyProxySettings(next);
        await syncContextMenus(next);
        const proxyControl = await getProxyControlStatus();
        sendResponse({ ok: true, state: next, proxyControl });
        return;
      }

      case 'QUICK_SITE_ACTION': {
        const state = await getState();
        const { operation, targetHost, matchType, action, proxyId, tabId, tabUrl } = message;
        let result;
        if (operation === 'remove') {
          result = removeSiteRule(state, targetHost, matchType || null);
        } else {
          result = upsertSiteRule(state, {
            targetHost,
            matchType: matchType || RULE_TYPES.DOMAIN,
            action,
            proxyId: proxyId ?? null,
          });
        }
        const saved = await saveState(result.state);
        cachedState = saved;
        await applyProxySettings(saved);
        if (saved.settings?.autoReloadOnToggle && typeof tabId === 'number') {
          chrome.tabs.reload(tabId);
        }
        const evaluation = tabUrl ? evaluateUrl(saved, tabUrl) : null;
        sendResponse({
          ok: true,
          state: saved,
          switchedMode: Boolean(result.switchedMode),
          evaluation,
        });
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
