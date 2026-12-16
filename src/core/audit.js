import { isIpv4, isIpv6, validateRule } from './domain.js';
import { parseBypass } from './hosts.js';
import { compileRules, implicitBypass, isWindows, matchBypassRule } from './matcher.js';
import { ruleKey } from './config.js';
import { routingRules } from './defaults.js';

const subdomainPattern = /^\*\.[^?*/]+$/;

function auditIndex(rules) {
  const subdomains = new Map();
  // Keep original positions so a complex expression can still win by priority.
  const remaining = rules.map((rule, position) => {
    if (rule.type !== 'wildcard' || !subdomainPattern.test(rule.pattern)) return rule;
    const suffix = rule.pattern.slice(2).toLowerCase();
    if (rule.enabled !== false && !subdomains.has(suffix)) subdomains.set(suffix, position);
    return null;
  });
  return { ...compileRules(remaining), subdomains };
}

// Only report full coverage when it follows from the pattern. A match on an
// example URL alone cannot prove that a domain and all its children are masked.
function earlierMatch(index, rules, rule, position) {
  const exact = rule.type === 'exact';
  const domain = rule.type === 'domain';
  const wildcardSuffix = rule.type === 'wildcard' && subdomainPattern.test(rule.pattern);
  if (!exact && !domain && !wildcardSuffix) return null;
  const host = wildcardSuffix ? rule.pattern.slice(2).toLowerCase() : rule.pattern;
  let best = exact ? Math.min(index.exact[host] ?? position, position) : position;
  let suffix = host;
  while (suffix) {
    if (index.domains[suffix] < best) best = index.domains[suffix];
    // *.example.test covers children and nested wildcards, excluding the apex.
    if (wildcardSuffix || suffix !== host) {
      const position = index.subdomains.get(suffix);
      if (position < best) best = position;
    }
    const dot = suffix.indexOf('.');
    if (dot < 0) break;
    suffix = suffix.slice(dot + 1);
  }
  for (const entry of index.expressions) {
    if (entry.i >= best) break;
    if (entry.useUrl && !entry.regex) continue;
    if (exact && entry.re.test(host)) return entry.i;
    if (entry.regex) continue;
    const pattern = rules[entry.i].pattern;
    if (pattern.startsWith('*') && !pattern.slice(1).includes('*') &&
        entry.re.test(wildcardSuffix ? '*.' + host : host)) return entry.i;
  }
  return best < position ? best : null;
}

function bypassIssue(rule, entries) {
  if (rule.type !== 'exact' && rule.type !== 'domain') return null;
  const host = rule.pattern;
  const single = rule.type === 'exact' || isIpv4(host) || isIpv6(host);
  if (implicitBypass(host, isWindows)) {
    if (!single && host === 'loopback') return { kind: 'partial', reason: 'Windows 对 loopback 内置直连' };
    return { kind: 'bypass', reason: 'Chrome 内置直连' };
  }
  let partial = null;
  for (const { text, parsed } of entries) {
    if (!parsed) continue;
    const unscoped = { ...parsed, scheme: '', port: null };
    if (!matchBypassRule(host, unscoped, '')) continue;
    const allHosts = single || parsed.prefix || parsed.host.startsWith('*');
    if (allHosts && !parsed.scheme && !parsed.port) {
      return { kind: 'bypass', reason: `直连白名单 ${text} 优先` };
    }
    partial ??= { kind: 'partial', reason: `部分请求优先直连 · ${text}` };
  }
  return partial;
}

export function auditRules(state) {
  const rules = routingRules(state);
  const issues = new Map();
  const index = auditIndex(rules);
  const first = new Map();
  const bypass = state.bypassList.map(text => ({ text, parsed: parseBypass(text) }));
  const nodes = new Set(state.proxies.map(proxy => proxy.id));
  rules.forEach((rule, position) => {
    if (rule.enabled === false) return;
    const key = ruleKey(rule);
    const validation = validateRule(rule);
    if (!validation.valid || (rule.action === 'proxy' && (!nodes.size || (rule.proxyId && !nodes.has(rule.proxyId))))) {
      issues.set(rule, { kind: 'invalid', reason: validation.error || '代理节点不可用' });
      return;
    }
    const previous = first.get(key);
    if (previous === undefined) first.set(key, position);
    const blocked = bypassIssue(rule, bypass);
    const earlier = earlierMatch(index, rules, rule, position);
    const blocker = Math.min(previous ?? Infinity, earlier ?? Infinity);
    const other = rules[blocker];
    if (blocked?.kind === 'bypass') {
      issues.set(rule, blocked);
    } else if (other) {
      const same = rule.action === other.action && (rule.proxyId || null) === (other.proxyId || null);
      const duplicate = previous === blocker && same;
      const label = same ? '被覆盖' : '路由冲突';
      issues.set(rule, {
        kind: duplicate ? 'duplicate' : 'shadow', blocker: other,
        reason: duplicate ? `与第 ${blocker + 1} 条重复` : `${label} · 第 ${blocker + 1} 条 ${other.pattern} 先匹配`,
      });
    } else if (blocked) {
      issues.set(rule, blocked);
    } else if (rule.type === 'wildcard' && /^(?:https|wss):\/\/[^/]+\/[^*]/i.test(rule.pattern)) {
      issues.set(rule, { kind: 'invalid', reason: 'Chrome 向 PAC 隐藏安全网址的路径' });
    }
  });
  return issues;
}
