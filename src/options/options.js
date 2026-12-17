import {
  DEFAULT_BYPASS_LIST,
  MODES,
  PROXY_COLORS,
  RULE_ACTIONS,
  RULE_TYPES,
  createDefaultState,
  generateId,
  routingRules,
} from '../core/defaults.js';
import { changeConfig, deletionImpact, editChange, equalConfig, parseConfig, parseRuleImport, planImport, validateProxyDependencies } from '../core/config.js';
import { parseBypass } from '../core/hosts.js';
import { HISTORY_KEY, STORAGE_KEY } from '../core/storage.js';
import { auditRules } from '../core/audit.js';
import { button, groupOptions, setupManagement } from './management.js';
import {
  normalizePattern,
  parseBatchLines,
  validateProxy,
  validateRule,
} from '../core/domain.js';
import { evaluateUrl, matchesRule } from '../core/matcher.js';
import { generatePacScript } from '../core/pac.js';

const RULE_TYPE_LABELS = {
  [RULE_TYPES.DOMAIN]: '域名及子域名',
  [RULE_TYPES.EXACT]: '精确主机',
  [RULE_TYPES.WILDCARD]: '通配符',
  [RULE_TYPES.REGEX]: '正则表达式',
};

const MODE_LABELS = {
  [MODES.DIRECT]: '直接连接',
  [MODES.AUTO]: '智能分流',
  [MODES.GLOBAL]: '全局代理',
  [MODES.SYSTEM]: '系统代理',
};

const CONTROL_LABELS = {
  controlled_by_this_extension: '正常（由 ProxyPilot 控制）',
  controllable_by_this_extension: '可控制',
  controlled_by_other_extensions: '冲突（被其他扩展接管）',
  not_controllable: '受限（系统或企业策略锁定）',
};

let state = null;
let proxyControl = null;
let errorLogs = [];
let editingRule = null;
let editingProxy = null;
let batchPlan = null;
let jsonRules = null;
let selectedProxyColor = PROXY_COLORS[0];
let toastTimer = null;
let pageIndex = 0;
const PAGE_SIZE = 50;
let activeTab = 'rules';
let bypassOriginal = null;
let refreshId = 0;
let pendingChanges = 0;
let operations = [];
let audit = new Map();
const ignored = new Map();
const selected = new Set();
let filteredRules = [];
const ALL_GROUPS = ' ';

function createArrowIcon(direction) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'ui-icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const line = document.createElementNS(ns, 'line');
  line.setAttribute('x1', '12');
  line.setAttribute('y1', direction === 'up' ? '19' : '5');
  line.setAttribute('x2', '12');
  line.setAttribute('y2', direction === 'up' ? '5' : '19');
  const head = document.createElementNS(ns, 'polyline');
  head.setAttribute('points', direction === 'up' ? '6 11 12 5 18 11' : '6 13 12 19 18 13');
  svg.append(line, head);
  return svg;
}

const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), msg.length > 24 ? 6000 : 2200);
}

async function sendBg(payload) {
  const res = await chrome.runtime.sendMessage(payload);
  if (!res?.ok) throw new Error(res?.error || '请求失败');
  return res;
}

async function persistChange(change, toastMsg = '') {
  pendingChanges++;
  try {
    const payload = change.type === 'SAVE_STATE' ? change : { type: 'CHANGE_CONFIG', change };
    const res = await sendBg(payload);
    if (change.type === 'SET_BYPASS' || change.type === 'SAVE_STATE') bypassOriginal = null;
    if (change.type === 'SAVE_STATE') {
      resetRuleForm();
      resetProxyForm();
    }
    await refreshDiagnostics().catch(err => showToast(err.message));
    if (res.historyFull) showToast('配置已保存，本次更改超出历史容量，无法撤销');
    else if (toastMsg) showToast(toastMsg);
    return res;
  } catch (err) {
    await refreshDiagnostics().catch(console.error);
    if (change.type === 'IMPORT_JSON_RULES' && err.message === '未知配置操作') {
      showToast('请在 chrome://extensions/ 中重新加载 ProxyPilot，再打开分流规则导入 JSON');
    } else {
      showToast(`保存失败：${err.message}`);
    }
    return null;
  } finally {
    pendingChanges--;
  }
}

function switchTab(tabName) {
  const valid = ['rules', 'groups', 'subscriptions', 'history', 'proxies', 'diagnostics', 'settings'];
  const target = valid.includes(tabName) ? tabName : 'rules';
  activeTab = target;
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === target);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${target}`);
  });
  if (location.hash !== `#${target}`) {
    history.replaceState(null, '', `#${target}`);
  }
  if (target === 'diagnostics' || target === 'history') refreshDiagnostics().catch(err => showToast(err.message));
  else renderAll();
}

function populateProxyDropdowns() {
  const targets = [$('ruleProxyId'), $('batchProxyId')];
  for (const select of targets) {
    const prevVal = select.value;
    select.innerHTML = '';
    const defaultOpt = document.createElement('option');
    defaultOpt.value = '';
    const active = state.proxies.find((p) => p.id === state.activeProxyId);
    defaultOpt.textContent = active ? `跟随默认代理 (${active.name})` : '跟随默认代理';
    select.appendChild(defaultOpt);

    for (const p of state.proxies) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = `${p.name} (${p.scheme.toUpperCase()} ${p.host}:${p.port})`;
      select.appendChild(opt);
    }
    if (prevVal) {
      if (![...select.options].some(o => o.value === prevVal)) {
        const missing = new Option('所选节点已删除，请重新选择', prevVal);
        missing.disabled = true;
        select.add(missing);
      }
      select.value = prevVal;
    }
  }
}

function renderSidebarAndBanners() {
  $('masterSwitch').checked = state.enabled;
  $('disabledHint').classList.toggle('hidden', state.enabled);
  $('modeLabel').textContent = state.enabled ? '当前工作模式' : '开启后使用的模式';
  $('sidebarModeSelect').value = state.mode;
  $('navRuleCount').textContent = String(state.rules.length);
  $('navGroupCount').textContent = String(state.groups.length);
  const pending = state.subscriptions.filter(feed => feed.check?.pending || feed.check?.error).length;
  $('navFeedCount').textContent = String(pending);
  $('navFeedCount').classList.toggle('hidden', !pending);
  $('navProxyCount').textContent = String(state.proxies.length);

  const errBadge = $('navErrorCount');
  errBadge.textContent = String(errorLogs.length);
  errBadge.classList.toggle('hidden', errorLogs.length === 0);

  const conflict = state.enabled && !proxyControl?.effective;
  $('globalConflictAlert').classList.toggle('hidden', !conflict);
  if (conflict) {
    $('conflictLevelText').textContent = proxyControl?.controlledByOther
      ? 'Chrome 代理设置由其他扩展或系统策略控制。'
      : proxyControl?.error || 'Chrome 当前使用的代理配置与已保存配置不一致，请查看诊断。';
  }
}

function updateBulkActions() {
  $('selectRules').checked = filteredRules.length > 0 && filteredRules.length === selected.size;
  $('selectRules').indeterminate = selected.size > 0 && selected.size < filteredRules.length;
  $('selectRules').disabled = !filteredRules.length;
  $('selectedCount').textContent = selected.size ? `· 已选 ${selected.size} 条` : `(${filteredRules.length})`;
  $('bulkActions').classList.toggle('hidden', !selected.size);
}

async function bulk(rules, patch) {
  if (!rules.length) return;
  const done = await persistChange({ type: 'BULK_RULES', ids: rules.map(rule => rule.id), expected: rules, ...patch },
    `已处理 ${rules.length} 条规则`);
  if (done) {
    selected.clear();
    if (activeTab === 'rules') renderRulesTab();
  }
}

function viewGroup(group, rule = null) {
  $('ruleSearchInput').value = '';
  $('ruleFilterAction').value = 'all';
  $('auditFilter').value = 'all';
  selected.clear();
  switchTab('rules');
  $('ruleFilterGroup').value = group;
  showPage(rule ? Math.floor(state.rules.indexOf(rule) / PAGE_SIZE) : 0);
  const target = rule && [...$('rulesList').children].find(row => row.dataset.id === rule.id);
  (target || $('rulePanel')).scrollIntoView({ block: target ? 'center' : 'start' });
  target?.focus({ preventScroll: true });
}

const management = setupManagement({
  persist: persistChange, send: sendBg, refresh: refreshDiagnostics, notify: showToast, viewGroup, bulk,
});

function renderIssue(rule, issue, main) {
  const detail = document.createElement('div');
  detail.className = 'issue-text';
  detail.textContent = issue.reason;
  const tools = document.createElement('div');
  tools.className = 'issue-actions';
  if (issue.blocker) {
    tools.append(button('定位前置规则', () => viewGroup(ALL_GROUPS, issue.blocker)));
    if (issue.kind === 'shadow') tools.append(button('移至该规则前', () => persistChange({
      type: 'MOVE_RULE', id: rule.id, targetId: issue.blocker.id,
    }, '已调整优先级')));
  } else if (['bypass', 'partial'].includes(issue.kind) && !issue.reason.startsWith('Chrome')) {
    tools.append(button('查看白名单', () => {
      switchTab('proxies');
      $('bypassTextarea').focus();
    }));
  }
  tools.append(button('本次忽略', () => {
    ignored.set(rule.id, issue.reason);
    renderRulesTab();
  }));
  main.append(detail, tools);
}

function renderRulesTab() {
  // Default policy buttons
  $('defaultPolicyGroup').querySelectorAll('.seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.action === state.autoDefaultAction);
  });

  populateProxyDropdowns();
  groupOptions($('ruleGroup'), state.groups, null, true);
  groupOptions($('bulkGroup'), state.groups);
  groupOptions($('ruleFilterGroup'), state.groups, new Option('全部分组', ALL_GROUPS));
  if (!$('batchModal').classList.contains('hidden')) updateBatchPreview();
  $('ruleProxyWrap').classList.toggle('hidden', $('ruleAction').value === RULE_ACTIONS.DIRECT);

  const search = $('ruleSearchInput').value.trim().toLowerCase();
  const filterAction = $('ruleFilterAction').value;
  const filterGroup = $('ruleFilterGroup').value;
  const result = $('auditFilter').value;
  const issues = new Map([...audit].filter(([rule, issue]) => ignored.get(rule.id) !== issue.reason));
  const counts = { shadow: 0, duplicate: 0, bypass: 0, invalid: 0, partial: 0 };
  for (const issue of issues.values()) counts[issue.kind]++;
  const effective = routingRules(state);
  const disabled = effective.filter(rule => !rule.enabled).length;
  const ignoredCount = audit.size - issues.size;
  $('showIgnored').classList.toggle('hidden', !ignoredCount);
  $('auditSummary').textContent = `覆盖与冲突 ${counts.shadow} · 重复 ${counts.duplicate} · 直连优先 ${counts.bypass + counts.partial} · 失效 ${counts.invalid} · 已停用 ${disabled}`
    + (ignoredCount ? ` · 已忽略 ${ignoredCount}` : '');

  const container = $('rulesList');
  container.innerHTML = '';

  const filtered = state.rules
    .map((rule, index) => ({ rule, index }))
    .filter(({ rule, index }) => {
      if (filterAction !== 'all' && rule.action !== filterAction) return false;
      if (filterGroup !== ALL_GROUPS && rule.group !== filterGroup) return false;
      const kind = issues.get(rule)?.kind;
      if (result === 'issues' && !kind) return false;
      if (result === 'disabled' && effective[index].enabled) return false;
      if (!['all', 'issues', 'disabled'].includes(result) && (kind === 'partial' ? 'bypass' : kind) !== result) return false;
      if (search) {
        const hay = `${rule.pattern} ${rule.note || ''}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

  filteredRules = filtered.map(({ rule }) => rule);
  const visibleIds = new Set(filteredRules.map(rule => rule.id));
  for (const id of selected) if (!visibleIds.has(id)) selected.delete(id);
  updateBulkActions();
  const pages = Math.ceil(filtered.length / PAGE_SIZE);
  pageIndex = Math.max(0, Math.min(pageIndex, pages - 1));
  $('rulePages').classList.toggle('hidden', pages <= 1);
  $('pageInfo').textContent = `${pageIndex + 1} / ${pages}`;
  $('prevPage').disabled = pageIndex === 0;
  $('nextPage').disabled = pageIndex >= pages - 1;
  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = state.rules.length === 0
      ? '尚未添加任何分流规则。你可以在上方添加规则、批量导入，或直接在浏览器工具栏弹窗一键添加当前网站。'
      : '没有找到符合筛选条件的规则。';
    container.appendChild(empty);
    return;
  }

  const proxyById = new Map(state.proxies.map((p) => [p.id, p]));
  const activeProxy = proxyById.get(state.activeProxyId) || state.proxies[0] || null;

  for (const { rule, index } of filtered.slice(pageIndex * PAGE_SIZE, (pageIndex + 1) * PAGE_SIZE)) {
    const row = document.createElement('div');
    row.className = `rule-row${effective[index].enabled ? '' : ' disabled'}`;
    row.dataset.id = rule.id;
    row.tabIndex = -1;
    const select = document.createElement('input');
    select.type = 'checkbox';
    select.className = 'rule-checkbox';
    select.checked = selected.has(rule.id);
    select.setAttribute('aria-label', `选择 ${rule.pattern}`);
    select.addEventListener('change', () => {
      if (select.checked) selected.add(rule.id);
      else selected.delete(rule.id);
      updateBulkActions();
    });
    row.draggable = true;
    row.addEventListener('dragstart', event => event.dataTransfer.setData('application/x-proxypilot-rule', rule.id));
    row.addEventListener('dragover', event => {
      if (!event.dataTransfer.types.includes('application/x-proxypilot-rule')) return;
      event.preventDefault();
      const rect = row.getBoundingClientRect();
      const after = event.clientY > rect.top + rect.height / 2;
      row.classList.toggle('drop-before', !after);
      row.classList.toggle('drop-after', after);
    });
    row.addEventListener('dragleave', () => row.classList.remove('drop-before', 'drop-after'));
    row.addEventListener('drop', event => {
      const after = row.classList.contains('drop-after');
      row.classList.remove('drop-before', 'drop-after');
      const id = event.dataTransfer.getData('application/x-proxypilot-rule');
      if (!id || id === rule.id) return;
      event.preventDefault();
      persistChange({ type: 'MOVE_RULE', id, targetId: rule.id, after }, '已调整优先级');
    });

    // Toggle switch
    const switchLabel = document.createElement('label');
    switchLabel.className = 'switch';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.setAttribute('aria-label', `启用 ${rule.pattern}`);
    cb.checked = rule.enabled !== false;
    cb.addEventListener('change', () => {
      persistChange(editChange('EDIT_RULE', rule, { enabled: cb.checked }));
    });
    const slider = document.createElement('span');
    slider.className = 'switch-slider';
    switchLabel.append(cb, slider);

    // Main text
    const main = document.createElement('div');
    main.className = 'rule-main';

    const topLine = document.createElement('div');
    topLine.className = 'rule-top-line';

    const typeTag = document.createElement('span');
    typeTag.className = 'rule-type-tag';
    typeTag.textContent = RULE_TYPE_LABELS[rule.type] || rule.type;

    const patternEl = document.createElement('span');
    patternEl.className = 'rule-pattern mono';
    patternEl.textContent = rule.pattern;

    topLine.append(typeTag, patternEl);
    const source = state.subscriptions.find(item => item.id === rule.subscriptionId);
    const group = state.pausedGroups.includes(rule.group) ? `${rule.group} · 已暂停` : rule.group;
    for (const text of [group, source && `订阅 · ${source.name}`].filter(Boolean)) {
      const tag = document.createElement('span');
      tag.className = 'group-tag';
      tag.textContent = text;
      topLine.append(tag);
    }
    main.appendChild(topLine);

    if (rule.note && rule.note !== `常用网站 · ${rule.group}`) {
      const noteEl = document.createElement('div');
      noteEl.className = 'rule-note';
      noteEl.textContent = rule.note;
      main.appendChild(noteEl);
    }

    if (issues.has(rule)) renderIssue(rule, issues.get(rule), main);

    // Action pill
    const pill = document.createElement('span');
    if (rule.action === RULE_ACTIONS.DIRECT) {
      pill.className = 'pill pill-direct';
      pill.textContent = '直连';
    } else {
      const targetProxy = rule.proxyId ? proxyById.get(rule.proxyId) : activeProxy;
      pill.className = 'pill pill-proxy';
      pill.textContent = rule.proxyId && targetProxy
        ? `走代理 · ${targetProxy.name}`
        : `走代理 · 默认`;
    }

    // Action buttons
    const actions = document.createElement('div');
    actions.className = 'rule-row-actions';

    const btnUp = document.createElement('button');
    btnUp.className = 'icon-btn';
    btnUp.title = '上移优先级';
    btnUp.setAttribute('aria-label', '上移优先级');
    btnUp.appendChild(createArrowIcon('up'));
    btnUp.disabled = index === 0;
    btnUp.addEventListener('click', () => persistChange({ type: 'MOVE_RULE', id: rule.id, delta: -1 }));

    const btnDown = document.createElement('button');
    btnDown.className = 'icon-btn';
    btnDown.title = '下移优先级';
    btnDown.setAttribute('aria-label', '下移优先级');
    btnDown.appendChild(createArrowIcon('down'));
    btnDown.disabled = index === state.rules.length - 1;
    btnDown.addEventListener('click', () => persistChange({ type: 'MOVE_RULE', id: rule.id, delta: 1 }));

    const btnEdit = document.createElement('button');
    btnEdit.className = 'btn btn-ghost btn-sm';
    btnEdit.textContent = '编辑';
    btnEdit.addEventListener('click', () => startEditRule(rule));

    const btnDel = document.createElement('button');
    btnDel.className = 'btn btn-ghost btn-sm';
    btnDel.style.color = 'var(--danger)';
    btnDel.textContent = '删除';
    btnDel.addEventListener('click', () => {
      if (editingRule?.id === rule.id) resetRuleForm();
      persistChange({ type: 'DELETE_RULE', id: rule.id }, '已删除规则');
    });

    actions.append(btnUp, btnDown, btnEdit, btnDel);
    row.append(select, switchLabel, main, pill, actions);
    container.appendChild(row);
  }
}

function startEditRule(rule) {
  editingRule = rule;
  $('ruleFormTitle').textContent = '编辑规则';
  $('btnSubmitRule').textContent = '保存修改';
  $('btnCancelEditRule').classList.remove('hidden');
  $('rulePattern').value = rule.pattern;
  $('ruleType').value = rule.type;
  $('ruleAction').value = rule.action;
  $('ruleProxyId').value = rule.proxyId || '';
  $('ruleNote').value = rule.note || '';
  $('ruleGroup').value = rule.group || '';
  $('ruleProxyWrap').classList.toggle('hidden', rule.action === RULE_ACTIONS.DIRECT);
  $('ruleFormError').classList.add('hidden');
  $('rulePattern').focus();
}

function resetRuleForm() {
  editingRule = null;
  $('ruleFormTitle').textContent = '添加新规则';
  $('btnSubmitRule').textContent = '添加规则';
  $('btnCancelEditRule').classList.add('hidden');
  $('ruleForm').reset();
  $('ruleGroup').value = '';
  $('ruleType').value = RULE_TYPES.DOMAIN;
  $('ruleAction').value = RULE_ACTIONS.PROXY;
  $('ruleProxyWrap').classList.remove('hidden');
  $('ruleFormError').classList.add('hidden');
}

function runUrlTester() {
  let raw = $('testerUrlInput').value.trim();
  const out = $('testerResult');
  if (!raw) {
    out.classList.add('hidden');
    return;
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    raw = `https://${raw}`;
  }

  const ev = evaluateUrl(state, raw);
  out.classList.remove('hidden');

  const pill = $('testerRoute');
  if (!ev.manageable) {
    pill.className = 'pill pill-neutral';
    pill.textContent = '无效或不可管理网址';
  } else if (ev.route === 'proxy') {
    pill.className = 'pill pill-proxy';
    pill.textContent = `走代理 · ${ev.proxy?.name || ''}`;
  } else if (ev.route === 'system') {
    pill.className = 'pill pill-warning';
    pill.textContent = '系统代理';
  } else {
    pill.className = 'pill pill-direct';
    pill.textContent = '直接连接';
  }

  if (!state.enabled && ev.manageable) pill.textContent = '开启后 · ' + pill.textContent;
  const detail = $('testerDetail');
  if (!ev.manageable) {
    detail.textContent = '请输入有效的 http/https 网址或域名';
  } else if (ev.reason === 'implicit_bypass') {
    detail.textContent = 'Chrome 内置直连，网站代理规则对此地址无效';
  } else if (ev.reason === 'no_proxy_configured') {
    detail.textContent = '缺少代理节点，请添加节点后重新测试';
  } else if (ev.matchedRule) {
    detail.textContent = `命中规则：${ev.matchedRule.pattern}（${RULE_TYPE_LABELS[ev.matchedRule.type]}）`;
  } else if (ev.matchedBypass) {
    detail.textContent = `命中直连白名单：${ev.matchedBypass}`;
  } else {
    detail.textContent = `未命中特定规则（模式：${MODE_LABELS[state.mode]}）`;
  }

  $('testerPac').textContent = `PAC 返回：${ev.pacReturn}`;
  $('testerMatches').replaceChildren();
  if (ev.manageable) routingRules(state).forEach((rule, index) => {
    if (!matchesRule(rule, ev.url, ev.host)) return;
    const status = ev.matchedRule === rule ? (state.enabled ? '生效' : '开启后生效') : '未采用';
    const action = rule.action === 'proxy' ? '代理' : '直连';
    const match = button(`${index + 1} · ${rule.pattern} · ${action} · ${status}`, () => viewGroup(ALL_GROUPS, rule));
    $('testerMatches').append(match);
  });
}

function renderColorPicker() {
  const container = $('colorPicker');
  container.innerHTML = '';
  for (const hex of PROXY_COLORS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `color-swatch${hex === selectedProxyColor ? ' selected' : ''}`;
    btn.style.background = hex;
    btn.title = hex;
    btn.addEventListener('click', () => {
      selectedProxyColor = hex;
      renderColorPicker();
    });
    container.appendChild(btn);
  }
}

function confirmDeleteProxy(proxy) {
  const impact = deletionImpact(state, proxy.id);
  const alternatives = state.proxies.filter(item => item.id !== proxy.id);
  const requiresReplacement = alternatives.length > 0 && (impact.isDefault || impact.rules.length > 0);
  const dialog = $('deleteProxyDialog');
  const select = $('replacementId');
  select.disabled = !requiresReplacement;
  $('replacementWrap').classList.toggle('hidden', !requiresReplacement);
  select.replaceChildren(new Option('请选择替代节点', ''));
  for (const item of alternatives) select.add(new Option(`${item.name} (${item.host}:${item.port})`, item.id));
  const role = impact.isDefault ? '当前默认节点' : '非默认节点';
  let description = `「${proxy.name}」是${role}，关联 ${impact.rules.length} 条规则。`;
  if (requiresReplacement) description += '删除后相关流量将使用所选节点。';
  if (!alternatives.length) {
    try {
      validateProxyDependencies({ ...state, proxies: [] });
    } catch (error) {
      showToast(description + error.message);
      return;
    }
    if (impact.rules.length) description += '停用的规则将改为跟随默认节点。';
  }
  $('deleteProxyInfo').textContent = description;
  dialog.returnValue = '';
  dialog.onclose = async () => {
    if (dialog.returnValue !== 'delete') return;
    const saved = await persistChange({
      type: 'DELETE_PROXY', id: proxy.id, impact, replacementId: select.value || null,
      replacement: alternatives.find(item => item.id === select.value),
    }, `已删除代理「${proxy.name}」`);
    if (saved && editingProxy?.id === proxy.id) resetProxyForm();
  };
  dialog.showModal();
}

function renderProxiesTab() {
  renderColorPicker();

  const container = $('proxiesList');
  container.innerHTML = '';

  if (state.proxies.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = '尚未配置任何代理节点，请在右侧表单添加。';
    container.appendChild(empty);
  } else {
    for (const proxy of state.proxies) {
      const isDefault = proxy.id === state.activeProxyId;
      const card = document.createElement('div');
      card.className = `proxy-card${isDefault ? ' is-default' : ''}`;

      const top = document.createElement('div');
      top.className = 'proxy-card-top';

      const nameWrap = document.createElement('div');
      nameWrap.className = 'proxy-card-name';
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.style.background = proxy.color || '#2563eb';
      const nameText = document.createElement('span');
      nameText.textContent = proxy.name;
      nameWrap.append(dot, nameText);

      const badges = document.createElement('div');
      badges.style.display = 'flex';
      badges.style.gap = '6px';
      if (isDefault) {
        const defPill = document.createElement('span');
        defPill.className = 'pill pill-proxy';
        defPill.textContent = '当前默认';
        badges.appendChild(defPill);
      }
      if (proxy.username && !proxy.scheme.startsWith('socks')) {
        const authPill = document.createElement('span');
        authPill.className = 'pill pill-neutral';
        authPill.textContent = '需认证';
        badges.appendChild(authPill);
      }

      top.append(nameWrap, badges);

      const endpoint = document.createElement('div');
      endpoint.className = 'proxy-card-endpoint mono';
      endpoint.textContent = `${proxy.scheme.toUpperCase()}://${proxy.host}:${proxy.port}`;

      const actions = document.createElement('div');
      actions.className = 'proxy-card-actions';

      if (!isDefault) {
        const btnDefault = document.createElement('button');
        btnDefault.className = 'btn btn-sm';
        btnDefault.textContent = '设为默认';
        btnDefault.addEventListener('click', () => {
          persistChange({ type: 'SET_ACTIVE_PROXY', id: proxy.id }, `已将「${proxy.name}」设为默认代理`);
        });
        actions.appendChild(btnDefault);
      }

      const btnEdit = document.createElement('button');
      btnEdit.className = 'btn btn-sm';
      btnEdit.textContent = '编辑';
      btnEdit.addEventListener('click', () => startEditProxy(proxy));

      const btnDel = document.createElement('button');
      btnDel.className = 'btn btn-sm btn-danger';
      btnDel.textContent = '删除';
      btnDel.addEventListener('click', () => confirmDeleteProxy(proxy));

      actions.append(btnEdit, btnDel);
      card.append(top, endpoint, actions);
      container.appendChild(card);
    }
  }

  if (!bypassOriginal) $('bypassTextarea').value = state.bypassList.join('\n');
  const unknown = state.bypassList.filter(entry => !parseBypass(entry));
  $('bypassWarning').classList.toggle('hidden', !unknown.length);
  $('bypassWarning').textContent = `以下旧条目已保留，暂未参与匹配，请核对：${unknown.join('、')}`;
}

function renderAuthFields() {
  const socks = $('proxyScheme').value.startsWith('socks');
  $('proxyAuthFields').classList.toggle('hidden', socks);
  $('proxyUsername').disabled = socks;
  $('proxyPassword').disabled = socks;
}

function startEditProxy(proxy) {
  editingProxy = proxy;
  $('proxyFormTitle').textContent = `编辑代理节点 · ${proxy.name}`;
  $('btnSubmitProxy').textContent = '保存修改';
  $('btnCancelEditProxy').classList.remove('hidden');
  $('proxyName').value = proxy.name;
  $('proxyScheme').value = proxy.scheme;
  renderAuthFields();
  $('proxyHost').value = proxy.host;
  $('proxyPort').value = String(proxy.port);
  $('proxyUsername').value = proxy.username || '';
  $('proxyPassword').value = proxy.password || '';
  selectedProxyColor = proxy.color || PROXY_COLORS[0];
  renderColorPicker();
  $('proxyFormError').classList.add('hidden');
}

function resetProxyForm() {
  editingProxy = null;
  $('proxyFormTitle').textContent = '新增代理节点';
  $('btnSubmitProxy').textContent = '保存节点';
  $('btnCancelEditProxy').classList.add('hidden');
  $('proxyForm').reset();
  $('proxyScheme').value = 'http';
  renderAuthFields();
  selectedProxyColor = PROXY_COLORS[state.proxies.length % PROXY_COLORS.length];
  renderColorPicker();
  $('proxyFormError').classList.add('hidden');
}

function renderDiagnosticsTab() {
  const level = proxyControl?.levelOfControl || 'unknown';
  const control = $('diagControlStatus');
  control.textContent = state.enabled ? CONTROL_LABELS[level] || level : 'ProxyPilot 已关闭';
  control.style.color = state.enabled ? (proxyControl?.controlledByOther ? 'var(--danger)' : 'var(--success)') : 'var(--text-muted)';

  const modes = { direct: '直接连接', system: '系统代理', fixed_servers: '固定代理', pac_script: 'PAC 脚本' };
  $('diagEffectiveMode').textContent = proxyControl?.effective
    ? MODE_LABELS[state.mode] : (modes[proxyControl?.value?.mode] || '未知');
  $('diagRuleCount').textContent = String(routingRules(state).filter((r) => r.enabled !== false).length);

  $('pacCodeBlock').textContent = generatePacScript(state);

  const errContainer = $('errorLogList');
  errContainer.innerHTML = '';
  if (!errorLogs.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = '暂无代理错误记录，一切运行正常。';
    errContainer.appendChild(empty);
  } else {
    for (const item of errorLogs) {
      const box = document.createElement('div');
      box.className = 'error-log-item';
      const header = document.createElement('div');
      header.className = 'error-log-header';
      const title = document.createElement('span');
      title.textContent = item.count > 1 ? `${item.error}（${item.count} 次）` : item.error;
      const time = document.createElement('span');
      time.textContent = new Date(item.timestamp).toLocaleString();
      header.append(title, time);

      box.appendChild(header);
      if (item.details) {
        const det = document.createElement('div');
        det.className = 'error-log-details mono';
        det.textContent = item.details;
        box.appendChild(det);
      }
      errContainer.appendChild(box);
    }
  }
}

function renderSettingsTab() {
  $('optAutoReload').checked = Boolean(state.settings?.autoReloadOnToggle);
  $('optAutoReloadBatchProxy').checked = Boolean(state.settings?.autoReloadOnBatchProxy);
  $('optContextMenu').checked = state.settings?.enableContextMenu !== false;
}

function renderAll() {
  if (!state) return;
  renderSidebarAndBanners();
  if (activeTab === 'rules') {
    renderRulesTab();
    if ($('testerUrlInput').value.trim()) runUrlTester();
  }
  if (activeTab === 'proxies') renderProxiesTab();
  if (activeTab === 'diagnostics') renderDiagnosticsTab();
  if (activeTab === 'settings') renderSettingsTab();
  if (activeTab === 'groups') management.renderGroups(state);
  if (activeTab === 'subscriptions') management.renderFeeds(state);
  if (activeTab === 'history') management.renderHistory(operations);
}

async function refreshDiagnostics() {
  const request = ++refreshId;
  const res = await sendBg({ type: 'GET_STATUS', includeHistory: activeTab === 'history' });
  if (request !== refreshId) return;
  if (typeof res.state.enabled !== 'boolean') throw new Error('请在 chrome://extensions/ 重新加载 ProxyPilot');
  if (!state) $('masterSwitch').disabled = false;
  const next = res.state;
  if (!next.groups || !next.subscriptions || !next.pausedGroups) throw new Error('请在 chrome://extensions/ 重新加载 ProxyPilot');
  // Audit results and blockers refer to the rule objects from the last refresh.
  if (state && equalConfig(state.pausedGroups, next.pausedGroups) && equalConfig(state.bypassList, next.bypassList) &&
      equalConfig(state.proxies.map(proxy => proxy.id), next.proxies.map(proxy => proxy.id)) && equalConfig(state.rules, next.rules)) {
    next.rules = state.rules;
  } else {
    audit = auditRules(next);
  }
  state = next;
  operations = res.history || [];
  proxyControl = res.proxyControl;
  errorLogs = res.errors || [];
  renderAll();
}

function previewAudit(items, plan, type) {
  const resolution = $('batchResolution').value || 'skip';
  const preview = changeConfig(state, { type, rules: items, snapshot: plan.snapshot, resolution, deduplicate: true });
  const issues = auditRules(preview);
  const newIssues = new Map([...issues].filter(([rule, issue]) => {
    const original = audit.get(rule);
    return !original || original.kind !== issue.kind || original.blocker?.id !== issue.blocker?.id;
  }));
  const details = [...newIssues].slice(0, 3).map(([rule, issue]) => `${rule.pattern}（${issue.reason}）`);
  $('batchAudit').textContent = newIssues.size ? `预计新增或改变 ${newIssues.size} 个体检问题 · ${details.join('、')}` : '';
  return issues;
}

function planJsonImport() {
  const nodes = new Map(state.proxies.map(proxy => [proxy.id, proxy.name]));
  let missing = 0;
  const source = $('sourceGroup').value;
  const group = $('batchGroup').value;
  const items = jsonRules.filter(rule => source === ALL_GROUPS || (rule.group || '') === source).map(item => {
    const rule = group === ALL_GROUPS ? item : { ...item, group };
    if (!rule.proxyId || nodes.has(rule.proxyId)) return rule;
    missing++;
    return { ...rule, proxyId: null };
  });
  const plan = planImport(state.rules, items);
  if (JSON.stringify(batchPlan?.snapshot) !== JSON.stringify(plan.snapshot)) $('batchResolution').value = '';
  const issues = previewAudit(items, plan, 'IMPORT_JSON_RULES');
  const statuses = new Map(plan.insert.map(rule => [rule, '新增']));
  for (const { rule } of plan.conflicts) statuses.set(rule, '冲突');
  const preview = $('jsonRulePreview');
  preview.value = items.map(rule => {
    const status = statuses.get(rule) ?? '重复';
    const route = rule.action === RULE_ACTIONS.DIRECT ? '直连' : `代理 · ${nodes.get(rule.proxyId) ?? '默认节点'}`;
    const note = rule.note ? ` · ${rule.note}` : '';
    const issue = issues.get(rule);
    const target = rule.group ? ` · ${rule.group}` : '';
    const warning = issue ? ` · 注意：${issue.reason}` : '';
    return `${status}  ${rule.enabled ? '' : '[停用] '}${rule.pattern}  ${RULE_TYPE_LABELS[rule.type]} · ${route}${target}${note}${warning}`;
  }).join('\n');
  preview.setSelectionRange(0, 0);
  preview.scrollTop = 0;
  $('jsonImportNotice').textContent = missing ? `${missing} 条规则指定的节点在本地不存在，将跟随默认代理。` : '';
  return { ...plan, items };
}

function updateBatchPreview() {
  if (jsonRules) {
    batchPlan = planJsonImport();
  } else {
    const items = parseBatchLines($('batchTextarea').value, $('batchAction').value, $('batchProxyId').value || null)
      .map(item => ({ ...item, group: $('batchGroup').value }));
    const plan = planImport(state.rules, items);
    if (JSON.stringify(batchPlan?.snapshot) !== JSON.stringify(plan.snapshot)) $('batchResolution').value = '';
    batchPlan = { ...plan, items };
    previewAudit(items, plan, 'ADD_RULES');
  }
  const { items, conflicts, insert, duplicates, actionConflicts, proxyConflicts } = batchPlan;
  $('batchConflictWrap').classList.toggle('hidden', !conflicts.length);
  const repeated = items.length - insert.length - conflicts.length - duplicates;
  const fileHint = jsonRules && repeated ? `文件内有 ${repeated} 条同目标规则，仅取首条。` : '';
  $('batchPreviewInfo').textContent = items.length
    ? `新增 ${insert.length} 条，重复 ${duplicates} 条，动作或启用状态冲突 ${actionConflicts} 条，节点冲突 ${proxyConflicts} 条。${fileHint}`
    : '等待输入规则…';
}

// Navigation
$('navList').addEventListener('click', (e) => {
  const btn = e.target.closest('.nav-item');
  if (btn) switchTab(btn.dataset.tab);
});

window.addEventListener('hashchange', () => {
  switchTab(location.hash.replace(/^#/, ''));
});

$('masterSwitch').addEventListener('change', async event => {
  const toggle = event.target;
  toggle.disabled = true;
  try {
    await persistChange({ type: 'SET_ENABLED', enabled: toggle.checked });
  } finally {
    toggle.checked = state.enabled;
    toggle.disabled = false;
  }
});

$('sidebarModeSelect').addEventListener('change', () => {
  persistChange(
    { type: 'SET_MODE', mode: $('sidebarModeSelect').value },
    state.enabled ? `已切换至${MODE_LABELS[$('sidebarModeSelect').value]}` : '工作模式已保存，开启后生效'
  );
});

// Default policy
$('defaultPolicyGroup').addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-btn');
  if (!btn || btn.dataset.action === state.autoDefaultAction) return;
  persistChange(
    { type: 'SET_DEFAULT_ACTION', action: btn.dataset.action },
    btn.dataset.action === RULE_ACTIONS.PROXY ? '已设为默认走代理' : '已设为默认直连'
  );
});

// Rule form
$('ruleAction').addEventListener('change', () => {
  $('ruleProxyWrap').classList.toggle('hidden', $('ruleAction').value === RULE_ACTIONS.DIRECT);
});

$('btnCancelEditRule').addEventListener('click', resetRuleForm);

$('ruleForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const type = $('ruleType').value;
  const pattern = normalizePattern($('rulePattern').value, type);
  const action = $('ruleAction').value;
  const proxyId = action === RULE_ACTIONS.PROXY ? ($('ruleProxyId').value || null) : null;
  const note = $('ruleNote').value.trim();

  const candidate = { pattern, type, action, proxyId, note, group: $('ruleGroup').value };
  const check = validateRule(candidate);
  if (!check.valid) {
    $('ruleFormError').textContent = check.error;
    $('ruleFormError').classList.remove('hidden');
    return;
  }

  const change = editingRule
    ? editChange('EDIT_RULE', editingRule, candidate)
    : { type: 'ADD_RULES', rules: [{ id: generateId('rule'), ...candidate, enabled: true, createdAt: Date.now() }] };
  if (await persistChange(change, editingRule ? '规则已更新' : '已添加新规则')) resetRuleForm();
});

function showPage(index) {
  pageIndex = index;
  renderRulesTab();
}
$('ruleSearchInput').addEventListener('input', () => showPage(0));
$('ruleFilterAction').addEventListener('change', () => showPage(0));
$('ruleFilterGroup').addEventListener('change', () => showPage(0));
$('auditFilter').addEventListener('change', () => showPage(0));
$('showIgnored').addEventListener('click', () => {
  ignored.clear();
  showPage(0);
});
$('selectRules').addEventListener('change', () => {
  selected.clear();
  if ($('selectRules').checked) for (const rule of filteredRules) selected.add(rule.id);
  renderRulesTab();
});
const selection = () => filteredRules.filter(rule => selected.has(rule.id));
$('assignGroup').addEventListener('click', () => bulk(selection(), { group: $('bulkGroup').value }));
$('enableSelected').addEventListener('click', () => bulk(selection(), { enabled: true }));
$('disableSelected').addEventListener('click', () => bulk(selection(), { enabled: false }));
$('prevPage').addEventListener('click', () => showPage(pageIndex - 1));
$('nextPage').addEventListener('click', () => showPage(pageIndex + 1));

$('btnClearAllRules').addEventListener('click', async () => {
  if (state.rules.length === 0) return;
  if (!confirm(`确定要清空全部 ${state.rules.length} 条分流规则吗？`)) return;
  resetRuleForm();
  await persistChange({ type: 'CLEAR_RULES' }, '已清空全部分流规则');
});

// Tester
$('btnRunTester').addEventListener('click', runUrlTester);
$('testerUrlInput').addEventListener('input', runUrlTester);

// Batch modal
function openBatchModal(rules = null, filename = '') {
  jsonRules = rules;
  const isJson = Boolean(rules);
  $('batchTitle').textContent = isJson ? '导入 JSON 分流规则' : '批量导入分流规则';
  $('jsonFileName').textContent = filename;
  const sourceNames = [...new Set((rules || []).map(rule => rule.group).filter(Boolean))];
  $('sourceGroupLabel').classList.toggle('hidden', !sourceNames.length);
  groupOptions($('sourceGroup'), sourceNames, new Option('全部分组', ALL_GROUPS));
  $('sourceGroup').value = ALL_GROUPS;
  groupOptions($('batchGroup'), state.groups, isJson ? new Option('保留文件分组', ALL_GROUPS) : null);
  $('batchGroup').value = isJson ? ALL_GROUPS : '';
  $('jsonImportFields').classList.toggle('hidden', !isJson);
  for (const id of ['batchInstructions', 'batchDefaults', 'batchTextarea']) {
    $(id).classList.toggle('hidden', isJson);
  }
  populateProxyDropdowns();
  $('batchResolution').value = '';
  $('batchResolution').querySelector('[value="replace"]').textContent = isJson
    ? '按文件更新动作、节点和启用状态，保留原备注和位置'
    : '覆盖并启用冲突规则，保留备注';
  $('batchModal').classList.remove('hidden');
  updateBatchPreview();
  $(isJson ? 'jsonRulePreview' : 'batchTextarea').focus();
}

$('btnOpenBatchModal').addEventListener('click', () => openBatchModal());
$('btnImportRules').addEventListener('click', () => {
  $('rulesFileInput').value = '';
  $('rulesFileInput').click();
});
$('rulesFileInput').addEventListener('change', async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const rules = parseRuleImport(data, state.groups);
    if (event.target.files[0] === file && $('batchModal').classList.contains('hidden')) {
      openBatchModal(rules, file.name);
    }
  } catch (error) {
    showToast(error instanceof SyntaxError ? '导入失败：JSON 格式错误' : `导入失败：${error.message}`);
  }
});

function closeBatchModal() {
  if ($('btnConfirmBatch').disabled) return;
  $('batchModal').classList.add('hidden');
  jsonRules = null;
  batchPlan = null;
  $('jsonRulePreview').value = '';
}

$('btnCloseBatchModal').addEventListener('click', closeBatchModal);
$('btnCancelBatch').addEventListener('click', closeBatchModal);
$('batchModal').addEventListener('click', (e) => {
  if (e.target === $('batchModal')) closeBatchModal();
});
$('batchAction').addEventListener('change', () => {
  $('batchProxyWrap').classList.toggle('hidden', $('batchAction').value === RULE_ACTIONS.DIRECT);
  updateBatchPreview();
});
$('batchTextarea').addEventListener('input', updateBatchPreview);
$('batchProxyId').addEventListener('change', updateBatchPreview);
$('sourceGroup').addEventListener('change', updateBatchPreview);
$('batchGroup').addEventListener('change', updateBatchPreview);
$('batchResolution').addEventListener('change', updateBatchPreview);

$('btnConfirmBatch').addEventListener('click', async () => {
  const { items, conflicts, snapshot, insert } = batchPlan;
  if (!items.length) {
    showToast('未识别到有效规则');
    return;
  }

  const resolution = $('batchResolution').value;
  if (conflicts.length && !resolution) {
    showToast('请选择覆盖或跳过冲突规则');
    return;
  }
  if (!insert.length && (!conflicts.length || resolution === 'skip')) {
    closeBatchModal();
    showToast('已跳过重复或冲突的规则，没有新增规则');
    return;
  }
  const rules = items.map(item => ({ id: generateId('rule'), ...item, createdAt: Date.now() }));
  $('btnConfirmBatch').disabled = true;
  // A cached older worker would prepend ADD_RULES and override existing exceptions.
  const command = jsonRules ? { type: 'IMPORT_JSON_RULES' } : { type: 'ADD_RULES', deduplicate: true };
  const result = await persistChange({ ...command, rules, resolution, snapshot });
  $('btnConfirmBatch').disabled = false;
  if (!result) return;
  if (!jsonRules) $('batchTextarea').value = '';
  closeBatchModal();
  if (!result.historyFull) showToast(`新增 ${result.added} 条，${resolution === 'replace' ? '覆盖' : '跳过冲突'} ${conflicts.length} 条`);
});

// Proxy form
$('btnCancelEditProxy').addEventListener('click', resetProxyForm);
$('proxyScheme').addEventListener('change', renderAuthFields);

$('proxyForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const candidate = {
    name: $('proxyName').value.trim(),
    scheme: $('proxyScheme').value,
    host: $('proxyHost').value.trim(),
    port: Number($('proxyPort').value),
    username: $('proxyUsername').disabled ? '' : $('proxyUsername').value.trim(),
    password: $('proxyPassword').disabled ? '' : $('proxyPassword').value,
    color: selectedProxyColor,
  };

  const check = validateProxy(candidate);
  if (!check.valid) {
    $('proxyFormError').textContent = check.error;
    $('proxyFormError').classList.remove('hidden');
    return;
  }

  const change = editingProxy
    ? editChange('EDIT_PROXY', editingProxy, candidate)
    : { type: 'ADD_PROXY', proxy: { id: generateId('proxy'), ...candidate } };
  if (await persistChange(change, editingProxy ? '代理节点已更新' : '已新增代理节点')) resetProxyForm();
});

// Bypass list
$('bypassTextarea').addEventListener('input', () => {
  bypassOriginal ??= state.bypassList;
});

$('btnSaveBypass').addEventListener('click', async () => {
  const entries = $('bypassTextarea')
    .value.split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  await persistChange({
    type: 'SET_BYPASS', entries: [...new Set(entries)], original: bypassOriginal || state.bypassList,
  }, '直连白名单已保存');
});

$('btnResetBypass').addEventListener('click', async () => {
  await persistChange({ type: 'SET_BYPASS', entries: DEFAULT_BYPASS_LIST, original: state.bypassList }, '已恢复默认直连白名单');
});

// Diagnostics
$('btnRefreshDiagnostics').addEventListener('click', async () => {
  await refreshDiagnostics();
  showToast('诊断状态已刷新');
});

$('btnCopyPac').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('pacCodeBlock').textContent);
    showToast('已复制 PAC 脚本到剪贴板');
  } catch {
    showToast('复制失败，请手动选中复制');
  }
});

$('btnClearErrors').addEventListener('click', async () => {
  await sendBg({ type: 'CLEAR_ERRORS' });
  errorLogs = [];
  renderAll();
  showToast('已清空错误日志');
});

// Settings & backup
$('optAutoReload').addEventListener('change', () => {
  persistChange({
    type: 'SET_PREFERENCES',
    settings: { autoReloadOnToggle: $('optAutoReload').checked },
  }, '偏好设置已保存');
});

$('optAutoReloadBatchProxy').addEventListener('change', () => {
  persistChange({
    type: 'SET_PREFERENCES',
    settings: { autoReloadOnBatchProxy: $('optAutoReloadBatchProxy').checked },
  }, '偏好设置已保存');
});

$('optContextMenu').addEventListener('change', () => {
  persistChange({
    type: 'SET_PREFERENCES',
    settings: { enableContextMenu: $('optContextMenu').checked },
  }, '右键菜单设置已更新');
});

$('btnExportConfig').addEventListener('click', () => {
  const { enabled, ...config } = state;
  const blob = new Blob([JSON.stringify(config, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const dateStr = new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = `proxypilot-config-${dateStr}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast('配置文件已导出');
});

$('btnImportConfig').addEventListener('click', () => {
  $('importFileInput').value = '';
  $('importFileInput').click();
});

$('importFileInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    const normalized = parseConfig(parsed);
    if (!confirm(`确定要导入此配置吗？含 ${normalized.proxies.length} 个代理节点、${normalized.rules.length} 条规则与 ${normalized.subscriptions.length} 个订阅，将覆盖当前设置。`)) {
      return;
    }
    await persistChange({ type: 'SAVE_STATE', state: normalized }, '配置导入成功');
  } catch (err) {
    showToast(`导入失败：${err.message}`);
  }
});

$('btnResetAll').addEventListener('click', async () => {
  if (!confirm('确定要恢复为初始默认设置吗？所有自定义规则和代理节点都将被清除。')) return;
  await persistChange({ type: 'SAVE_STATE', reset: true, state: createDefaultState() }, '已恢复初始默认设置');
});

const manifest = chrome.runtime.getManifest();
$('sidebarVersion').textContent = `v${manifest.version}`;
$('sidebarVersion').title = `Manifest V${manifest.manifest_version}`;

// Initialize
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes[STORAGE_KEY] || changes[HISTORY_KEY]) && !pendingChanges) {
    refreshDiagnostics().catch(err => showToast(err.message));
  }
});

chrome.proxy.settings.onChange.addListener(() => {
  if (!pendingChanges) refreshDiagnostics().catch(err => showToast(err.message));
});

refreshDiagnostics()
  .then(() => {
    const initialTab = location.hash.replace(/^#/, '');
    if (initialTab) switchTab(initialTab);
  })
  .catch((err) => {
    showToast(`加载失败：${err.message}`);
  });
