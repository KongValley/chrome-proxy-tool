import { MODES, RULE_ACTIONS, RULE_TYPES, routingRules } from '../core/defaults.js';
import { evaluateUrl, findExactTargetRule, implicitBypass, isSiteBypass, isWindows, pathRuleVersion } from '../core/matcher.js';
import { HISTORY_KEY, STORAGE_KEY } from '../core/storage.js';
import { ConnectionError, createStatusReader, sendBackgroundMessage } from '../core/connection.js';

const els = {
  headerSubtitle: document.getElementById('headerSubtitle'),
  masterSwitch: document.getElementById('masterSwitch'),
  disabledPanel: document.getElementById('disabledPanel'),
  resumeHint: document.getElementById('resumeHint'),
  modeSection: document.getElementById('modeSection'),
  siteCard: document.getElementById('siteCard'),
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
  siteFailures: document.getElementById('siteFailures'),
  resourceFilters: document.getElementById('resourceFilters'),
  resourceSelection: document.getElementById('resourceSelection'),
  selectVisible: document.getElementById('selectVisible'),
  btnProxySelected: document.getElementById('btnProxySelected'),
  popupUndo: document.getElementById('popupUndo'),
  btnUndo: document.getElementById('btnUndo'),
  btnHistory: document.getElementById('btnHistory'),
  siteControls: document.getElementById('siteControls'),
  scopeSwitch: document.getElementById('scopeSwitch'),
  scopeDomainLabel: document.getElementById('scopeDomainLabel'),
  scopeExactLabel: document.getElementById('scopeExactLabel'),
  btnSiteProxy: document.getElementById('btnSiteProxy'),
  btnSiteDirect: document.getElementById('btnSiteDirect'),
  btnSiteRemove: document.getElementById('btnSiteRemove'),
  resourceCount: document.getElementById('resourceCount'),
  btnProxyAllResources: document.getElementById('btnProxyAllResources'),
  resourceList: document.getElementById('resourceList'),
  resourceMessage: document.getElementById('resourceMessage'),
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
let pageRequests = null;
let selectedScope = 'domain'; // 'domain' | 'exact'
let toastTimer = null;
let effective = false;
const readStatus = createStatusReader('弹窗', loadInitialStatus);
let visibleHosts = [];
let resourceFilter = 'all';
let latestOperation;
const selectedHosts = new Set();
let bulkPending = false;

function showToast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.classList.remove('show');
  }, msg.length > 24 ? 6000 : 2000);
}

async function sendBgMessage(payload) {
  try {
    return await sendBackgroundMessage(payload);
  } catch (error) {
    if (error instanceof ConnectionError) loadInitialStatus().catch(console.error);
    throw error;
  }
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
    case 'path_rules_changed':
      return '路径匹配记录不足，请刷新页面重新检测。';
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

function canRemove(targetHost, matchType) {
  if (currentState.mode === MODES.GLOBAL) {
    return currentState.bypassList.some(entry => isSiteBypass(entry, targetHost, matchType));
  }
  return Boolean(findExactTargetRule(currentState.rules, targetHost, matchType));
}

const resourceLabels = {
  image: '图片', stylesheet: '样式', script: '脚本', font: '字体',
  xmlhttprequest: '接口', sub_frame: '子页面', media: '音视频', websocket: 'WebSocket',
  ping: '上报', object: '对象',
};

function createResourceRow(host) {
  const row = document.createElement('div');
  row.className = 'resource-row';
  row.dataset.host = host;
  const info = document.createElement('div');
  info.className = 'resource-info';
  const name = document.createElement('div');
  name.className = 'resource-name mono';
  name.textContent = host;
  const detail = document.createElement('div');
  detail.className = 'resource-hint';
  const error = document.createElement('div');
  error.className = 'failure-text';
  info.append(name, detail, error);
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.setAttribute('aria-label', `选择 ${host}`);
  checkbox.addEventListener('change', () => {
    if (checkbox.checked) selectedHosts.add(host);
    else selectedHosts.delete(host);
    updateSelection();
  });
  row.append(checkbox, info);
  for (const [action, text] of [['proxy', '代理'], ['direct', '直连'], ['remove', '移除']]) {
    const button = document.createElement('button');
    button.className = `btn btn-sm btn-site-${action}`;
    button.textContent = text;
    button.title = action === 'remove' ? `移除 ${host} 的精确规则` : `将 ${host} 设为${text}`;
    button.addEventListener('click', () => {
      if (action === 'remove') handleSiteAction('remove', null, host);
      else handleSiteAction('upsert', action, host);
    });
    row.append(button);
  }
  return row;
}

function failureText(entry) {
  if (!entry?.failed) return '';
  const labels = {
    ERR_NAME_NOT_RESOLVED: '域名解析失败', ERR_TIMED_OUT: '连接超时', ERR_CONNECTION_TIMED_OUT: '连接超时',
    ERR_CONNECTION_REFUSED: '连接被拒绝', ERR_CONNECTION_RESET: '连接重置', ERR_BLOCKED_BY_CLIENT: '客户端拦截',
    ERR_EMPTY_RESPONSE: '服务器未返回数据', ERR_FAILED: '请求失败', ERR_CONNECTION_CLOSED: '连接已关闭',
    ERR_PROXY_CONNECTION_FAILED: '代理连接失败', ERR_INTERNET_DISCONNECTED: '网络已断开',
  };
  return `失败 ${entry.failed}/${entry.finished} · ${labels[entry.lastError] || entry.lastError}`;
}

function updateSelection() {
  const count = visibleHosts.filter(host => selectedHosts.has(host)).length;
  els.selectVisible.checked = count > 0 && count === visibleHosts.length;
  els.selectVisible.indeterminate = count > 0 && count < visibleHosts.length;
  els.selectVisible.disabled = !visibleHosts.length || bulkPending;
  els.btnProxySelected.disabled = !count || bulkPending || !currentState.proxies.length;
  els.btnProxySelected.textContent = `选中加代理 (${count})`;
}

function renderResources() {
  if (!currentEval?.manageable) return;
  els.siteFailures.textContent = `当前主机 · ${failureText(pageRequests?.local)}`;
  els.siteFailures.title = pageRequests?.local?.lastError || '';
  els.siteFailures.classList.toggle('hidden', !pageRequests?.local?.failed);
  const hosts = new Map();
  const version = pathRuleVersion(routingRules(currentState));
  for (const [origin, entry] of Object.entries(pageRequests?.origins || {})) {
    let matches = entry.matches || [undefined];
    if (entry.matches && entry.version !== version) matches = [null];
    let counted = false;
    for (const match of matches) {
      const ev = evaluateUrl(currentState, origin, match);
      if (!ev.manageable || ev.host === currentEval.host) continue;
      if (!hosts.has(ev.host)) hosts.set(ev.host, {
        types: new Set(), routes: new Set(), reasons: new Set(), finished: 0, failed: 0, failureTime: 0,
      });
      const group = hosts.get(ev.host);
      if (!counted) {
        group.finished += entry.finished || 0;
        group.failed += entry.failed || 0;
        if (entry.failureTime > group.failureTime) {
          group.lastError = entry.lastError;
          group.failureTime = entry.failureTime;
        }
        counted = true;
      }
      for (const type of entry.types) group.types.add(resourceLabels[type] || '其他');
      group.routes.add(ev.route);
      group.reasons.add(`${origin} · ${describeReason(ev, currentState)}`);
    }
  }
  els.resourceCount.textContent = hosts.size ? `(${hosts.size})` : '';
  const sorted = [...hosts].sort(([, a], [, b]) => b.failed - a.failed);
  const groups = {
    all: sorted, failed: sorted.filter(([, group]) => group.failed),
    direct: sorted.filter(([, group]) => group.routes.has('direct')),
    proxy: sorted.filter(([, group]) => group.routes.has('proxy')),
  };
  const labels = { all: '全部', failed: '失败', direct: '直连', proxy: '代理' };
  const visible = groups[resourceFilter];
  for (const button of els.resourceFilters.children) {
    const filter = button.dataset.filter;
    button.textContent = `${labels[filter]} ${groups[filter].length}`;
    button.classList.toggle('active', resourceFilter === filter);
    button.classList.toggle('has-errors', filter === 'failed' && groups.failed.length > 0);
    button.setAttribute('aria-pressed', String(resourceFilter === filter));
  }
  els.resourceFilters.classList.toggle('hidden', !hosts.size);
  els.resourceSelection.classList.toggle('hidden', !visible.length);
  els.resourceMessage.textContent = !hosts.size
    ? '暂未检测到其他域名，可刷新当前页重新检测。'
    : pageRequests.truncated ? `仅显示前 ${Object.keys(pageRequests.origins).length} 个请求来源涉及的域名。` : '';
  if (hosts.size && !visible.length) els.resourceMessage.textContent = '没有符合条件的域名。';
  const removableHosts = new Set(currentState.mode === MODES.GLOBAL
    ? currentState.bypassList
    : currentState.rules.filter(rule => rule.type === RULE_TYPES.EXACT).map(rule => rule.pattern));
  const rows = new Map();
  const visibleNames = new Set(visible.map(([host]) => host));
  for (const row of [...els.resourceList.children]) {
    if (visibleNames.has(row.dataset.host)) rows.set(row.dataset.host, row);
    else row.remove();
  }
  const actionable = sorted.filter(([host, group]) => !(group.routes.size === 1 && group.routes.has('proxy')) &&
    !implicitBypass(host, isWindows)).map(([host]) => host);
  const available = new Set(actionable);
  visibleHosts = actionable.filter(host => visibleNames.has(host));
  for (const host of selectedHosts) if (!available.has(host) || !visibleNames.has(host)) selectedHosts.delete(host);
  let position = 0;
  for (const [host, group] of visible) {
    const row = rows.get(host) || createResourceRow(host);
    const [checkbox, info, proxy, direct, remove] = row.children;
    checkbox.disabled = !available.has(host) || bulkPending;
    checkbox.checked = selectedHosts.has(host);
    const title = [...group.reasons].join('\n');
    if (info.title !== title) info.title = title;
    let route = '';
    if (effective && group.routes.size === 1) route = group.routes.values().next().value;
    if (effective && group.routes.has('unknown')) route = 'unknown';
    const status = { proxy: '走代理', direct: '直连', system: '系统代理', unknown: '需刷新' }[route];
    const detail = `${[...group.types].join('、')} · ${status || (effective ? '多种路由' : '配置未生效')}`;
    info.children[1].textContent = group.finished && !group.failed ? `${detail} · 成功 ${group.finished} 次` : detail;
    info.lastChild.textContent = failureText(group);
    info.lastChild.title = group.lastError || '';
    proxy.classList.toggle('is-active', route === 'proxy');
    direct.classList.toggle('is-active', route === 'direct');
    proxy.toggleAttribute('disabled', !currentState.proxies.length || implicitBypass(host, isWindows));
    direct.toggleAttribute('disabled', currentState.mode === MODES.DIRECT);
    remove.classList.toggle('hidden', !removableHosts.has(host));
    const at = els.resourceList.children[position++];
    if (at !== row) els.resourceList.insertBefore(row, at || null);
  }

  updateSelection();
  els.btnProxyAllResources.textContent = resourceFilter === 'all' ? '全部加代理' : `${labels[resourceFilter]}项加代理`;
  els.btnProxyAllResources.classList.toggle('hidden', hosts.size === 0);
  els.btnProxyAllResources.disabled = bulkPending || !visibleHosts.length || !currentState.proxies.length;
  els.btnProxyAllResources.title = !currentState.proxies.length
    ? '请先配置代理节点'
    : visibleHosts.length
      ? `将 ${visibleHosts.length} 个未走代理的域名添加为精确主机代理规则`
      : '没有可添加的域名';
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
  els.masterSwitch.checked = state.enabled;
  els.headerSubtitle.textContent = state.enabled ? modeLabels[state.mode] : '已关闭';
  els.disabledPanel.classList.toggle('hidden', state.enabled);
  els.modeSection.classList.toggle('hidden', !state.enabled);
  els.siteCard.classList.toggle('hidden', !state.enabled);
  els.btnReloadTab.classList.toggle('hidden', !state.enabled);
  els.popupUndo.classList.toggle('hidden', !state.enabled || !latestOperation);
  const showProxySelector = state.enabled && (state.mode === MODES.AUTO || state.mode === MODES.GLOBAL);
  els.proxySelectSection.classList.toggle('hidden', !showProxySelector);
  if (!state.enabled) {
    els.resumeHint.textContent = `重新开启后将恢复「${modeLabels[state.mode]}」。`;
    els.footerSummary.textContent = `${state.rules.length} 条规则 · ${state.proxies.length} 个代理节点`;
    return;
  }

  // Mode buttons
  els.modeGrid.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === state.mode);
  });

  // Active proxy selector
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
    els.siteFailures.classList.add('hidden');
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
    els.btnSiteRemove.classList.toggle('hidden', !canRemove(targetHost, matchType));
    renderResources();
  }

  els.chkAutoReload.checked = Boolean(state.settings?.autoReloadOnToggle);

  const enabledRules = routingRules(state).filter((r) => r.enabled !== false).length;
  els.footerSummary.textContent = `${enabledRules} 条启用规则 · ${state.proxies.length} 个代理节点`;
}

async function loadInitialStatus() {
  const res = await readStatus({ includeRequests: true, includeHistory: true });
  if (!res) return;
  if (!currentState) els.masterSwitch.disabled = false;
  const initial = !currentState || currentEval?.host !== res.evaluation?.host;
  if (pageRequests?.documentId !== res.pageRequests?.documentId) {
    selectedHosts.clear();
    resourceFilter = 'all';
    els.reloadPrompt.classList.add('hidden');
    els.resourceList.replaceChildren();
  }
  pageRequests = res.pageRequests;
  effective = res.proxyControl.effective;
  currentState = res.state;
  currentTab = res.activeTab;
  currentEval = res.evaluation;
  latestOperation = res.history?.find(entry => !entry.undone && !entry.expired);
  if (latestOperation) {
    els.btnHistory.textContent = `最近 · ${latestOperation.title}`;
    els.btnUndo.classList.toggle('hidden', Boolean(latestOperation.oversized));
  }

  // If an exact rule already exists for this host, default scope selector to 'exact'
  if (initial && currentEval?.canSplitSubdomain) {
    const exactMatch = findExactTargetRule(currentState.rules, currentEval.host, RULE_TYPES.EXACT);
    selectedScope = exactMatch ? 'exact' : 'domain';
  }

  els.conflictBanner.classList.toggle('hidden', !currentState.enabled || !res.proxyControl?.controlledByOther);

  const recentError = Array.isArray(res.errors) && res.errors.length > 0 ? res.errors[0] : null;
  if (currentState.enabled && recentError && Date.now() - recentError.timestamp < 10 * 60 * 1000) {
    els.errorBannerText.textContent = `最近错误：${recentError.error}`;
    els.errorBanner.classList.remove('hidden');
  } else {
    els.errorBanner.classList.add('hidden');
  }

  render();
  return true;
}

async function saveAndRefresh(change, toastMsg = '') {
  try {
    await sendBgMessage({ type: 'CHANGE_CONFIG', change });
    if (await loadInitialStatus() && toastMsg) showToast(toastMsg);
  } catch (error) {
    render();
    showToast(error.message);
  }
}

async function handleSiteAction(operation, action = null, resourceHost = '') {
  const { targetHost, matchType } = resourceHost
    ? { targetHost: resourceHost, matchType: RULE_TYPES.EXACT }
    : getTargetHostAndType();
  if (!targetHost) return;
  if (operation !== 'remove' && currentState.mode === MODES.SYSTEM &&
      !confirm('将退出系统代理并启用智能分流。所有已有规则将恢复生效，其他网站默认直连。确定切换吗？')) return;

  const res = await sendBgMessage({
    type: 'QUICK_SITE_ACTION',
    operation,
    expectedMode: currentState.mode,
    resource: Boolean(resourceHost),
    documentId: pageRequests?.documentId,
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
  if (res.reloadError) {
    els.reloadPromptText.textContent = `规则已保存，自动刷新失败：${res.reloadError}`;
    els.reloadPrompt.classList.remove('hidden');
  } else if (!currentState.settings?.autoReloadOnToggle) {
    const suffix = res.switchedMode ? '（已自动切换至智能分流）' : '';
    els.reloadPromptText.textContent = operation === 'remove'
      ? `已移除 ${targetHost} 的规则`
      : `已将 ${targetHost} 设为${action === RULE_ACTIONS.PROXY ? '走代理' : '直连'}${suffix}`;
    els.reloadPrompt.classList.remove('hidden');
  } else {
    els.reloadPrompt.classList.add('hidden');
    showToast('规则已生效，已请求刷新当前页');
  }
}

function skippedSummary(skipped) {
  if (!Array.isArray(skipped) || !skipped.length) return '';
  return `；跳过 ${skipped.length} 个：${skipped.map(({ host, reason }) => `${host}（${reason}）`).join('、')}`;
}

async function handleProxyAllResources(hosts) {
  if (bulkPending || !currentState || !currentEval?.manageable || !hosts.length) return;
  if (currentState.mode === MODES.SYSTEM &&
      !confirm('将退出系统代理并启用智能分流。所有已有规则将恢复生效，其他网站默认直连。确定切换吗？')) return;
  bulkPending = true;
  renderResources();
  let res;
  try {
    res = await sendBgMessage({
      type: 'QUICK_SITE_ACTION',
      operation: 'upsert',
      expectedMode: currentState.mode,
      resourceHosts: hosts,
      documentId: pageRequests?.documentId,
      action: RULE_ACTIONS.PROXY,
      proxyId: null,
      tabId: currentTab?.id,
      tabUrl: currentTab?.url,
    }).catch(error => {
      showToast(error.message);
      return null;
    });
  } finally {
    bulkPending = false;
  }
  if (!res) {
    renderResources();
    return;
  }

  effective = res.proxyControl.effective;
  currentState = res.state;
  currentEval = res.evaluation;
  render();

  const skipped = skippedSummary(res.skipped);
  if (!res.changed) {
    els.reloadPrompt.classList.add('hidden');
    if (skipped) showToast(`未添加新的代理规则${skipped}`);
    else showToast(effective ? '当前配置无需修改' : '配置未生效，请查看诊断');
    return;
  }
  if (res.reloadError) {
    els.reloadPromptText.textContent = `规则已保存，自动刷新失败：${res.reloadError}${skipped}`;
    els.reloadPrompt.classList.remove('hidden');
  } else if (!currentState.settings?.autoReloadOnBatchProxy) {
    const suffix = res.switchedMode ? '（已自动切换至智能分流）' : '';
    els.reloadPromptText.textContent = `已将 ${res.added} 个域名设为走代理${suffix}${skipped}`;
    els.reloadPrompt.classList.remove('hidden');
  } else {
    els.reloadPrompt.classList.add('hidden');
    showToast(`已将 ${res.added} 个域名设为走代理，已请求刷新当前页${skipped}`);
  }
}

// Event listeners
els.masterSwitch.addEventListener('change', async () => {
  els.masterSwitch.disabled = true;
  try {
    await saveAndRefresh({ type: 'SET_ENABLED', enabled: els.masterSwitch.checked });
  } finally {
    els.masterSwitch.disabled = false;
  }
});
els.btnProxyAllResources.addEventListener('click', () => handleProxyAllResources(visibleHosts));
els.btnProxySelected.addEventListener('click', () => handleProxyAllResources([...selectedHosts]));
els.resourceFilters.addEventListener('click', event => {
  if (!event.target.dataset.filter) return;
  resourceFilter = event.target.dataset.filter;
  renderResources();
});
els.selectVisible.addEventListener('change', () => {
  selectedHosts.clear();
  if (els.selectVisible.checked) for (const host of visibleHosts) selectedHosts.add(host);
  renderResources();
});
els.btnHistory.addEventListener('click', () => openOptions('history'));
els.btnUndo.addEventListener('click', async () => {
  if (!latestOperation) return;
  els.btnUndo.disabled = true;
  try {
    await sendBgMessage({ type: 'UNDO', id: latestOperation.id });
    els.reloadPrompt.classList.add('hidden');
    if (await loadInitialStatus()) showToast('已撤销，刷新网页即可重新验证');
  } catch (error) {
    showToast(error.message);
  } finally {
    els.btnUndo.disabled = false;
  }
});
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

async function reloadTab() {
  if (!currentTab?.id) return;
  try {
    await sendBgMessage({ type: 'RELOAD_TAB', tabId: currentTab.id });
    els.reloadPrompt.classList.add('hidden');
  } catch (error) {
    showToast(`刷新失败：${error.message}`);
  }
}

els.btnReloadTab.addEventListener('click', reloadTab);
els.btnPromptReload.addEventListener('click', reloadTab);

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
  if (area === 'local' && (changes[STORAGE_KEY] || changes[HISTORY_KEY])) loadInitialStatus().catch(err => showToast(err.message));
  if (area === 'session' && pageRequests) {
    const update = changes[`pageRequests:${pageRequests.documentId}`];
    if (!update) return;
    pageRequests = update.newValue || { documentId: pageRequests.documentId, origins: {} };
    renderResources();
  }
});

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (tabId === currentTab?.id && (change.url || change.status === 'complete')) {
    loadInitialStatus().catch(err => showToast(err.message));
  }
});

chrome.webNavigation.onCommitted.addListener(({ tabId, frameId }) => {
  if (tabId === currentTab?.id && frameId === 0) {
    loadInitialStatus().catch(err => showToast(err.message));
  }
});
chrome.webNavigation.onErrorOccurred.addListener(({ tabId, frameId }) => {
  if (tabId === currentTab?.id && frameId === 0) loadInitialStatus().catch(err => showToast(err.message));
});

chrome.proxy.settings.onChange.addListener(() => loadInitialStatus().catch(err => showToast(err.message)));

loadInitialStatus().catch((err) => {
  els.siteReason.textContent = `初始化失败：${err.message}`;
});
