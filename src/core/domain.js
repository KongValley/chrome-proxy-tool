import { RULE_ACTIONS, RULE_TYPES, PROXY_SCHEMES } from './defaults.js';
import { canonicalHost, normalizePattern } from './hosts.js';
import { publicSuffixes } from './public-suffixes.js';

export { normalizePattern };

const MANAGEABLE_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:', 'ftp:']);

export function isIpv4(host) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;
  return host.split('.').every((part) => {
    const n = Number(part);
    return n >= 0 && n <= 255;
  });
}

export function isIpv6(host) {
  const clean = host.replace(/^\[|\]$/g, '');
  return clean.includes(':');
}

export function stripHostBrackets(host) {
  return String(host ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
}

export function getBaseDomain(rawHost) {
  const host = canonicalHost(rawHost);
  if (!host) return '';
  if (isIpv4(host) || isIpv6(host) || !host.includes('.')) {
    return host;
  }

  const parts = host.split('.').filter(Boolean);
  if (parts.length <= 2) return host;

  // Longest matching PSL rule wins, except for explicit exceptions.
  for (let i = 0; i < parts.length - 1; i++) {
    const suffix = parts.slice(i).join('.');
    if (publicSuffixes.has('!' + suffix)) return suffix;
    if (publicSuffixes.has(suffix) || publicSuffixes.has('*.' + parts.slice(i + 1).join('.'))) {
      return parts.slice(Math.max(0, i - 1)).join('.');
    }
  }
  return parts.slice(-2).join('.');
}

// Chrome removes credentials and fragments, and strips secure URL paths for PAC.
export function pacUrl(url) {
  const parsed = new URL(url);
  parsed.username = '';
  parsed.password = '';
  parsed.hash = '';
  if (parsed.protocol === 'https:' || parsed.protocol === 'wss:') {
    parsed.pathname = '/';
    parsed.search = '';
  }
  return parsed.href;
}

export function parseUrlInfo(urlString) {
  if (!urlString || typeof urlString !== 'string') {
    return { manageable: false, url: '', protocol: '', host: '', baseDomain: '', isIp: false, isLocal: false, canSplitSubdomain: false };
  }

  try {
    const parsed = new URL(urlString);
    const manageable = MANAGEABLE_PROTOCOLS.has(parsed.protocol);
    const host = stripHostBrackets(parsed.hostname).replace(/\.$/, '');
    if (!manageable || !host) {
      return {
        manageable: false,
        url: urlString,
        protocol: parsed.protocol,
        host,
        baseDomain: '',
        isIp: false,
        isLocal: false,
        canSplitSubdomain: false,
      };
    }

    const ip = isIpv4(host) || isIpv6(host);
    const baseDomain = getBaseDomain(host);
    const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1' || (!ip && !host.includes('.'));

    return {
      manageable: true,
      url: parsed.href,
      protocol: parsed.protocol,
      host,
      baseDomain,
      isIp: ip,
      isLocal,
      canSplitSubdomain: !ip && baseDomain !== host && Boolean(baseDomain),
    };
  } catch {
    return { manageable: false, url: urlString, protocol: '', host: '', baseDomain: '', isIp: false, isLocal: false, canSplitSubdomain: false };
  }
}

export function validateRule(rule) {
  const type = rule?.type;
  const pattern = String(rule?.pattern ?? '').trim();

  if (!Object.values(RULE_TYPES).includes(type)) {
    return { valid: false, error: '无效的规则匹配类型' };
  }
  if (!pattern) {
    return { valid: false, error: '匹配内容不能为空' };
  }
  if (type === RULE_TYPES.DOMAIN || type === RULE_TYPES.EXACT) {
    if (/\s/.test(pattern)) {
      return { valid: false, error: '域名或主机名不能包含空格' };
    }
    if (pattern.includes('*')) {
      return { valid: false, error: '域名模式无需填写通配符 *，如需通配符请选择“通配符”类型' };
    }
    if (!canonicalHost(pattern)) return { valid: false, error: '请输入有效的域名或 IP 地址' };
  }
  if (type === RULE_TYPES.REGEX) {
    try {
      // eslint-disable-next-line no-new
      new RegExp(pattern, 'i');
    } catch (err) {
      return { valid: false, error: `正则表达式语法错误：${err.message}` };
    }
  }
  if (!Object.values(RULE_ACTIONS).includes(rule?.action)) {
    return { valid: false, error: '无效的规则动作' };
  }
  return { valid: true };
}

export function validateProxy(proxy) {
  const name = String(proxy?.name ?? '').trim();
  const scheme = proxy?.scheme;
  const host = String(proxy?.host ?? '').trim();
  const port = Number(proxy?.port);

  if (!name) return { valid: false, error: '请填写代理名称' };
  if (!PROXY_SCHEMES.includes(scheme)) return { valid: false, error: '不支持的代理协议' };
  if (!host) return { valid: false, error: '请填写代理服务器地址' };
  if (!canonicalHost(host) || host.includes('*')) return { valid: false, error: '请填写有效的代理 IP 或域名，端口单独填写' };
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { valid: false, error: '端口必须是 1 到 65535 之间的整数' };
  }
  return { valid: true };
}

export function parseBatchLines(text, defaultAction = RULE_ACTIONS.PROXY, proxyId = null) {
  const lines = String(text ?? '').split(/\r?\n/);
  const exceptions = [];
  const parsed = [];
  const seen = new Set();

  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('!') || line.startsWith('//') || line.startsWith('[')) {
      continue;
    }

    let action = defaultAction;
    const exception = line.startsWith('@@');
    if (exception) {
      action = RULE_ACTIONS.DIRECT;
      line = line.slice(2).trim();
    }

    let type = RULE_TYPES.DOMAIN;
    let pattern = line;

    if (line.startsWith('/') && line.endsWith('/') && line.length > 2) {
      type = RULE_TYPES.REGEX;
      pattern = line.slice(1, -1);
    } else if (line.startsWith('||')) {
      type = RULE_TYPES.DOMAIN;
      pattern = line.slice(2).replace(/\^$/, '');
    } else if (line.startsWith('|')) {
      type = RULE_TYPES.WILDCARD;
      pattern = `${line.slice(1)}*`;
    } else if (line.includes('*') || line.includes('?')) {
      if (/^\*\.[a-zA-Z0-9.-]+$/.test(line) && !line.slice(2).includes('*')) {
        type = RULE_TYPES.DOMAIN;
        pattern = line.slice(2);
      } else {
        type = RULE_TYPES.WILDCARD;
        pattern = line;
      }
    }

    pattern = normalizePattern(pattern, type);
    if (!pattern) continue;
    const candidate = {
      pattern,
      type,
      action,
      proxyId: action === RULE_ACTIONS.PROXY ? proxyId : null,
      enabled: true,
      note: '批量导入',
    };
    const check = validateRule(candidate);
    if (!check.valid) continue;

    const key = `${type}|${pattern}|${action}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (exception) exceptions.push(candidate);
    else parsed.push(candidate);
  }

  return [...exceptions, ...parsed];
}
