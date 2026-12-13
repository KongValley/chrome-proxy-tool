import { MODES, RULE_ACTIONS, RULE_TYPES, generateId } from './defaults.js';
import { isIpv4, normalizePattern, parseUrlInfo, stripHostBrackets } from './domain.js';

export function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

export function isIpv4InCidr(host, cidr) {
  if (!isIpv4(host)) return false;
  const [net, bitsStr] = cidr.split('/');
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

export function matchesBypassEntry(rawHost, rawEntry) {
  const host = stripHostBrackets(rawHost).replace(/\.$/, '');
  const entry = String(rawEntry ?? '').trim().toLowerCase();
  if (!host || !entry) return false;

  if (entry === '<local>') {
    return !host.includes('.') && !host.includes(':');
  }

  const cleanEntry = stripHostBrackets(entry);
  if (cleanEntry.includes('/')) {
    return isIpv4InCidr(host, cleanEntry);
  }

  if (cleanEntry.startsWith('*.')) {
    const base = cleanEntry.slice(2);
    return host === base || host.endsWith('.' + base);
  }

  if (cleanEntry.startsWith('.')) {
    const base = cleanEntry.slice(1);
    return host === base || host.endsWith('.' + base);
  }

  if (cleanEntry.includes('*') || cleanEntry.includes('?')) {
    return wildcardToRegExp(cleanEntry).test(host);
  }

  return host === cleanEntry;
}

export function matchesBypassList(host, bypassList) {
  if (!Array.isArray(bypassList) || !host) return null;
  for (const entry of bypassList) {
    if (matchesBypassEntry(host, entry)) {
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

  switch (rule.type) {
    case RULE_TYPES.DOMAIN: {
      const p = stripHostBrackets(pattern).replace(/^\.+|\.+$/g, '');
      return host === p || host.endsWith('.' + p);
    }
    case RULE_TYPES.EXACT: {
      const p = stripHostBrackets(pattern).replace(/\.$/, '');
      return host === p;
    }
    case RULE_TYPES.WILDCARD: {
      const target = pattern.includes('://') || pattern.includes('/') ? url : host;
      return wildcardToRegExp(pattern).test(target);
    }
    case RULE_TYPES.REGEX: {
      try {
        const re = new RegExp(pattern, 'i');
        return re.test(url) || re.test(host);
      } catch {
        return false;
      }
    }
    default:
      return false;
  }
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

export function evaluateUrl(state, url) {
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

  const bypassMatch = matchesBypassList(info.host, state.bypassList);
  if (bypassMatch) {
    return {
      ...info,
      mode: state.mode,
      route: 'direct',
      proxy: null,
      reason: 'bypass_list',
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
  for (const rule of state.rules || []) {
    if (matchesRule(rule, info.url, info.host)) {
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
    reason: 'auto_default',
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

export function upsertSiteRule(state, { targetHost, matchType = RULE_TYPES.DOMAIN, action, proxyId = null }) {
  const pattern = normalizePattern(targetHost, matchType);
  if (!pattern) return { state, changed: false, switchedMode: false };

  // In GLOBAL mode, handle direct/proxy via bypassList so user intent works seamlessly
  if (state.mode === MODES.GLOBAL) {
    const bypassEntry = matchType === RULE_TYPES.DOMAIN ? `*.${pattern}` : pattern;
    const altEntry = pattern;
    const currentBypass = [...(state.bypassList || [])];

    if (action === RULE_ACTIONS.DIRECT) {
      const exists = currentBypass.some((b) => b.toLowerCase() === bypassEntry || b.toLowerCase() === altEntry);
      const nextBypass = exists ? currentBypass : [...currentBypass, bypassEntry];
      return {
        state: { ...state, bypassList: nextBypass },
        changed: !exists,
        switchedMode: false,
      };
    }

    // Action PROXY in global mode: remove matching bypass entries
    const nextBypass = currentBypass.filter((b) => !matchesBypassEntry(pattern, b));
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
    nextBypass = nextBypass.filter((b) => {
      const lower = b.toLowerCase();
      return lower !== pattern && lower !== `*.${pattern}` && lower !== `.${pattern}`;
    });
  }

  return {
    state: {
      ...state,
      mode: nextMode,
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
    const nextBypass = prev.filter((b) => {
      const lower = b.toLowerCase();
      return lower !== normalized && lower !== `*.${normalized}` && lower !== `.${normalized}`;
    });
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
