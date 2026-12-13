import { MODES, RULE_ACTIONS, RULE_TYPES } from '../core/defaults.js';
import { findExactTargetRule, implicitBypass, isSiteBypass, isWindows } from '../core/matcher.js';
import { STORAGE_KEY } from '../core/storage.js';

const els = {
  headerSubtitle: document.getElementById('headerSubtitle'),
  btnReloadTab: document.getElementById('btnReloadTab'),
  btnOpenOptions: document.getElementById('btnOpenOptions'),
  conflictBanner: document.getElementById('conflictBanner'),
  errorBanner: document.getElementById('errorBanner'),
  errorBannerText: document.getElementById('errorBannerText'),
  btnViewErrors: document.getElementById('btnViewErrors'),
  modeGrid: document.getElementById('modeGrid'),
  proxySelectSection: document.getElementById('proxySelectSection'),
  activeProxyDot: document.getElementById('activeProxyDot'),
  activeProxySelect: document.getElementById('activeProxySelect'),
  btnManageProxies: document.getElementById('btnManageProxies'),
  siteHost: document.getElementById('siteHost'),
  siteStatusPill: document.getElementById('siteStatusPill'),
  siteReason: document.getElementById('siteReason'),
  siteControls: document.getElementById('siteControls'),
  scopeSwitch: document.getElementById('scopeSwitch'),
  scopeDomainLabel: document.getElementById('scopeDomainLabel'),
  scopeExactLabel: document.getElementById('scopeExactLabel'),
  btnSiteProxy: document.getElementById('btnSiteProxy'),
  btnSiteDirect: document.getElementById('btnSiteDirect'),
  btnSiteRemove: document.getElementById('btnSiteRemove'),
  reloadPrompt: document.getElementById('reloadPrompt'),
  reloadPromptText: document.getElementById('reloadPromptText'),
  btnPromptReload: document.getElementById('btnPromptReload'),
  chkAutoReload: document.getElementById('chkAutoReload'),
  footerSummary: document.getElementById('footerSummary'),
  btnFooterOptions: document.getElementById('btnFooterOptions'),
  toast: document.getElementById('toast'),
};

let currentState = null;
let currentTab = null;
let currentEval = null;
let selectedScope = 'domain'; // 'domain' | 'exact'
let toastTimer = null;
let effective = false;
let refreshId = 0;

function showToast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.classList.remove('show');
  }, msg.length > 24 ? 6000 : 2000);
}

async function sendBgMessage(payload) {
  const res = await chrome.runtime.sendMessage(payload);
  if (!res?.ok) {
    throw new Error(res?.error || '操作失败');
  }
  return res;
}

function openOptions(hash = '') {
  const url = chrome.runtime.getURL(`src/options/options.html${hash ? `#${hash}` : ''}`);
  chrome.tabs.create({ url });
}

function getTargetHostAndType() {
  if (!currentEval?.manageable) return { targetHost: '', matchType: RULE_TYPES.DOMAIN };
  if (currentEval.isIp || !currentEval.canSplitSubdomain) {
    return {
      targetHost: currentEval.host,
      matchType: currentEval.isIp ? RULE_TYPES.EXACT : RULE_TYPES.DOMAIN,
    };
  }
  if (selectedScope === 'exact') {
    return { targetHost: currentEval.host, matchType: RULE_TYPES.EXACT };
  }
  return { targetHost: currentEval.baseDomain, matchType: RULE_TYPES.DOMAIN };
}

function describeReason(ev, state) {
  if (!ev || !ev.manageable) {
    return '浏览器内部页面或非 HTTP(S) 页面，无法按域名配置代理。';
  }
  if (implicitBypass(ev.host, isWindows)) return 'Chrome 对此地址内置直连，网站代理规则无法覆盖。';
  switch (ev.reason) {
    case 'mode_direct':
      return '当前所有网站均直连。点击“走代理”将启用已有分流规则，未命中规则的网站默认直连。';
    case 'mode_system':
      return '当前跟随系统代理。按网站切换将退出系统代理，启用已有分流规则，默认直连。';
    case 'mode_global':
      return ev.proxy
        ? `当前为“全局代理”模式，流量经由 ${ev.proxy.name} (${ev.proxy.scheme.toUpperCase()} ${ev.proxy.host}:${ev.proxy.port})。`
        : '全局代理模式，但尚未配置可用的代理服务器。';
    case 'bypass_list':
      return `命中直连白名单：${ev.matchedBypass}`;
    case 'no_proxy_configured':
      return '未配置可用的代理服务器，已回退为直连。请先添加代理节点。';
    case 'rule_match': {
      const r = ev.matchedRule;
      const typeMap = {
        [RULE_TYPES.DOMAIN]: '域名',
        [RULE_TYPES.EXACT]: '精确主机',
        [RULE_TYPES.WILDCARD]: '通配符',
        [RULE_TYPES.REGEX]: '正则',
      };
      const actionText = r.action === RULE_ACTIONS.PROXY
        ? `走代理 (${ev.proxy?.name || '默认代理'})`
        : '直连';
      return `命中${typeMap[r.type] || ''}规则「${r.pattern}」→ ${actionText}`;
    }
    case 'auto_default': {
      const defText = state.autoDefaultAction === RULE_ACTIONS.PROXY
        ? `走代理 (${ev.proxy?.name || '默认代理'})`
        : '直连';
      return `未命中自定义规则，按智能分流默认策略 → ${defText}`;
    }
    default:
      return '';
  }
}

function render() {
  if (!currentState) return;
  const state = currentState;

  const modeLabels = {
    [MODES.DIRECT]: '直接连接模式',
    [MODES.AUTO]: state.autoDefaultAction === RULE_ACTIONS.PROXY
      ? '智能分流 · 默认走代理'
      : '智能分流 · 默认直连',
    [MODES.GLOBAL]: '全局代理模式',
    [MODES.SYSTEM]: '跟随系统代理',
  };
  els.headerSubtitle.textContent = modeLabels[state.mode] || '';

  // Mode buttons
  els.modeGrid.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === state.mode);
  });

  // Active proxy selector
  const showProxySelector = state.mode === MODES.AUTO || state.mode === MODES.GLOBAL;
  els.proxySelectSection.classList.toggle('hidden', !showProxySelector);

  els.activeProxySelect.innerHTML = '';
  if (state.proxies.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '尚未配置代理服务器（点击右上角添加）';
    els.activeProxySelect.appendChild(opt);
    els.activeProxyDot.style.background = '#94a3b8';
  } else {
    for (const p of state.proxies) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = `${p.name} · ${p.scheme.toUpperCase()} ${p.host}:${p.port}`;
      if (p.id === state.activeProxyId) opt.selected = true;
      els.activeProxySelect.appendChild(opt);
    }
    const active = state.proxies.find((p) => p.id === state.activeProxyId) || state.proxies[0];
    els.activeProxyDot.style.background = active?.color || '#2563eb';
  }

  // Current site card
  const ev = currentEval;
  if (!ev || !ev.manageable) {
    els.siteHost.textContent = currentTab?.url ? (currentTab.url.split('/')[0] || '内部页面') : '无活动页面';
    els.siteStatusPill.className = 'pill pill-neutral';
    els.siteStatusPill.textContent = '不可配置';
    els.siteReason.textContent = describeReason(ev, state);
    els.siteControls.classList.add('hidden');
  } else {
    els.siteHost.textContent = ev.host;
    els.siteHost.title = ev.url;
    els.siteControls.classList.remove('hidden');

    if (!effective) {
      els.siteStatusPill.className = 'pill pill-warning';
      els.siteStatusPill.textContent = '配置未生效';
    } else if (ev.route === 'proxy') {
      els.siteStatusPill.className = 'pill pill-proxy';
      els.siteStatusPill.textContent = `● 走代理`;
    } else if (ev.route === 'system') {
      els.siteStatusPill.className = 'pill pill-warning';
      els.siteStatusPill.textContent = '◐ 系统代理';
    } else {
      els.siteStatusPill.className = 'pill pill-direct';
      els.siteStatusPill.textContent = '○ 直连';
    }

    els.siteReason.textContent = effective ? describeReason(ev, state) : '请查看诊断页面中的代理控制权和错误日志。';

    // Scope switch (root domain vs exact subdomain)
    if (ev.canSplitSubdomain) {
      els.scopeSwitch.classList.remove('hidden');
      els.scopeDomainLabel.textContent = ev.baseDomain;
      els.scopeExactLabel.textContent = ev.host;
      els.scopeSwitch.querySelectorAll('.scope-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.scope === selectedScope);
      });
    } else {
      els.scopeSwitch.classList.add('hidden');
      selectedScope = 'domain';
    }

    // Highlight active route buttons
    els.btnSiteProxy.classList.toggle('is-active', ev.route === 'proxy');
    els.btnSiteDirect.classList.toggle('is-active', ev.route === 'direct');
    els.btnSiteProxy.disabled = state.proxies.length === 0 || implicitBypass(ev.host, isWindows);
    els.btnSiteDirect.disabled = state.mode === MODES.DIRECT;

    // Show Remove button if a custom rule or bypass entry exists for selected target
    const { targetHost, matchType } = getTargetHostAndType();
    let hasRemovable = false;
    if (state.mode === MODES.GLOBAL) {
      hasRemovable = state.bypassList.some(entry => isSiteBypass(entry, targetHost, matchType));
    } else {
      hasRemovable = Boolean(findExactTargetRule(state.rules, targetHost, matchType));
    }
    els.btnSiteRemove.classList.toggle('hidden', !hasRemovable);
  }

  els.chkAutoReload.checked = Boolean(state.settings?.autoReloadOnToggle);

  const enabledRules = state.rules.filter((r) => r.enabled !== false).length;
  els.footerSummary.textContent = `${enabledRules} 条启用规则 · ${state.proxies.length} 个代理节点`;
}

async function loadInitialStatus() {
  const request = ++refreshId;
  const res = await sendBgMessage({ type: 'GET_STATUS' });
  if (request !== refreshId) return;
  const initial = !currentState;
  effective = res.proxyControl.effective;
  currentState = res.state;
  currentTab = res.activeTab;
  currentEval = res.evaluation;

  // If an exact rule already exists for this host, default scope selector to 'exact'
  if (initial && currentEval?.canSplitSubdomain) {
    const exactMatch = findExactTargetRule(currentState.rules, currentEval.host, RULE_TYPES.EXACT);
    selectedScope = exactMatch ? 'exact' : 'domain';
  }

  els.conflictBanner.classList.toggle('hidden', !res.proxyControl?.controlledByOther);

  const recentError = Array.isArray(res.errors) && res.errors.length > 0 ? res.errors[0] : null;
  if (recentError && Date.now() - recentError.timestamp < 10 * 60 * 1000) {
    els.errorBannerText.textContent = `最近错误：${recentError.error}`;
    els.errorBanner.classList.remove('hidden');
  } else {
    els.errorBanner.classList.add('hidden');
  }

  render();
}

async function saveAndRefresh(change, toastMsg = '') {
  try {
    await sendBgMessage({ type: 'CHANGE_CONFIG', change });
    await loadInitialStatus();
    if (toastMsg) showToast(toastMsg);
  } catch (error) {
    render();
    showToast(error.message);
  }
}

async function handleSiteAction(operation, action = null) {
  const { targetHost, matchType } = getTargetHostAndType();
  if (!targetHost) return;
  if (operation !== 'remove' && currentState.mode === MODES.SYSTEM &&
      !confirm('将退出系统代理并启用智能分流。所有已有规则将恢复生效，其他网站默认直连。确定切换吗？')) return;

  const res = await sendBgMessage({
    type: 'QUICK_SITE_ACTION',
    operation,
    expectedMode: currentState.mode,
    targetHost,
    matchType,
    action,
    proxyId: null,
    tabId: currentTab?.id,
    tabUrl: currentTab?.url,
  }).catch(error => {
    showToast(error.message);
    return null;
  });
  if (!res) return;

  effective = res.proxyControl.effective;
  currentState = res.state;
  currentEval = res.evaluation;
  render();

  if (!res.changed) {
    els.reloadPrompt.classList.add('hidden');
    showToast(effective ? '当前配置无需修改' : '配置未生效，请查看诊断');
    return;
  }
  if (!currentState.settings?.autoReloadOnToggle) {
    const suffix = res.switchedMode ? '（已自动切换至智能分流）' : '';
    els.reloadPromptText.textContent = operation === 'remove'
      ? `已移除 ${targetHost} 的规则`
      : `已将 ${targetHost} 设为${action === RULE_ACTIONS.PROXY ? '走代理' : '直连'}${suffix}`;
    els.reloadPrompt.classList.remove('hidden');
  } else {
    showToast('已生效并刷新当前页');
  }
}

// Event listeners
els.modeGrid.addEventListener('click', async (e) => {
  const btn = e.target.closest('.mode-btn');
  if (!btn || !currentState) return;
  const nextMode = btn.dataset.mode;
  if (nextMode === currentState.mode && effective) return;
  await saveAndRefresh({ type: 'SET_MODE', mode: nextMode }, `已切换至${btn.querySelector('.mode-title').textContent}`);
});

els.activeProxySelect.addEventListener('change', async () => {
  if (!currentState || !els.activeProxySelect.value) return;
  await saveAndRefresh(
    { type: 'SET_ACTIVE_PROXY', id: els.activeProxySelect.value },
    '已切换默认代理节点'
  );
});

els.scopeSwitch.addEventListener('click', (e) => {
  const btn = e.target.closest('.scope-btn');
  if (!btn) return;
  selectedScope = btn.dataset.scope;
  render();
});

els.btnSiteProxy.addEventListener('click', () => handleSiteAction('upsert', RULE_ACTIONS.PROXY));
els.btnSiteDirect.addEventListener('click', () => handleSiteAction('upsert', RULE_ACTIONS.DIRECT));
els.btnSiteRemove.addEventListener('click', () => handleSiteAction('remove'));

els.btnReloadTab.addEventListener('click', async () => {
  if (currentTab?.id) {
    await sendBgMessage({ type: 'RELOAD_TAB', tabId: currentTab.id });
    els.reloadPrompt.classList.add('hidden');
  }
});

els.btnPromptReload.addEventListener('click', async () => {
  if (currentTab?.id) {
    await sendBgMessage({ type: 'RELOAD_TAB', tabId: currentTab.id });
    els.reloadPrompt.classList.add('hidden');
  }
});

els.chkAutoReload.addEventListener('change', async () => {
  if (!currentState) return;
  await saveAndRefresh({
    type: 'SET_PREFERENCES',
    settings: {
      autoReloadOnToggle: els.chkAutoReload.checked,
    },
  });
});

els.btnOpenOptions.addEventListener('click', () => openOptions('rules'));
els.btnFooterOptions.addEventListener('click', () => openOptions('rules'));
els.btnManageProxies.addEventListener('click', () => openOptions('proxies'));
els.btnViewErrors.addEventListener('click', () => openOptions('diagnostics'));

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[STORAGE_KEY]) loadInitialStatus().catch(err => showToast(err.message));
});

chrome.proxy.settings.onChange.addListener(() => loadInitialStatus().catch(err => showToast(err.message)));

loadInitialStatus().catch((err) => {
  els.siteReason.textContent = `初始化失败：${err.message}`;
});
