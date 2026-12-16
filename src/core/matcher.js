import { MODES, RULE_ACTIONS, RULE_TYPES, generateId, routingRules } from './defaults.js';
import { isIpv4, normalizePattern, pacUrl, parseUrlInfo, stripHostBrackets } from './domain.js';
import { parseBypass } from './hosts.js';

export function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

export function isIpv4InCidr(host, cidr) {
  if (!isIpv4(host)) return false;
  const [net, bitsStr, ...extra] = cidr.split('/');
  if (extra.length || !/^\d{1,2}$/.test(bitsStr)) return false;
  if (!isIpv4(net)) return false;
  const bits = Number(bitsStr);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(host) & mask) === (ipv4ToInt(net) & mask);
}

export function wildcardToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const regexStr = '^' + escaped.replace(/\*/g, '.*').replace(/\?/g, '.') + '$';
  return new RegExp(regexStr, 'i');
}

// These two functions are also embedded in PAC. Keep them self-contained.
export function compileRules(rules) {
  const domains = Object.create(null);
  const exact = Object.create(null);
  const expressions = [];
  const pathExpressions = [];
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (!rule || rule.enabled === false || !rule.pattern) continue;
    const pattern = rule.pattern;
    if (rule.type === 'domain' || rule.type === 'exact') {
      const index = rule.type === 'domain' ? domains : exact;
      const key = pattern.toLowerCase().replace(/^\[|\]$|\.$/g, '').replace(/^\.+/, '');
      if (index[key] === undefined) index[key] = i;
    } else if (rule.type === 'regex' || rule.type === 'wildcard') {
      try {
        const regex = rule.type === 'regex';
        const re = regex ? new RegExp(pattern, 'i') : wildcardToRegExp(pattern);
        const entry = { i, re, regex, useUrl: pattern.includes('/') };
        if (regex || entry.useUrl) {
          entry.pathIndex = pathExpressions.length;
          pathExpressions.push(entry);
        }
        expressions.push(entry);
      } catch {
        // Ignore malformed legacy expressions.
      }
    }
  }
  return { domains, exact, expressions, pathExpressions };
}

export function firstRuleIndex(index, url, host, observedPathMatch) {
  let best = index.exact[host] ?? Infinity;
  let suffix = host;
  while (suffix) {
    const candidate = index.domains[suffix];
    if (candidate < best) best = candidate;
    const dot = suffix.indexOf('.');
    if (dot < 0) break;
    suffix = suffix.slice(dot + 1);
  }
  for (const entry of index.expressions) {
    if (entry.i >= best) break;
    if (observedPathMatch !== undefined && entry.pathIndex !== undefined) {
      if (observedPathMatch === null) return null;
      if (entry.pathIndex === observedPathMatch) return entry.i;
      continue;
    }
    if (entry.regex ? entry.re.test(url) || entry.re.test(host) : entry.re.test(entry.useUrl ? url : host)) {
      return entry.i;
    }
  }
  return best;
}

const ruleIndexes = new WeakMap();

function ruleIndex(rules) {
  if (!ruleIndexes.has(rules)) ruleIndexes.set(rules, compileRules(rules));
  return ruleIndexes.get(rules);
}

// Keep the first URL-dependent match independently of host rules, so changing
// or removing a host override can reuse the observation without saving URLs.
export function observePath(rules, url, host) {
  const { pathExpressions } = ruleIndex(rules);
  if (!pathExpressions.length) return -1;
  const target = pacUrl(url);
  return pathExpressions.findIndex(entry => entry.re.test(target) || (entry.regex && entry.re.test(host)));
}

export function pathRuleVersion(rules) {
  const index = ruleIndex(rules);
  if (index.version === undefined) {
    // A cache fingerprint for the ordered expressions, independent of rule actions.
    let hash = 2166136261;
    for (const { i } of index.pathExpressions) {
      const key = JSON.stringify([rules[i].type, rules[i].pattern]);
      for (let j = 0; j < key.length; j++) hash = Math.imul(hash ^ key.charCodeAt(j), 16777619);
    }
    index.version = hash >>> 0;
  }
  return index.version;
}

export const isWindows = globalThis.navigator?.userAgentData?.platform === 'Windows' ||
  /Windows/.test(globalThis.navigator?.userAgent || '');

// Also embedded in the PAC. Chromium passes canonical IP literals, without DNS resolution.
export function implicitBypass(host, windows) {
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' ||
    host === '0.0.0.0' || host === '::' || host === '::ffff:0:0' ||
    (windows && host === 'loopback') ||
    (/^(127\.|169\.254\.)/.test(host) && isIpv4(host)) ||
    /^fe[89ab][0-9a-f]:/.test(host) || /^::ffff:(a9fe|7f[0-9a-f]{2}):/.test(host);
}

export function ipv6Words(ip) {
  const [left, right] = ip.split('::');
  const head = left ? left.split(':') : [];
  const tail = right ? right.split(':') : [];
  return [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail]
    .map(word => parseInt(word, 16));
}

export function matchBypassRule(host, rule, url) {
  if (!host || !rule) return false;
  if (rule.host === '<local>') return !host.includes('.') && !host.includes(':');
  if (rule.scheme && !url.startsWith(rule.scheme)) return false;
  if (rule.port) {
    const parts = url.match(/^(\w+):\/\/(?:\[[^\]]+\]|[^:/?#]+)(?::(\d+))?/);
    const ports = { http: 80, https: 443, ws: 80, wss: 443, ftp: 21 };
    if (!parts || Number(parts[2] || ports[parts[1]]) !== rule.port) return false;
  }
  if (rule.bits !== undefined) {
    if (!rule.host.includes(':')) return isIpv4InCidr(host, rule.host + '/' + rule.bits);
    if (!host.includes(':')) return false;
    const ip = ipv6Words(host);
    const net = ipv6Words(rule.host);
    for (let offset = 0; offset < rule.bits; offset += 16) {
      const shift = Math.max(0, offset + 16 - rule.bits);
      if ((ip[offset / 16] >> shift) !== (net[offset / 16] >> shift)) return false;
    }
    return true;
  }
  if (rule.host.includes('*') || rule.host.includes('?')) {
    return wildcardToRegExp(rule.host).test(host) ||
      Boolean(rule.prefix && wildcardToRegExp('*.' + rule.host).test(host));
  }
  return host === rule.host || Boolean(rule.prefix && host.endsWith('.' + rule.host));
}

export function matchesBypassEntry(rawHost, rawEntry, url = '') {
  const host = stripHostBrackets(rawHost).replace(/\.$/, '');
  return matchBypassRule(host, parseBypass(rawEntry), url);
}

export function matchesBypassList(host, bypassList, url = '') {
  if (!Array.isArray(bypassList) || !host) return null;
  for (const entry of bypassList) {
    if (matchesBypassEntry(host, entry, url)) {
      return entry;
    }
  }
  return null;
}

export function matchesRule(rule, url, rawHost) {
  if (!rule || rule.enabled === false) return false;
  const host = stripHostBrackets(rawHost).replace(/\.$/, '');
  const pattern = String(rule.pattern ?? '').trim();
  if (!pattern || !host) return false;

  const target = url && URL.canParse(url) ? pacUrl(url) : url;
  return firstRuleIndex(compileRules([rule]), target, host) === 0;
}

export function resolveProxyForRule(state, rule) {
  const proxies = state.proxies || [];
  if (rule?.proxyId) {
    const specific = proxies.find((p) => p.id === rule.proxyId);
    if (specific) return specific;
  }
  if (state.activeProxyId) {
    const active = proxies.find((p) => p.id === state.activeProxyId);
    if (active) return active;
  }
  return proxies[0] || null;
}

export function formatProxyDirective(proxy) {
  if (!proxy) return 'DIRECT';
  const host = proxy.host.includes(':') && !proxy.host.startsWith('[')
    ? `[${proxy.host}]`
    : proxy.host;
  switch (proxy.scheme) {
    case 'https':
      return `HTTPS ${host}:${proxy.port}`;
    case 'socks5':
      return `SOCKS5 ${host}:${proxy.port}`;
    case 'socks4':
      return `SOCKS ${host}:${proxy.port}`;
    case 'http':
    default:
      return `PROXY ${host}:${proxy.port}`;
  }
}

export function evaluateUrl(state, url, observedPathMatch) {
  const info = parseUrlInfo(url);
  if (!info.manageable) {
    return {
      ...info,
      mode: state.mode,
      route: 'direct',
      proxy: null,
      reason: 'unmanageable_url',
      matchedRule: null,
      matchedBypass: null,
      pacReturn: 'DIRECT',
    };
  }

  if (state.mode === MODES.DIRECT) {
    return {
      ...info,
      mode: state.mode,
      route: 'direct',
      proxy: null,
      reason: 'mode_direct',
      matchedRule: null,
      matchedBypass: null,
      pacReturn: 'DIRECT',
    };
  }

  if (state.mode === MODES.SYSTEM) {
    return {
      ...info,
      mode: state.mode,
      route: 'system',
      proxy: null,
      reason: 'mode_system',
      matchedRule: null,
      matchedBypass: null,
      pacReturn: 'DIRECT',
    };
  }

  const target = pacUrl(info.url);
  const implicit = implicitBypass(info.host, isWindows);
  const bypassMatch = implicit ? null : matchesBypassList(info.host, state.bypassList, target);
  if (implicit || bypassMatch) {
    return {
      ...info,
      mode: state.mode,
      route: 'direct',
      proxy: null,
      reason: implicit ? 'implicit_bypass' : 'bypass_list',
      matchedRule: null,
      matchedBypass: bypassMatch,
      pacReturn: 'DIRECT',
    };
  }

  if (state.mode === MODES.GLOBAL) {
    const proxy = resolveProxyForRule(state, null);
    if (!proxy) {
      return {
        ...info,
        mode: state.mode,
        route: 'direct',
        proxy: null,
        reason: 'no_proxy_configured',
        matchedRule: null,
        matchedBypass: null,
        pacReturn: 'DIRECT',
      };
    }
    return {
      ...info,
      mode: state.mode,
      route: 'proxy',
      proxy,
      reason: 'mode_global',
      matchedRule: null,
      matchedBypass: null,
      pacReturn: formatProxyDirective(proxy),
    };
  }

  // Auto Switch (rule-based) mode
  const rules = routingRules(state);
  const position = firstRuleIndex(ruleIndex(rules), target, info.host, observedPathMatch);
  if (position === null) return { ...info, route: 'unknown', reason: 'path_rules_changed' };
  const rule = rules[position];
  if (rule) {
    if (rule.action === RULE_ACTIONS.DIRECT) {
      return {
        ...info,
        mode: state.mode,
        route: 'direct',
        proxy: null,
        reason: 'rule_match',
        matchedRule: rule,
        matchedBypass: null,
        pacReturn: 'DIRECT',
      };
    }
    const proxy = resolveProxyForRule(state, rule);
    if (!proxy) {
      return {
        ...info,
        mode: state.mode,
        route: 'direct',
        proxy: null,
        reason: 'no_proxy_configured',
        matchedRule: rule,
        matchedBypass: null,
        pacReturn: 'DIRECT',
      };
    }
    return {
      ...info,
      mode: state.mode,
      route: 'proxy',
      proxy,
      reason: 'rule_match',
      matchedRule: rule,
      matchedBypass: null,
      pacReturn: formatProxyDirective(proxy),
    };
  }

  // Fallback to autoDefaultAction
  if (state.autoDefaultAction === RULE_ACTIONS.PROXY) {
    const proxy = resolveProxyForRule(state, null);
    if (proxy) {
      return {
        ...info,
        mode: state.mode,
        route: 'proxy',
        proxy,
        reason: 'auto_default',
        matchedRule: null,
        matchedBypass: null,
        pacReturn: formatProxyDirective(proxy),
      };
    }
  }

  return {
    ...info,
    mode: state.mode,
    route: 'direct',
    proxy: null,
    reason: state.autoDefaultAction === RULE_ACTIONS.PROXY ? 'no_proxy_configured' : 'auto_default',
    matchedRule: null,
    matchedBypass: null,
    pacReturn: 'DIRECT',
  };
}

export function findExactTargetRule(rules, targetHost, matchType) {
  const normalized = normalizePattern(targetHost, matchType);
  return (rules || []).find(
    (r) => r.type === matchType && normalizePattern(r.pattern, r.type) === normalized
  ) || null;
}

export function isSiteBypass(entry, pattern, matchType) {
  if (matchType === RULE_TYPES.EXACT) return entry === pattern;
  return entry === `*.${pattern}` || entry === `.${pattern}` || (!matchType && entry === pattern);
}

export function upsertSiteRule(state, { targetHost, matchType = RULE_TYPES.DOMAIN, action, proxyId = null }) {
  const pattern = normalizePattern(targetHost, matchType);
  if (!pattern) return { state, changed: false, switchedMode: false };
  if (state.mode === MODES.DIRECT && action === RULE_ACTIONS.DIRECT) {
    return { state, changed: false, switchedMode: false };
  }
  if (action === RULE_ACTIONS.PROXY && implicitBypass(pattern, isWindows)) {
    return { state, changed: false, conflict: 'Chrome 内置直连' };
  }

  // In GLOBAL mode, handle direct/proxy via bypassList so user intent works seamlessly
  if (state.mode === MODES.GLOBAL) {
    const bypassEntry = matchType === RULE_TYPES.DOMAIN ? `*.${pattern}` : pattern;
    const currentBypass = [...(state.bypassList || [])];

    if (action === RULE_ACTIONS.DIRECT) {
      const exists = currentBypass.some((b) => isSiteBypass(b.toLowerCase(), pattern, matchType));
      const nextBypass = exists ? currentBypass : [...currentBypass, bypassEntry];
      return {
        state: { ...state, bypassList: nextBypass },
        changed: !exists,
        switchedMode: false,
      };
    }

    // Action PROXY in global mode: remove matching bypass entries
    const nextBypass = currentBypass.filter((b) => !isSiteBypass(b.toLowerCase(), pattern, matchType));
    const conflict = matchesBypassList(pattern, nextBypass);
    if (conflict) return { state, changed: false, conflict };
    return {
      state: { ...state, bypassList: nextBypass },
      changed: nextBypass.length !== currentBypass.length,
      switchedMode: false,
    };
  }

  let nextMode = state.mode;
  let switchedMode = false;
  if (state.mode === MODES.DIRECT || state.mode === MODES.SYSTEM) {
    nextMode = MODES.AUTO;
    switchedMode = true;
  }

  const rules = [...(state.rules || [])];
  const existingIdx = rules.findIndex(
    (r) => r.type === matchType && normalizePattern(r.pattern, r.type) === pattern
  );

  if (existingIdx !== -1) {
    const group = rules[existingIdx].group;
    if (group && state.pausedGroups?.includes(group)) {
      return { state, changed: false, paused: group };
    }
    const updated = {
      ...rules[existingIdx],
      action,
      proxyId: action === RULE_ACTIONS.PROXY ? proxyId : null,
      enabled: true,
    };
    rules.splice(existingIdx, 1);
    rules.unshift(updated);
  } else {
    rules.unshift({
      id: generateId('rule'),
      pattern,
      type: matchType,
      action,
      proxyId: action === RULE_ACTIONS.PROXY ? proxyId : null,
      enabled: true,
      note: '快捷添加',
      createdAt: Date.now(),
    });
  }

  // If user explicitly requests proxy for a host that was in bypassList, don't silently drop local/RFC1918,
  // only remove exact custom host bypass if present.
  let nextBypass = state.bypassList || [];
  if (action === RULE_ACTIONS.PROXY) {
    nextBypass = nextBypass.filter((b) => !isSiteBypass(b.toLowerCase(), pattern, matchType));
    const conflict = matchesBypassList(pattern, nextBypass);
    if (conflict) return { state, changed: false, conflict };
  }

  return {
    state: {
      ...state,
      mode: nextMode,
      autoDefaultAction: switchedMode ? RULE_ACTIONS.DIRECT : state.autoDefaultAction,
      rules,
      bypassList: nextBypass,
    },
    changed: true,
    switchedMode,
  };
}

export function removeSiteRule(state, targetHost, matchType = null) {
  const normalized = stripHostBrackets(targetHost).replace(/\.$/, '');
  if (!normalized) return { state, changed: false };

  if (state.mode === MODES.GLOBAL) {
    const prev = state.bypassList || [];
    const nextBypass = prev.filter((b) => !isSiteBypass(b.toLowerCase(), normalized, matchType));
    return {
      state: { ...state, bypassList: nextBypass },
      changed: nextBypass.length !== prev.length,
    };
  }

  const prevRules = state.rules || [];
  const nextRules = prevRules.filter((r) => {
    if (matchType && r.type !== matchType) return true;
    if (r.type !== RULE_TYPES.DOMAIN && r.type !== RULE_TYPES.EXACT) return true;
    return normalizePattern(r.pattern, r.type) !== normalized;
  });

  return {
    state: { ...state, rules: nextRules },
    changed: nextRules.length !== prevRules.length,
  };
}
