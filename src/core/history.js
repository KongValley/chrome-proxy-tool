import { UNGROUPED_LABEL, generateId, legacyGroupName } from './defaults.js';
import { equalConfig as equal, normalizeRuleKey, ruleKey } from './config.js';

const titles = {
  SET_MODE: '切换工作模式', SET_DEFAULT_ACTION: '修改默认分流策略', SET_ACTIVE_PROXY: '切换默认节点',
  SET_PREFERENCES: '修改交互偏好', SET_BYPASS: '修改直连白名单', IMPORT_JSON_RULES: '导入 JSON 规则',
  ADD_RULES: '新增分流规则', EDIT_RULE: '编辑分流规则', DELETE_RULE: '删除分流规则',
  CLEAR_RULES: '清空分流规则', MOVE_RULE: '调整规则优先级', BULK_RULES: '批量修改规则',
  EDIT_PROXY: '编辑节点', ADD_PROXY: '新增节点', DELETE_PROXY: '删除节点',
  CREATE_GROUP: '新建分组', RENAME_GROUP: '重命名分组', DELETE_GROUP: '解散分组', CLASSIFY_COMMON: '按备注分组',
  SET_GROUP_PAUSED: '更改分组开关',
  SAVE_SUBSCRIPTION: '保存订阅', DELETE_SUBSCRIPTION: '移除订阅', RESET_EXCLUSIONS: '恢复订阅管理',
  SAVE_STATE: '导入完整配置', RESET: '恢复默认设置',
};

const collections = ['rules', 'proxies', 'subscriptions'];
const fields = ['mode', 'activeProxyId', 'autoDefaultAction'];
const valueLists = ['groups', 'pausedGroups', 'bypassList'];

// The state and its undo records share group names as keys. Choose a name
// that is also free in earlier versions, including deleted groups.
export function migrateGroupHistory(groups, history) {
  const taken = new Set(groups);
  const references = [];
  function collect(row, key) {
    if (row[key] === UNGROUPED_LABEL) references.push([row, key]);
    else if (row[key]) taken.add(row[key]);
  }
  for (const { patch } of history) {
    if (!patch) continue;
    for (const side of ['before', 'after']) {
      for (const key of ['groups', 'pausedGroups']) {
        for (const row of patch[key]?.[side] || []) {
          collect(row.item, 'id');
          collect(row, 'anchor');
        }
      }
      for (const key of ['rules', 'subscriptions']) {
        for (const row of patch[key]?.[side] || []) collect(row.item, 'group');
      }
    }
  }
  const name = legacyGroupName(taken);
  for (const [row, key] of references) row[key] = name;
  return name;
}

// Store only changed items. Order is relative to a stable neighbour so newer
// unrelated inserts can survive undoing a deletion or a priority change.
function listPatch(before, after, moveId) {
  const oldItems = new Map(before.map(item => [item.id, item]));
  const newItems = new Map(after.map(item => [item.id, item]));
  const changed = new Set();
  for (const [id, item] of oldItems) {
    if (!equal(item, newItems.get(id))) changed.add(id);
  }
  for (const id of newItems.keys()) if (!oldItems.has(id)) changed.add(id);
  const stable = items => items.filter(item => !changed.has(item.id)).map(item => item.id);
  if (moveId && before.findIndex(item => item.id === moveId) !== after.findIndex(item => item.id === moveId)) {
    changed.add(moveId);
  }
  const oldOrder = stable(before);
  stable(after).forEach((id, i) => {
    if (id !== oldOrder[i]) changed.add(id);
  });
  if (!changed.size) return null;
  function capture(items) {
    const rows = [];
    let anchor = null;
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (changed.has(item.id)) rows.push({ item, anchor });
      else anchor = item.id;
    }
    return rows.reverse();
  }
  const delta = { before: capture(before), after: capture(after) };
  if (delta.before.some(row => row.item.pattern)) {
    const targets = new Set(delta.before.map(row => ruleKey(row.item)));
    delta.peers = after.filter(item => !changed.has(item.id) && targets.has(ruleKey(item)))
      .map(item => [item.id, ruleKey(item)]);
  }
  return delta;
}

function withoutChecks(state) {
  return { ...state, subscriptions: state.subscriptions.map(feed => ({ ...feed, check: null })) };
}

export function historyEntry(prior, next, change) {
  const before = withoutChecks(prior);
  const after = withoutChecks(next);
  const patch = {};
  for (const key of fields) {
    if (!equal(before[key], after[key])) patch[key] = { before: before[key], after: after[key] };
  }
  for (const key of valueLists) {
    if (equal(before[key], after[key])) continue;
    const delta = listPatch(before[key].map(id => ({ id })), after[key].map(id => ({ id })));
    if (delta) patch[key] = delta;
  }
  for (const key of Object.keys(before.settings)) {
    if (before.settings[key] !== after.settings[key]) {
      patch.settings ??= {};
      patch.settings[key] = { before: before.settings[key], after: after.settings[key] };
    }
  }
  for (const key of collections) {
    const delta = listPatch(before[key], after[key], change.type === 'MOVE_RULE' ? change.id : null);
    if (delta) patch[key] = delta;
  }
  if (!Object.keys(patch).length) return null;
  const examples = (patch.rules?.after.length ? patch.rules.after : patch.rules?.before) || [];
  const detail = examples.slice(0, 3).map(row => row.item.pattern).join('、');
  const count = new Set([...(patch.rules?.before || []), ...(patch.rules?.after || [])].map(row => row.item.id)).size;
  const proxy = patch.proxies?.after[0]?.item ?? patch.proxies?.before[0]?.item;
  const label = change.feed?.name || change.original?.name || change.name || change.group || proxy?.name || '';
  const title = change.title || titles[change.type] || '更新设置';
  const descriptions = [];
  if (count) descriptions.push(`${count} 条规则 · ${detail.slice(0, 128)}${count > 3 ? ' 等' : ''}`);
  if (patch.mode) {
    const modes = { auto: '智能分流', global: '全局代理', system: '系统代理', direct: '直接连接' };
    descriptions.push(`${modes[prior.mode]} → ${modes[next.mode]}`);
  }
  if (patch.activeProxyId) {
    const name = state => state.proxies.find(proxy => proxy.id === state.activeProxyId)?.name || '无';
    descriptions.push(`默认节点 ${name(prior)} → ${name(next)}`);
  }
  if (change.type === 'SET_GROUP_PAUSED') descriptions.push(change.paused ? '暂停整组' : '恢复整组');
  if (patch.autoDefaultAction) descriptions.push(next.autoDefaultAction === 'direct' ? '默认直连' : '默认走代理');
  if (patch.bypassList) descriptions.push(`白名单 ${prior.bypassList.length} → ${next.bypassList.length} 条`);
  if (patch.settings) {
    const labels = { autoReloadOnToggle: '切换后自动刷新', autoReloadOnBatchProxy: '批量操作后刷新', enableContextMenu: '右键菜单' };
    for (const [field, delta] of Object.entries(patch.settings)) descriptions.push(`${labels[field]} · ${delta.after ? '开' : '关'}`);
  }
  return {
    id: generateId('history'), timestamp: Date.now(), title: label ? `${title} · ${label}` : title,
    detail: descriptions.join(' · '), patch,
  };
}

function check(condition) {
  if (!condition) throw new Error('相关内容已再次修改，请先撤销后续相关操作');
}

function restoreList(current, patch, key) {
  const affected = new Set([...patch.before, ...patch.after].map(row => row.item.id));
  if (patch.peers) {
    const targets = new Set(patch.before.map(row => ruleKey(row.item)));
    const peers = current.filter(item => !affected.has(item.id) && targets.has(ruleKey(item)))
      .map(item => [item.id, ruleKey(item)]);
    check(equal(peers, patch.peers.map(([id, key]) => [id, normalizeRuleKey(key)])));
  }
  const actual = current.filter(item => affected.has(item.id));
  const comparable = key === 'subscriptions' ? actual.map(feed => ({ ...feed, check: null })) : actual;
  check(equal(comparable, patch.after.map(row => row.item)));
  const successors = new Map();
  let next = null;
  for (let i = current.length - 1; i >= 0; i--) {
    const id = current[i].id;
    if (affected.has(id)) successors.set(id, next);
    else next = id;
  }
  const original = new Map(patch.before.map(row => [row.item.id, row.anchor]));
  for (const { item, anchor } of patch.after) {
    if (original.has(item.id) && original.get(item.id) !== anchor) check(successors.get(item.id) === anchor);
  }
  const anchors = new Set(current.map(item => item.id));
  const insertions = new Map();
  const after = new Map(patch.after.map(row => [row.item.id, row.anchor]));
  for (const row of patch.before) {
    const { item } = row;
    const anchor = after.get(item.id) === row.anchor ? successors.get(item.id) : row.anchor;
    check(!anchor || anchors.has(anchor));
    if (!insertions.has(anchor)) insertions.set(anchor, []);
    insertions.get(anchor).push(item);
  }
  const restored = [];
  for (const item of current) {
    if (affected.has(item.id)) continue;
    if (insertions.has(item.id)) restored.push(...insertions.get(item.id));
    restored.push(item);
  }
  return restored.concat(insertions.get(null) || []);
}

// Removing a newly added rule would strand later moves, including moves of
// another rule that used it as the insertion point. History is newest first.
function checkAddedRules(patch, laterEntries) {
  const original = new Set(patch.before.map(row => row.item.id));
  const added = new Set(patch.after.map(row => row.item.id).filter(id => !original.has(id)));
  if (!added.size) return;
  for (const entry of laterEntries) {
    const rules = entry.patch?.rules;
    if (!rules) continue;
    const after = new Map(rules.after.map(row => [row.item.id, row.anchor]));
    for (const { item, anchor } of rules.before) {
      check(!added.has(item.id));
      const nextAnchor = after.get(item.id);
      if (anchor !== nextAnchor) check(!added.has(anchor) && !added.has(nextAnchor));
    }
    check(!rules.peers?.some(([id]) => added.has(id)));
  }
}

export function historySummary(state, history) {
  // Older versions allowed undoing an addition after a move. A missing rule
  // is recoverable only if a newer, still active entry can restore it.
  const recoverable = new Set(state.rules.map(rule => rule.id));
  return history.map(({ id, title, detail, timestamp, patch, oversized }) => {
    const expired = patch?.rules?.after.some(row => !recoverable.has(row.item.id));
    if (!expired && patch?.rules) {
      for (const row of patch.rules.before) recoverable.add(row.item.id);
    }
    return { id, title, detail, timestamp, oversized, expired, undone: !patch && !oversized };
  });
}

export function undoEntry(current, entry, laterEntries = []) {
  if (!entry?.patch) throw new Error('该操作已撤销或记录已过期');
  const next = { ...current, settings: { ...current.settings } };
  const { patch } = entry;
  if (patch.rules) checkAddedRules(patch.rules, laterEntries);
  for (const key of fields) {
    if (!patch[key]) continue;
    check(equal(current[key], patch[key].after));
    next[key] = patch[key].before;
  }
  for (const key of valueLists) {
    if (!patch[key]) continue;
    const restored = restoreList(current[key].map(id => ({ id })), patch[key], key);
    next[key] = restored.map(item => item.id);
  }
  for (const [key, delta] of Object.entries(patch.settings || {})) {
    check(current.settings[key] === delta.after);
    next.settings[key] = delta.before;
  }
  for (const key of collections) {
    if (patch[key]) next[key] = restoreList(current[key], patch[key], key);
  }
  if (patch.subscriptions) {
    const restored = new Set(patch.subscriptions.before.map(row => row.item.id));
    next.subscriptions = next.subscriptions.map(feed => restored.has(feed.id)
      ? { ...feed, check: { time: Date.now(), restored: true } } : feed);
  }
  return next;
}
