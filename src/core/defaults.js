import { canonicalHost, normalizeBypass, normalizePattern } from './hosts.js';

export const SCHEMA_VERSION = 1;
export const UNGROUPED_LABEL = '未分组';

export const MODES = Object.freeze({
  DIRECT: 'direct',
  AUTO: 'auto',
  GLOBAL: 'global',
  SYSTEM: 'system',
});

export const RULE_TYPES = Object.freeze({
  DOMAIN: 'domain',
  EXACT: 'exact',
  WILDCARD: 'wildcard',
  REGEX: 'regex',
});

export const RULE_ACTIONS = Object.freeze({
  PROXY: 'proxy',
  DIRECT: 'direct',
});

export const PROXY_SCHEMES = Object.freeze(['http', 'https', 'socks5', 'socks4']);

export const PROXY_COLORS = Object.freeze([
  '#2563eb',
  '#0ea5e9',
  '#10b981',
  '#f59e0b',
  '#8b5cf6',
  '#ec4899',
  '#ef4444',
]);

export const DEFAULT_BYPASS_LIST = Object.freeze([
  'localhost',
  '127.0.0.1',
  '::1',
  '<local>',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
]);

export function generateId(prefix = 'id') {
  const rand = Math.random().toString(36).slice(2, 8);
  const ts = Date.now().toString(36);
  return `${prefix}_${ts}_${rand}`;
}

export function createDefaultState() {
  const defaultProxyId = 'proxy_local_default';
  return {
    version: SCHEMA_VERSION,
    enabled: true,
    mode: MODES.AUTO,
    autoDefaultAction: RULE_ACTIONS.DIRECT,
    activeProxyId: defaultProxyId,
    proxies: [
      {
        id: defaultProxyId,
        name: '本地代理',
        scheme: 'http',
        host: '127.0.0.1',
        port: 7890,
        username: '',
        password: '',
        color: '#2563eb',
      },
    ],
    rules: [],
    groups: [],
    pausedGroups: [],
    subscriptions: [],
    bypassList: [...DEFAULT_BYPASS_LIST],
    settings: {
      autoReloadOnToggle: false,
      autoReloadOnBatchProxy: false,
      enableContextMenu: true,
    },
  };
}

export function sanitizeProxy(raw, fallbackIndex = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const host = canonicalHost(raw.host);
  const port = Number(raw.port);
  if (!host || host.includes('*') || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const scheme = PROXY_SCHEMES.includes(raw.scheme) ? raw.scheme : 'http';
  const color = typeof raw.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.color)
    ? raw.color
    : PROXY_COLORS[fallbackIndex % PROXY_COLORS.length];

  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : generateId('proxy'),
    name: String(raw.name ?? '').trim() || `${scheme.toUpperCase()} ${host}:${port}`,
    scheme,
    host,
    port,
    username: String(raw.username ?? ''),
    password: String(raw.password ?? ''),
    color,
  };
}

export function sanitizeRule(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const validTypes = Object.values(RULE_TYPES);
  const type = validTypes.includes(raw.type) ? raw.type : RULE_TYPES.DOMAIN;
  const pattern = normalizePattern(raw.pattern, type);
  if (!pattern) return null;
  const action = raw.action === RULE_ACTIONS.DIRECT ? RULE_ACTIONS.DIRECT : RULE_ACTIONS.PROXY;

  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : generateId('rule'),
    pattern,
    type,
    action,
    proxyId: typeof raw.proxyId === 'string' && raw.proxyId.trim() ? raw.proxyId.trim() : null,
    enabled: raw.enabled !== false,
    note: String(raw.note ?? '').trim(),
    group: typeof raw.group === 'string' ? raw.group.trim() : '',
    subscriptionId: raw.subscriptionId || null,
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
  };
}

export function isGroupName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 64 && name === name.trim();
}

// A legacy group named “未分组” has its own members and pause state. Keep it
// separate from both the empty group and any existing custom names.
export function legacyGroupName(taken) {
  let name = `${UNGROUPED_LABEL}（自定义）`;
  for (let i = 2; taken.has(name); i++) name = `${UNGROUPED_LABEL}（自定义 ${i}）`;
  return name;
}

export function validFeedUrl(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const url = new URL(value);
  return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
}

// Keep each member's own switch intact while its group is paused. Preserve
// the original indices for the tester, priority controls and path observations.
const groupedRules = new WeakMap();

export function routingRules(state) {
  const rules = state.rules || [];
  if (!state.pausedGroups?.length) return rules;
  let cached = groupedRules.get(rules);
  if (cached?.paused !== state.pausedGroups) {
    const paused = new Set(state.pausedGroups);
    const effective = rules.map(rule => paused.has(rule.group) ? { ...rule, enabled: false } : rule);
    cached = { paused: state.pausedGroups, effective };
    groupedRules.set(rules, cached);
  }
  return cached.effective;
}

export function normalizeState(raw, legacyName) {
  const defaults = createDefaultState();
  if (!raw || typeof raw !== 'object') {
    return defaults;
  }

  const validModes = Object.values(MODES);
  const mode = validModes.includes(raw.mode) ? raw.mode : defaults.mode;
  const autoDefaultAction = raw.autoDefaultAction === RULE_ACTIONS.PROXY
    ? RULE_ACTIONS.PROXY
    : RULE_ACTIONS.DIRECT;

  const proxies = Array.isArray(raw.proxies)
    ? raw.proxies.map((p, i) => sanitizeProxy(p, i)).filter(Boolean)
    : defaults.proxies;

  const proxyIds = new Set(proxies.map((p) => p.id));
  const activeProxyId = proxyIds.has(raw.activeProxyId)
    ? raw.activeProxyId
    : (proxies[0]?.id ?? null);

  const groups = new Map();
  for (const name of Array.isArray(raw.groups) ? raw.groups : []) {
    if (isGroupName(name)) groups.set(name, name);
  }
  if (groups.has(UNGROUPED_LABEL)) groups.set(UNGROUPED_LABEL, legacyName ?? legacyGroupName(groups));
  const pausedGroups = Array.isArray(raw.pausedGroups) ? raw.pausedGroups.map(name => groups.get(name)).filter(Boolean) : [];
  const subscriptions = (Array.isArray(raw.subscriptions) ? raw.subscriptions : [])
    .filter(item => item?.id && isGroupName(item.name) && validFeedUrl(item.url))
    .map(item => ({
      id: item.id,
      name: item.name,
      url: item.url.trim(),
      group: groups.get(item.group) ?? '',
      interval: [1, 24, 168].includes(item.interval) ? item.interval : 0,
      autoApply: item.autoApply === true,
      enabled: item.enabled !== false,
      excluded: Array.isArray(item.excluded) ? [...new Set(item.excluded)] : [],
      updatedAt: Number(item.updatedAt) || 0,
      check: item.check || null,
    }));
  const subscriptionIds = new Set(subscriptions.map(item => item.id));

  const rules = Array.isArray(raw.rules)
    ? raw.rules
        .map(sanitizeRule)
        .filter(Boolean)
        .map((r) => ({
          ...r,
          proxyId: r.proxyId && proxyIds.has(r.proxyId) ? r.proxyId : null,
          group: groups.get(r.group) ?? '',
          subscriptionId: subscriptionIds.has(r.subscriptionId) ? r.subscriptionId : null,
        }))
    : [];

  const bypassList = Array.isArray(raw.bypassList)
    ? [...new Set(raw.bypassList.filter(value => typeof value === 'string')
        .map(value => normalizeBypass(value) || value.trim()).filter(Boolean))]
    : [...DEFAULT_BYPASS_LIST];

  const settings = {
    autoReloadOnToggle: Boolean(raw.settings?.autoReloadOnToggle),
    autoReloadOnBatchProxy: Boolean(raw.settings?.autoReloadOnBatchProxy),
    enableContextMenu: raw.settings?.enableContextMenu !== false,
  };

  return {
    version: SCHEMA_VERSION,
    enabled: raw.enabled !== false,
    mode,
    autoDefaultAction,
    activeProxyId,
    proxies,
    rules,
    groups: [...groups.values()],
    pausedGroups: [...new Set(pausedGroups)],
    subscriptions,
    bypassList,
    settings,
  };
}
