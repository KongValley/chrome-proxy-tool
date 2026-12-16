import { generateId } from './defaults.js';
import { normalizeRuleKey, parseRuleImport, ruleKey } from './config.js';
import { auditRules } from './audit.js';

const maxBytes = 2 * 1024 * 1024;

export function parseFeed(data) {
  const rules = Array.isArray(data) ? data : data?.rules;
  if (Array.isArray(rules) && !rules.length) return [];
  return parseRuleImport(data);
}

export async function downloadRules(url, signal) {
  const timeout = AbortSignal.timeout(15000);
  const response = await fetch(url, {
    credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw new Error(`订阅下载失败 · HTTP ${response.status}`);
  if (!response.body) throw new Error('订阅内容为空');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      throw new Error('订阅文件超过 2 MB');
    }
    text += decoder.decode(value, { stream: true });
  }
  let data;
  try {
    data = JSON.parse(text + decoder.decode());
  } catch {
    throw new Error('订阅内容不是有效的 JSON');
  }
  return parseFeed(data);
}

// Manual changes become local overrides. A removed or renamed target stays
// excluded on the next refresh, including edits made through the popup.
export function preserveLocalEdits(state, next) {
  if (!state.subscriptions.length || next.rules === state.rules) return next;
  const owned = new Map(state.rules.filter(rule => rule.subscriptionId).map(rule => [rule.id, rule]));
  const excluded = new Map();
  function exclude(rule) {
    if (!excluded.has(rule.subscriptionId)) excluded.set(rule.subscriptionId, []);
    excluded.get(rule.subscriptionId).push(ruleKey(rule));
  }
  const rules = next.rules.map(rule => {
    const prior = owned.get(rule.id);
    if (!prior) return rule;
    owned.delete(rule.id);
    if (['pattern', 'type', 'action', 'proxyId', 'note', 'enabled'].every(key => prior[key] === rule[key])) return rule;
    exclude(prior);
    return { ...rule, subscriptionId: null };
  });
  for (const prior of owned.values()) exclude(prior);
  if (!excluded.size) return next;
  const subscriptions = next.subscriptions.map(feed => excluded.has(feed.id)
    ? { ...feed, excluded: [...new Set([...feed.excluded, ...excluded.get(feed.id)])] } : feed);
  return { ...next, rules, subscriptions };
}

export function planSubscription(state, feed, items) {
  const owned = new Map();
  // Older subscriptions stored the original casing in exclusion keys.
  const local = new Set(feed.excluded.map(normalizeRuleKey));
  for (const rule of state.rules) {
    if (rule.subscriptionId === feed.id) owned.set(ruleKey(rule), rule);
    else local.add(ruleKey(rule));
  }
  const nodes = new Map(state.proxies.map(p => [p.id, p.name]));
  function describe(value) {
    if (!value.enabled) return '停用';
    if (value.action === 'direct') return '直连';
    return `代理 · ${nodes.get(value.proxyId) || '默认节点'}`;
  }
  const seen = new Set();
  const additions = [];
  const replacements = new Map();
  const changes = [];
  const counts = { added: 0, modified: 0, removed: 0, skipped: 0, warnings: 0 };
  if (!items.length && owned.size) {
    counts.warnings++;
    changes.push({ label: '订阅源已清空', pattern: '请核对以下移除项' });
  }
  for (const item of items) {
    const key = ruleKey(item);
    if (seen.has(key) || local.has(key)) {
      counts.skipped++;
      changes.push({ label: seen.has(key) ? '文件内重复' : '保留本地规则或排除项', pattern: item.pattern });
      seen.add(key);
      continue;
    }
    seen.add(key);
    const current = owned.get(key);
    const missing = item.proxyId && !nodes.has(item.proxyId);
    const rule = {
      ...item, proxyId: missing ? null : item.proxyId, group: current?.group ?? feed.group, subscriptionId: feed.id,
      id: current?.id ?? generateId('rule'), createdAt: current?.createdAt ?? Date.now(),
    };
    if (current) {
      if (['enabled', 'action', 'proxyId', 'note'].every(field => current[field] === rule[field])) continue;
      replacements.set(current.id, rule);
      counts.modified++;
    } else {
      additions.push(rule);
      counts.added++;
    }
    const route = current ? `${describe(current)} → ${describe(rule)}` : describe(rule);
    const note = current && current.note !== rule.note ? `备注改为“${rule.note}”` : '';
    changes.push({ label: current ? '修改' : '新增', pattern: item.pattern, route, note, missing: Boolean(missing), rule });
  }
  const rules = [];
  for (const rule of state.rules) {
    if (rule.subscriptionId === feed.id && !seen.has(ruleKey(rule))) {
      counts.removed++;
      changes.push({ label: '移除', pattern: rule.pattern });
    } else {
      rules.push(replacements.get(rule.id) ?? rule);
    }
  }
  rules.push(...additions);
  const issues = auditRules({ ...state, rules });
  // Re-enabling an existing subscription rule can hide a later local rule.
  // Treat that as a reviewable conflict even if the feed rule itself is valid.
  for (const [rule, issue] of issues) {
    if (issue.blocker && replacements.get(issue.blocker.id) === issue.blocker && rule.subscriptionId !== feed.id) {
      changes.push({ label: '已有规则受影响', pattern: rule.pattern, rule });
    }
  }
  const preview = changes.map(({ rule, ...item }) => {
    const warning = issues.get(rule)?.reason;
    if (item.missing || warning) counts.warnings++;
    return { ...item, warning };
  });
  return { rules, counts, preview, changed: Boolean(counts.added || counts.modified || counts.removed) };
}
