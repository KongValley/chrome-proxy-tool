import {
  DEFAULT_BYPASS_LIST,
  MODES,
  PROXY_COLORS,
  RULE_ACTIONS,
  RULE_TYPES,
  createDefaultState,
  generateId,
  normalizeState,
} from '../core/defaults.js';
import {
  normalizePattern,
  parseBatchLines,
  validateProxy,
  validateRule,
} from '../core/domain.js';
import { evaluateUrl } from '../core/matcher.js';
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
let editingRuleId = null;
let editingProxyId = null;
let selectedProxyColor = PROXY_COLORS[0];
let toastTimer = null;

const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

async function sendBg(payload) {
  const res = await chrome.runtime.sendMessage(payload);
  if (!res?.ok) throw new Error(res?.error || '请求失败');
  return res;
}

async function persistState(nextState, toastMsg = '') {
  const res = await sendBg({ type: 'SAVE_STATE', state: nextState });
  state = res.state;
  proxyControl = res.proxyControl;
  renderAll();
  if (toastMsg) showToast(toastMsg);
}

function switchTab(tabName) {
  const valid = ['rules', 'proxies', 'diagnostics', 'settings'];
  const target = valid.includes(tabName) ? tabName : 'rules';
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === target);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${target}`);
  });
  if (location.hash !== `#${target}`) {
    history.replaceState(null, '', `#${target}`);
  }
  if (target === 'diagnostics') {
    refreshDiagnostics();
  }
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
    if (prevVal && [...select.options].some((o) => o.value === prevVal)) {
      select.value = prevVal;
    }
  }
}

function renderSidebarAndBanners() {
  $('sidebarModeSelect').value = state.mode;
  $('navRuleCount').textContent = String(state.rules.length);
  $('navProxyCount').textContent = String(state.proxies.length);

  const errBadge = $('navErrorCount');
  errBadge.textContent = String(errorLogs.length);
  errBadge.classList.toggle('hidden', errorLogs.length === 0);

  const conflict = Boolean(proxyControl?.controlledByOther);
  $('globalConflictAlert').classList.toggle('hidden', !conflict);
  if (conflict) {
    $('conflictLevelText').textContent = proxyControl.levelOfControl || 'unknown';
  }
}

function renderRulesTab() {
  // Default policy buttons
  $('defaultPolicyGroup').querySelectorAll('.seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.action === state.autoDefaultAction);
  });

  populateProxyDropdowns();
  $('ruleProxyWrap').classList.toggle('hidden', $('ruleAction').value === RULE_ACTIONS.DIRECT);

  const search = $('ruleSearchInput').value.trim().toLowerCase();
  const filterAction = $('ruleFilterAction').value;

  const container = $('rulesList');
  container.innerHTML = '';

  const filtered = state.rules
    .map((rule, index) => ({ rule, index }))
    .filter(({ rule }) => {
      if (filterAction !== 'all' && rule.action !== filterAction) return false;
      if (search) {
        const hay = `${rule.pattern} ${rule.note || ''}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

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

  for (const { rule, index } of filtered) {
    const row = document.createElement('div');
    row.className = `rule-row${rule.enabled === false ? ' disabled' : ''}`;

    // Toggle switch
    const switchLabel = document.createElement('label');
    switchLabel.className = 'switch';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = rule.enabled !== false;
    cb.addEventListener('change', () => {
      const nextRules = state.rules.map((r) =>
        r.id === rule.id ? { ...r, enabled: cb.checked } : r
      );
      persistState({ ...state, rules: nextRules });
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
    main.appendChild(topLine);

    if (rule.note) {
      const noteEl = document.createElement('div');
      noteEl.className = 'rule-note';
      noteEl.textContent = rule.note;
      main.appendChild(noteEl);
    }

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
    btnUp.textContent = '↑';
    btnUp.disabled = index === 0;
    btnUp.addEventListener('click', () => moveRule(index, index - 1));

    const btnDown = document.createElement('button');
    btnDown.className = 'icon-btn';
    btnDown.title = '下移优先级';
    btnDown.textContent = '↓';
    btnDown.disabled = index === state.rules.length - 1;
    btnDown.addEventListener('click', () => moveRule(index, index + 1));

    const btnEdit = document.createElement('button');
    btnEdit.className = 'btn btn-ghost btn-sm';
    btnEdit.textContent = '编辑';
    btnEdit.addEventListener('click', () => startEditRule(rule));

    const btnDel = document.createElement('button');
    btnDel.className = 'btn btn-ghost btn-sm';
    btnDel.style.color = 'var(--danger)';
    btnDel.textContent = '删除';
    btnDel.addEventListener('click', () => {
      if (editingRuleId === rule.id) resetRuleForm();
      const nextRules = state.rules.filter((r) => r.id !== rule.id);
      persistState({ ...state, rules: nextRules }, '已删除规则');
    });

    actions.append(btnUp, btnDown, btnEdit, btnDel);
    row.append(switchLabel, main, pill, actions);
    container.appendChild(row);
  }
}

function moveRule(fromIdx, toIdx) {
  if (toIdx < 0 || toIdx >= state.rules.length) return;
  const nextRules = [...state.rules];
  const [item] = nextRules.splice(fromIdx, 1);
  nextRules.splice(toIdx, 0, item);
  persistState({ ...state, rules: nextRules });
}

function startEditRule(rule) {
  editingRuleId = rule.id;
  $('ruleFormTitle').textContent = '编辑规则';
  $('btnSubmitRule').textContent = '保存修改';
  $('btnCancelEditRule').classList.remove('hidden');
  $('rulePattern').value = rule.pattern;
  $('ruleType').value = rule.type;
  $('ruleAction').value = rule.action;
  $('ruleProxyId').value = rule.proxyId || '';
  $('ruleNote').value = rule.note || '';
  $('ruleProxyWrap').classList.toggle('hidden', rule.action === RULE_ACTIONS.DIRECT);
  $('ruleFormError').classList.add('hidden');
  $('rulePattern').focus();
}

function resetRuleForm() {
  editingRuleId = null;
  $('ruleFormTitle').textContent = '添加新规则';
  $('btnSubmitRule').textContent = '添加规则';
  $('btnCancelEditRule').classList.add('hidden');
  $('ruleForm').reset();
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
  out.innerHTML = '';

  const left = document.createElement('div');
  const pill = document.createElement('span');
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

  const detail = document.createElement('span');
  detail.style.marginLeft = '10px';
  detail.style.fontSize = '12px';
  detail.style.color = 'var(--text-secondary)';
  if (!ev.manageable) {
    detail.textContent = '请输入有效的 http/https 网址或域名';
  } else if (ev.matchedRule) {
    detail.textContent = `命中规则：${ev.matchedRule.pattern} (${RULE_TYPE_LABELS[ev.matchedRule.type]})`;
  } else if (ev.matchedBypass) {
    detail.textContent = `命中直连白名单：${ev.matchedBypass}`;
  } else {
    detail.textContent = `未命中特定规则（模式：${MODE_LABELS[state.mode]}）`;
  }

  left.append(pill, detail);

  const right = document.createElement('span');
  right.className = 'mono';
  right.style.fontSize = '11px';
  right.style.color = 'var(--text-muted)';
  right.textContent = `PAC 返回: ${ev.pacReturn}`;

  out.append(left, right);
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
      if (proxy.username) {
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
          persistState({ ...state, activeProxyId: proxy.id }, `已将「${proxy.name}」设为默认代理`);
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
      btnDel.addEventListener('click', () => {
        if (editingProxyId === proxy.id) resetProxyForm();
        const nextProxies = state.proxies.filter((p) => p.id !== proxy.id);
        const nextActive = state.activeProxyId === proxy.id
          ? (nextProxies[0]?.id ?? null)
          : state.activeProxyId;
        persistState({ ...state, proxies: nextProxies, activeProxyId: nextActive }, `已删除代理「${proxy.name}」`);
      });

      actions.append(btnEdit, btnDel);
      card.append(top, endpoint, actions);
      container.appendChild(card);
    }
  }

  $('bypassTextarea').value = (state.bypassList || []).join('\n');
}

function startEditProxy(proxy) {
  editingProxyId = proxy.id;
  $('proxyFormTitle').textContent = `编辑代理节点 · ${proxy.name}`;
  $('btnSubmitProxy').textContent = '保存修改';
  $('btnCancelEditProxy').classList.remove('hidden');
  $('proxyName').value = proxy.name;
  $('proxyScheme').value = proxy.scheme;
  $('proxyHost').value = proxy.host;
  $('proxyPort').value = String(proxy.port);
  $('proxyUsername').value = proxy.username || '';
  $('proxyPassword').value = proxy.password || '';
  selectedProxyColor = proxy.color || PROXY_COLORS[0];
  renderColorPicker();
  $('proxyFormError').classList.add('hidden');
}

function resetProxyForm() {
  editingProxyId = null;
  $('proxyFormTitle').textContent = '新增代理节点';
  $('btnSubmitProxy').textContent = '保存节点';
  $('btnCancelEditProxy').classList.add('hidden');
  $('proxyForm').reset();
  $('proxyScheme').value = 'http';
  selectedProxyColor = PROXY_COLORS[state.proxies.length % PROXY_COLORS.length];
  renderColorPicker();
  $('proxyFormError').classList.add('hidden');
}

function renderDiagnosticsTab() {
  const level = proxyControl?.levelOfControl || 'unknown';
  $('diagControlStatus').textContent = CONTROL_LABELS[level] || level;
  $('diagControlStatus').style.color = proxyControl?.controlledByOther ? 'var(--danger)' : 'var(--success)';

  $('diagEffectiveMode').textContent = MODE_LABELS[state.mode] || state.mode;
  $('diagRuleCount').textContent = String(state.rules.filter((r) => r.enabled !== false).length);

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
      title.textContent = item.error;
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
  $('optContextMenu').checked = state.settings?.enableContextMenu !== false;
}

function renderAll() {
  if (!state) return;
  renderSidebarAndBanners();
  renderRulesTab();
  renderProxiesTab();
  renderDiagnosticsTab();
  renderSettingsTab();
  if ($('testerUrlInput').value.trim()) {
    runUrlTester();
  }
}

async function refreshDiagnostics() {
  const res = await sendBg({ type: 'GET_STATUS' });
  state = res.state;
  proxyControl = res.proxyControl;
  errorLogs = res.errors || [];
  renderAll();
}

function updateBatchPreview() {
  const text = $('batchTextarea').value;
  const action = $('batchAction').value;
  const proxyId = $('batchProxyId').value || null;
  const items = parseBatchLines(text, action, proxyId);
  $('batchPreviewInfo').textContent = text.trim()
    ? `识别到 ${items.length} 条有效规则，可点击确认导入。`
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

$('sidebarModeSelect').addEventListener('change', () => {
  persistState(
    { ...state, mode: $('sidebarModeSelect').value },
    `已切换至${MODE_LABELS[$('sidebarModeSelect').value]}`
  );
});

// Default policy
$('defaultPolicyGroup').addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-btn');
  if (!btn || btn.dataset.action === state.autoDefaultAction) return;
  persistState(
    { ...state, autoDefaultAction: btn.dataset.action },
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

  const candidate = { pattern, type, action, proxyId, note, enabled: true };
  const check = validateRule(candidate);
  if (!check.valid) {
    $('ruleFormError').textContent = check.error;
    $('ruleFormError').classList.remove('hidden');
    return;
  }

  let nextRules;
  if (editingRuleId) {
    nextRules = state.rules.map((r) =>
      r.id === editingRuleId ? { ...r, ...candidate } : r
    );
  } else {
    nextRules = [
      { id: generateId('rule'), ...candidate, createdAt: Date.now() },
      ...state.rules,
    ];
  }

  const wasEdit = Boolean(editingRuleId);
  resetRuleForm();
  await persistState({ ...state, rules: nextRules }, wasEdit ? '规则已更新' : '已添加新规则');
});

$('ruleSearchInput').addEventListener('input', renderRulesTab);
$('ruleFilterAction').addEventListener('change', renderRulesTab);

$('btnClearAllRules').addEventListener('click', async () => {
  if (state.rules.length === 0) return;
  if (!confirm(`确定要清空全部 ${state.rules.length} 条分流规则吗？此操作不可撤销。`)) return;
  resetRuleForm();
  await persistState({ ...state, rules: [] }, '已清空全部分流规则');
});

// Tester
$('btnRunTester').addEventListener('click', runUrlTester);
$('testerUrlInput').addEventListener('input', runUrlTester);

// Batch modal
$('btnOpenBatchModal').addEventListener('click', () => {
  populateProxyDropdowns();
  $('batchModal').classList.remove('hidden');
  $('batchTextarea').focus();
  updateBatchPreview();
});

function closeBatchModal() {
  $('batchModal').classList.add('hidden');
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

$('btnConfirmBatch').addEventListener('click', async () => {
  const action = $('batchAction').value;
  const proxyId = action === RULE_ACTIONS.PROXY ? ($('batchProxyId').value || null) : null;
  const parsed = parseBatchLines($('batchTextarea').value, action, proxyId);
  if (parsed.length === 0) {
    showToast('未识别到有效规则');
    return;
  }

  const existingKeys = new Set(
    state.rules.map((r) => `${r.type}|${normalizePattern(r.pattern, r.type)}`)
  );
  const toInsert = [];
  for (const item of parsed) {
    const key = `${item.type}|${item.pattern}`;
    if (existingKeys.has(key)) continue;
    existingKeys.add(key);
    toInsert.push({
      id: generateId('rule'),
      ...item,
      createdAt: Date.now(),
    });
  }

  if (toInsert.length === 0) {
    showToast('所选规则均已存在，无需重复导入');
    closeBatchModal();
    return;
  }

  $('batchTextarea').value = '';
  closeBatchModal();
  await persistState(
    { ...state, rules: [...toInsert, ...state.rules] },
    `成功导入 ${toInsert.length} 条新规则`
  );
});

// Proxy form
$('btnCancelEditProxy').addEventListener('click', resetProxyForm);

$('proxyForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const candidate = {
    name: $('proxyName').value.trim(),
    scheme: $('proxyScheme').value,
    host: $('proxyHost').value.trim(),
    port: Number($('proxyPort').value),
    username: $('proxyUsername').value.trim(),
    password: $('proxyPassword').value,
    color: selectedProxyColor,
  };

  const check = validateProxy(candidate);
  if (!check.valid) {
    $('proxyFormError').textContent = check.error;
    $('proxyFormError').classList.remove('hidden');
    return;
  }

  let nextProxies;
  let nextActiveId = state.activeProxyId;
  const wasEdit = Boolean(editingProxyId);

  if (editingProxyId) {
    nextProxies = state.proxies.map((p) =>
      p.id === editingProxyId ? { ...p, ...candidate } : p
    );
  } else {
    const created = { id: generateId('proxy'), ...candidate };
    nextProxies = [...state.proxies, created];
    if (!nextActiveId) nextActiveId = created.id;
  }

  resetProxyForm();
  await persistState(
    { ...state, proxies: nextProxies, activeProxyId: nextActiveId },
    wasEdit ? '代理节点已更新' : '已新增代理节点'
  );
});

// Bypass list
$('btnSaveBypass').addEventListener('click', async () => {
  const entries = $('bypassTextarea')
    .value.split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  await persistState({ ...state, bypassList: [...new Set(entries)] }, '直连白名单已保存');
});

$('btnResetBypass').addEventListener('click', async () => {
  await persistState({ ...state, bypassList: [...DEFAULT_BYPASS_LIST] }, '已恢复默认直连白名单');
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
  persistState({
    ...state,
    settings: { ...state.settings, autoReloadOnToggle: $('optAutoReload').checked },
  }, '偏好设置已保存');
});

$('optContextMenu').addEventListener('change', () => {
  persistState({
    ...state,
    settings: { ...state.settings, enableContextMenu: $('optContextMenu').checked },
  }, '右键菜单设置已更新');
});

$('btnExportConfig').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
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
    const normalized = normalizeState(parsed);
    if (!confirm(`确定要导入此配置吗？包含 ${normalized.proxies.length} 个代理节点与 ${normalized.rules.length} 条规则，将覆盖当前设置。`)) {
      return;
    }
    await persistState(normalized, '配置导入成功');
  } catch (err) {
    showToast(`导入失败：${err.message}`);
  }
});

$('btnResetAll').addEventListener('click', async () => {
  if (!confirm('确定要恢复为初始默认设置吗？所有自定义规则和代理节点都将被清除。')) return;
  resetRuleForm();
  resetProxyForm();
  await persistState(createDefaultState(), '已恢复初始默认设置');
});

// Initialize
refreshDiagnostics()
  .then(() => {
    const initialTab = location.hash.replace(/^#/, '');
    if (initialTab) switchTab(initialTab);
  })
  .catch((err) => {
    showToast(`加载失败：${err.message}`);
  });
