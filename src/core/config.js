import {
  MODES, RULE_ACTIONS, RULE_TYPES, SCHEMA_VERSION, UNGROUPED_LABEL,
  isGroupName, legacyGroupName, normalizeState, routingRules, validFeedUrl,
} from './defaults.js';
import { normalizePattern, validateProxy, validateRule } from './domain.js';
import { normalizeBypass } from './hosts.js';

function requireValid(condition, message) {
  if (!condition) throw new Error(message);
}

function validateNewGroupName(groups, name) {
  requireValid(isGroupName(name), '请输入 1 至 64 字的分组名');
  requireValid(name !== UNGROUPED_LABEL && !groups.includes(name), '分组名已存在');
}

export function groupMembers(state, group) {
  // Reordering a rule or changing its routing does not change membership.
  const ids = items => items.filter(item => (item.group ?? '') === group).map(item => item.id).sort();
  return { rules: ids(state.rules), subscriptions: ids(state.subscriptions) };
}

// Chrome storage may deserialize object keys in a different order.
export function equalConfig(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && equalConfig(a[key], b[key]));
}

function sameSubscription(current, original) {
  if (!current || !original) return current === original;
  // A background check can refresh the status while the edit form is open.
  return equalConfig({ ...current, check: null }, { ...original, check: null });
}

function validateBypass(entries, existing) {
  requireValid(Array.isArray(entries), '直连白名单格式错误');
  const retained = new Set(existing);
  for (const entry of entries) {
    requireValid(typeof entry === 'string' && (retained.has(entry) || normalizeBypass(entry)),
      `无效的白名单条目 ${entry}`);
  }
}

function validateIds(items, label) {
  const ids = new Set();
  for (const item of items) {
    const id = item?.id;
    requireValid(typeof id === 'string' && id.trim() && id === id.trim() && !ids.has(id),
      `${label} ID 为空或重复`);
    ids.add(id);
  }
  return ids;
}

export function parseConfig(raw, existingBypass = []) {
  requireValid(raw?.version === SCHEMA_VERSION, '配置文件版本缺失或不受支持');
  requireValid(Object.values(MODES).includes(raw.mode), '无效的工作模式');
  requireValid(Object.values(RULE_ACTIONS).includes(raw.autoDefaultAction), '无效的默认策略');
  requireValid(Array.isArray(raw.proxies) && Array.isArray(raw.rules), '配置缺少代理节点或规则列表');
  requireValid(typeof raw.settings?.enableContextMenu === 'boolean' &&
    typeof raw.settings?.autoReloadOnToggle === 'boolean' &&
    (raw.settings?.autoReloadOnBatchProxy === undefined ||
      typeof raw.settings?.autoReloadOnBatchProxy === 'boolean'), '偏好设置格式错误');
  validateBypass(raw.bypassList, existingBypass);
  const ids = validateIds(raw.proxies, '代理节点');
  validateIds(raw.rules, '规则');
  const groups = raw.groups ?? [];
  requireValid(Array.isArray(groups) && groups.every(isGroupName) && new Set(groups).size === groups.length,
    '分组名重复或格式错误');
  const groupNames = new Set(groups);
  requireValid(raw.pausedGroups == null || (Array.isArray(raw.pausedGroups) &&
    raw.pausedGroups.every(name => groupNames.has(name))), '已暂停的规则分组不存在');
  const feeds = raw.subscriptions ?? [];
  requireValid(Array.isArray(feeds), '订阅列表格式错误');
  const subscriptionIds = validateIds(feeds, '订阅');
  for (const feed of feeds) {
    requireValid(isGroupName(feed.name) && validFeedUrl(feed.url), '请填写订阅名称和有效的 HTTP 或 HTTPS 地址');
    requireValid(!feed.group || groupNames.has(feed.group), '订阅分组已删除，请重新选择');
    requireValid([0, 1, 24, 168].includes(feed.interval) && typeof feed.enabled === 'boolean' &&
      typeof feed.autoApply === 'boolean' && Array.isArray(feed.excluded) && feed.excluded.every(key => typeof key === 'string'),
      '订阅设置格式错误');
  }
  requireValid(new Set(feeds.map(feed => new URL(feed.url).href)).size === feeds.length, '此订阅地址已存在');
  requireValid(ids.size ? ids.has(raw.activeProxyId) : raw.activeProxyId === null, '默认代理节点无效');
  for (const proxy of raw.proxies) {
    const check = validateProxy(proxy);
    requireValid(check.valid, check.error);
    requireValid(typeof proxy.name === 'string' && typeof proxy.host === 'string' &&
      Number.isInteger(proxy.port) && typeof (proxy.username ?? '') === 'string' &&
      typeof (proxy.password ?? '') === 'string', '代理节点字段类型错误');
  }
  for (const rule of raw.rules) {
    requireValid(typeof rule.pattern === 'string' && typeof rule.enabled === 'boolean' &&
      typeof (rule.note ?? '') === 'string', '规则字段类型错误');
    const check = validateRule({ ...rule, pattern: normalizePattern(rule.pattern, rule.type) });
    requireValid(check.valid, check.error);
    requireValid(rule.proxyId == null || ids.has(rule.proxyId), `规则 ${rule.pattern} 指定的代理不存在`);
    requireValid(!rule.group || groupNames.has(rule.group), '规则分组已删除，请重新选择');
    requireValid(!rule.subscriptionId || subscriptionIds.has(rule.subscriptionId), '规则引用的订阅不存在');
  }
  const state = normalizeState(raw);
  validateProxyDependencies(state);
  return state;
}

export function validateProxyDependencies(state) {
  if (state.proxies.length) return;
  requireValid(state.mode !== MODES.GLOBAL, '全局代理需要至少一个代理节点');
  requireValid(state.autoDefaultAction !== RULE_ACTIONS.PROXY, '默认走代理需要至少一个节点，请先将默认策略改为直连');
  requireValid(!routingRules(state).some(r => r.enabled && r.action === RULE_ACTIONS.PROXY),
    '启用中的代理规则需要至少一个节点，请先停用或修改这些规则');
}

// Compare related fields together so credentials cannot be applied to a changed server.
export function editChange(type, original, draft) {
  const isRule = type === 'EDIT_RULE';
  const groups = isRule
    ? [['type', 'pattern'], ['action', 'proxyId'], ['note'], ['enabled'], ['group']]
    : [['scheme', 'host', 'port', 'username', 'password'], ['name'], ['color']];
  const item = { id: original.id };
  const expected = {};
  for (const group of groups) {
    const changed = group.filter(key => Object.hasOwn(draft, key) && draft[key] !== original[key]);
    if (!changed.length) continue;
    for (const key of changed) item[key] = draft[key];
    for (const key of group) expected[key] = original[key];
  }
  return { type, [isRule ? 'rule' : 'proxy']: item, expected };
}

function updateItem(items, item, expected = {}) {
  const current = items.find(other => other.id === item.id);
  requireValid(current, '列表已经更新，请重新选择要编辑的项目');
  for (const [field, value] of Object.entries(expected)) {
    requireValid(current[field] === value || (Object.hasOwn(item, field) && current[field] === item[field]),
      '其他页面已修改相同或关联字段，草稿已保留，请核对最新记录');
  }
  return items.map(other => other === current ? { ...other, ...item } : other);
}

export function deletionImpact(state, id) {
  const isDefault = state.activeProxyId === id;
  const affected = state.rules.filter(rule => rule.proxyId === id ||
    (isDefault && !rule.proxyId && rule.action === RULE_ACTIONS.PROXY));
  return {
    isDefault,
    rules: affected.map(rule => [rule.id, rule.type, rule.pattern, rule.action, rule.proxyId, rule.enabled]),
  };
}

function deleteProxy(state, change) {
  const { id, replacementId, impact } = change;
  const remaining = state.proxies.filter(proxy => proxy.id !== id);
  requireValid(remaining.length !== state.proxies.length, '代理节点已删除');
  const current = deletionImpact(state, id);
  if (!remaining.length) validateProxyDependencies({ ...state, proxies: [] });
  if (impact || current.isDefault || current.rules.length) {
    requireValid(JSON.stringify(impact) === JSON.stringify(current), '节点关联已变更，请重新确认删除');
  }
  if (remaining.length && (current.isDefault || current.rules.length)) {
    const replacement = remaining.find(proxy => proxy.id === replacementId);
    requireValid(replacement, '请选择可用的替代节点');
    if (change.replacement) {
      requireValid(Object.keys(replacement).every(key => replacement[key] === change.replacement[key]),
        '替代节点已修改，请重新确认删除');
    }
  }
  return {
    ...state, proxies: remaining,
    activeProxyId: current.isDefault ? replacementId ?? null : state.activeProxyId,
    rules: state.rules.map(rule => rule.proxyId === id ? { ...rule, proxyId: replacementId ?? null } : rule),
  };
}

function resolveImportedGroups(rules, existingGroups) {
  if (!rules.some(rule => rule.group === UNGROUPED_LABEL)) return rules;
  const taken = new Set(existingGroups);
  for (const rule of rules) taken.add(rule.group);
  const name = legacyGroupName(taken);
  return rules.map(rule => rule.group === UNGROUPED_LABEL ? { ...rule, group: name } : rule);
}

export function parseRuleImport(raw, existingGroups = []) {
  const rules = Array.isArray(raw) ? raw : raw?.rules;
  requireValid(Array.isArray(rules), '请选择包含 rules 的配置文件或 JSON 规则数组');
  requireValid(rules.length, '文件中的规则列表为空');
  const parsed = rules.map((entry, index) => {
    const item = typeof entry === 'string' ? { pattern: entry } : entry;
    const label = `第 ${index + 1} 条规则`;
    requireValid(typeof item?.pattern === 'string' &&
      (item.enabled === undefined || typeof item.enabled === 'boolean') &&
      (item.note == null || typeof item.note === 'string') &&
      (item.group == null || item.group === '' || isGroupName(item.group)) &&
      (item.proxyId == null || typeof item.proxyId === 'string'), `${label}字段格式错误`);
    const { type = RULE_TYPES.DOMAIN, action = RULE_ACTIONS.PROXY, enabled = true } = item;
    const pattern = normalizePattern(item.pattern, type);
    const check = validateRule({ type, pattern, action });
    requireValid(check.valid, `${label}：${check.error}`);
    const note = item.note?.trim() ?? '';
    const group = item.group ?? commonGroup(note);
    return {
      type, pattern, action, enabled, ...(group || item.group === '' ? { group } : {}),
      proxyId: action === RULE_ACTIONS.PROXY ? item.proxyId?.trim() || null : null,
      note,
    };
  });
  return resolveImportedGroups(parsed, existingGroups);
}

export function commonGroup(note) {
  const name = note?.match(/^常用网站 · (.+)$/)?.[1];
  if (name?.startsWith('Discord ')) return 'Discord';
  return isGroupName(name) ? name : '';
}

export function normalizeRuleKey(key) {
  return key.startsWith('wildcard|') ? key.toLowerCase() : key;
}

export function ruleKey(rule) {
  return normalizeRuleKey(`${rule.type}|${rule.pattern}`);
}

export function planImport(existing, incoming) {
  const byTarget = new Map();
  for (const rule of existing) {
    const target = ruleKey(rule);
    if (!byTarget.has(target) || !byTarget.get(target).enabled) byTarget.set(target, rule);
  }
  const seen = new Set();
  const insert = [];
  const conflicts = [];
  const snapshot = [];
  let duplicates = 0;
  let actionConflicts = 0;
  let proxyConflicts = 0;
  for (const rule of incoming) {
    const target = ruleKey(rule);
    // parseBatchLines puts @@ exceptions first.
    if (seen.has(target)) continue;
    seen.add(target);
    const prior = byTarget.get(target);
    if (!prior) {
      insert.push(rule);
      continue;
    }
    snapshot.push([target, prior.id, prior.action, prior.proxyId, prior.enabled]);
    if (prior.action !== rule.action || prior.enabled !== rule.enabled) actionConflicts++;
    else if (prior.proxyId !== rule.proxyId) proxyConflicts++;
    else {
      duplicates++;
      continue;
    }
    conflicts.push({ prior, rule });
  }
  return { insert, conflicts, duplicates, actionConflicts, proxyConflicts, snapshot };
}

function withRuleGroups(state, rules) {
  const grouped = resolveImportedGroups(rules, state.groups);
  const groups = new Set(state.groups);
  for (const rule of grouped) {
    if (rule.group) groups.add(rule.group);
  }
  return { ...state, groups: [...groups], rules: grouped };
}

function importRules(state, change) {
  const plan = planImport(state.rules, change.rules);
  if (change.snapshot || plan.conflicts.length) {
    requireValid(JSON.stringify(plan.snapshot) === JSON.stringify(change.snapshot),
      '已有规则已变化，请重新核对导入预览');
  }
  const replace = plan.conflicts.length && change.resolution === 'replace';
  requireValid(!plan.conflicts.length || replace || change.resolution === 'skip', '请选择如何处理冲突规则');
  const replacements = new Map();
  if (replace) {
    for (const { prior, rule } of plan.conflicts) {
      replacements.set(prior, { ...prior, action: rule.action, proxyId: rule.proxyId, enabled: rule.enabled });
    }
  }
  if (change.type === 'IMPORT_JSON_RULES') {
    const existing = state.rules.map(rule => replacements.get(rule) ?? rule);
    return withRuleGroups(state, [...existing, ...plan.insert]);
  }
  if (!replace) return { ...state, rules: [...plan.insert, ...state.rules] };
  const incoming = new Map(plan.insert.map(rule => [rule, rule]));
  for (const { prior, rule } of plan.conflicts) incoming.set(rule, replacements.get(prior));
  const updated = change.rules.map(rule => incoming.get(rule)).filter(Boolean);
  return { ...state, rules: [...updated, ...state.rules.filter(rule => !replacements.has(rule))] };
}

// Apply each command to the latest committed state, including changes from other pages.
export function changeConfig(state, change) {
  const { rules, proxies } = state;
  switch (change.type) {
    case 'SET_ENABLED':
      requireValid(typeof change.enabled === 'boolean', '总开关状态无效');
      return { ...state, enabled: change.enabled };
    case 'SET_MODE':
      return { ...state, mode: change.mode };
    case 'SET_DEFAULT_ACTION':
      return { ...state, autoDefaultAction: change.action };
    case 'SET_ACTIVE_PROXY':
      return { ...state, activeProxyId: change.id };
    case 'CREATE_GROUP': {
      validateNewGroupName(state.groups, change.name);
      return { ...state, groups: [...state.groups, change.name] };
    }
    case 'SET_GROUP_PAUSED': {
      requireValid(state.groups.includes(change.group), '分组已变更，请刷新');
      const paused = new Set(state.pausedGroups);
      if (change.paused) paused.add(change.group);
      else paused.delete(change.group);
      return { ...state, pausedGroups: [...paused] };
    }
    case 'RENAME_GROUP':
    case 'DELETE_GROUP': {
      const { group } = change;
      const name = change.type === 'DELETE_GROUP' ? '' : change.name;
      const fromUngrouped = change.type === 'RENAME_GROUP' && group === '';
      requireValid(fromUngrouped || state.groups.includes(group), '分组已变更，请刷新');
      if (change.type === 'RENAME_GROUP') {
        if (name === (group || UNGROUPED_LABEL)) return state;
        if (fromUngrouped || change.expected !== undefined) {
          requireValid(equalConfig(change.expected, groupMembers(state, group)),
            '分组成员已变化，草稿已保留。请核对后重新点击分组名，再保存');
        }
        validateNewGroupName(state.groups, name);
      }
      const rename = item => (item.group ?? '') === group ? { ...item, group: name } : item;
      const renameList = names => names.map(value => value === group ? name : value).filter(Boolean);
      return {
        ...state, groups: fromUngrouped ? [...state.groups, name] : renameList(state.groups),
        pausedGroups: renameList(state.pausedGroups),
        rules: rules.map(rename), subscriptions: state.subscriptions.map(rename),
      };
    }
    case 'BULK_RULES': {
      const ids = new Set(change.ids);
      const selected = rules.filter(rule => ids.has(rule.id));
      requireValid(selected.length && selected.length === ids.size &&
        JSON.stringify(selected) === JSON.stringify(change.expected), '所选规则已变化，请重新核对');
      const patch = {};
      if (typeof change.enabled === 'boolean') patch.enabled = change.enabled;
      if (typeof change.group === 'string') patch.group = change.group;
      if (change.action) {
        patch.action = change.action;
        patch.proxyId = change.action === 'proxy' ? change.proxyId || null : null;
      }
      return { ...state, rules: rules.map(rule => ids.has(rule.id) ? { ...rule, ...patch } : rule) };
    }
    case 'CLASSIFY_COMMON': {
      const grouped = rules.map(rule => rule.group ? rule : { ...rule, group: commonGroup(rule.note) });
      return withRuleGroups(state, grouped);
    }
    case 'SAVE_SUBSCRIPTION': {
      const feed = change.feed;
      const current = state.subscriptions.find(item => item.id === feed.id);
      requireValid(sameSubscription(current ?? null, change.original), '订阅已变更，请重新编辑');
      const updated = {
        ...feed, excluded: current?.excluded || [], updatedAt: current?.updatedAt || 0,
        check: current?.url === feed.url ? current.check : null,
      };
      const subscriptions = current ? state.subscriptions.map(item => item === current ? updated : item)
        : [...state.subscriptions, updated];
      const moved = current && current.group !== feed.group
        ? rules.map(rule => rule.subscriptionId === feed.id ? { ...rule, group: feed.group } : rule) : rules;
      return { ...state, subscriptions, rules: moved };
    }
    case 'RESET_EXCLUSIONS':
      return { ...state, subscriptions: state.subscriptions.map(feed => feed.id === change.id
        ? { ...feed, excluded: [] } : feed) };
    case 'DELETE_SUBSCRIPTION': {
      const current = state.subscriptions.find(item => item.id === change.id);
      requireValid(current, '订阅已删除');
      if (change.original) requireValid(sameSubscription(current, change.original),
        '订阅已变化，请重新核对');
      if (change.removeRules) {
        const matching = rules.filter(rule => rule.subscriptionId === change.id).map(rule => rule.id);
        requireValid(JSON.stringify(matching) === JSON.stringify(change.ruleIds), '订阅规则已变化，请重新核对');
      }
      return {
        ...state, subscriptions: state.subscriptions.filter(item => item.id !== change.id),
        rules: change.removeRules ? rules.filter(rule => rule.subscriptionId !== change.id)
          : rules.map(rule => rule.subscriptionId === change.id ? { ...rule, subscriptionId: null } : rule),
      };
    }
    case 'SET_PREFERENCES':
      requireValid(Object.entries(change.settings).every(([key, value]) =>
        Object.hasOwn(state.settings, key) && typeof value === 'boolean'), '偏好设置格式错误');
      return { ...state, settings: { ...state.settings, ...change.settings } };
    case 'SET_BYPASS':
      requireValid(JSON.stringify(state.bypassList) === JSON.stringify(change.original),
        '其他页面已修改白名单，请重新加载后核对');
      return { ...state, bypassList: change.entries };
    case 'IMPORT_JSON_RULES':
      return importRules(state, change);
    case 'ADD_RULES':
      if (change.deduplicate) return importRules(state, change);
      return { ...state, rules: [...change.rules, ...rules] };
    case 'EDIT_RULE':
      return { ...state, rules: updateItem(rules, change.rule, change.expected) };
    case 'DELETE_RULE':
      return { ...state, rules: rules.filter(r => r.id !== change.id) };
    case 'CLEAR_RULES':
      return { ...state, rules: [] };
    case 'MOVE_RULE': {
      const index = rules.findIndex(r => r.id === change.id);
      const targetId = change.targetId;
      if (targetId === change.id) return state;
      const reordered = [...rules];
      requireValid(index >= 0, '规则已变更，请重新定位');
      const [moved] = reordered.splice(index, 1);
      let position = index + change.delta;
      if (targetId) {
        position = reordered.findIndex(rule => rule.id === targetId);
        requireValid(position >= 0, '规则已变更，请重新定位');
        if (change.after) position++;
      }
      if (!Number.isInteger(position) || position < 0 || position > reordered.length) return state;
      reordered.splice(position, 0, moved);
      return { ...state, rules: reordered };
    }
    case 'EDIT_PROXY':
      return { ...state, proxies: updateItem(proxies, change.proxy, change.expected) };
    case 'ADD_PROXY':
      return { ...state, proxies: [...proxies, change.proxy], activeProxyId: state.activeProxyId || change.proxy.id };
    case 'DELETE_PROXY':
      return deleteProxy(state, change);
    default:
      throw new Error('未知配置操作');
  }
}
