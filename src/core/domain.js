import { RULE_ACTIONS, RULE_TYPES, PROXY_SCHEMES } from './defaults.js';

const MULTI_PART_TLDS = new Set([
  'co.uk', 'org.uk', 'gov.uk', 'ac.uk', 'me.uk', 'net.uk',
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
  'com.hk', 'org.hk', 'net.hk', 'gov.hk', 'edu.hk',
  'com.tw', 'org.tw', 'net.tw', 'gov.tw', 'edu.tw',
  'co.jp', 'ne.jp', 'or.jp', 'go.jp', 'ac.jp', 'ed.jp',
  'co.kr', 'or.kr', 'go.kr', 'ac.kr', 'ne.kr',
  'com.au', 'net.au', 'org.au', 'gov.au', 'edu.au',
  'com.sg', 'org.sg', 'net.sg', 'gov.sg', 'edu.sg',
  'com.my', 'org.my', 'net.my', 'gov.my', 'edu.my',
  'com.br', 'org.br', 'net.br', 'gov.br', 'edu.br',
  'co.in', 'org.in', 'net.in', 'gov.in', 'ac.in',
  'co.nz', 'org.nz', 'net.nz', 'govt.nz', 'ac.nz',
  'com.mx', 'org.mx', 'gob.mx', 'edu.mx',
  'co.za', 'org.za', 'gov.za', 'ac.za',
  'com.tr', 'org.tr', 'gov.tr', 'edu.tr',
  'com.ru', 'org.ru', 'net.ru',
  'eu.org', 'github.io', 'pages.dev', 'vercel.app', 'netlify.app',
]);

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
  const host = stripHostBrackets(rawHost).replace(/\.$/, '');
  if (!host) return '';
  if (isIpv4(host) || isIpv6(host) || !host.includes('.')) {
    return host;
  }

  const parts = host.split('.').filter(Boolean);
  if (parts.length <= 2) return host;

  const lastTwo = parts.slice(-2).join('.');
  if (MULTI_PART_TLDS.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

export function parseUrlInfo(urlString) {
  if (!urlString || typeof urlString !== 'string') {
    return { manageable: false, url: '', protocol: '', host: '', baseDomain: '', isIp: false, isLocal: false, canSplitSubdomain: false };
  }

  try {
    const parsed = new URL(urlString);
    const manageable = MANAGEABLE_PROTOCOLS.has(parsed.protocol);
    const host = stripHostBrackets(parsed.hostname);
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

export function normalizePattern(rawPattern, type) {
  let pattern = String(rawPattern ?? '').trim();
  if (!pattern) return '';

  if (type === RULE_TYPES.DOMAIN || type === RULE_TYPES.EXACT) {
    // Allow users to paste full URLs like https://github.com/user/repo
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(pattern)) {
      try {
        pattern = new URL(pattern).hostname;
      } catch {
        // Keep cleaned text
      }
    } else {
      // Strip path/query/port if pasted as host/path or host:port
      pattern = pattern.replace(/^(\*\.|\.+)/, '');
      const slashIdx = pattern.indexOf('/');
      if (slashIdx !== -1) pattern = pattern.slice(0, slashIdx);
      if (!pattern.startsWith('[')) {
        const colonIdx = pattern.indexOf(':');
        if (colonIdx !== -1 && /^\d+$/.test(pattern.slice(colonIdx + 1))) {
          pattern = pattern.slice(0, colonIdx);
        }
      }
    }
    return stripHostBrackets(pattern).replace(/\.$/, '');
  }

  return pattern;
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
  if (/[\s;'"\\]/.test(host)) return { valid: false, error: '代理地址包含非法字符' };
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { valid: false, error: '端口必须是 1 到 65535 之间的整数' };
  }
  return { valid: true };
}

export function parseBatchLines(text, defaultAction = RULE_ACTIONS.PROXY, proxyId = null) {
  const lines = String(text ?? '').split(/\r?\n/);
  const parsed = [];
  const seen = new Set();

  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('!') || line.startsWith('//') || line.startsWith('[')) {
      continue;
    }

    let action = defaultAction;
    if (line.startsWith('@@')) {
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
      pattern = normalizePattern(line.slice(2), RULE_TYPES.DOMAIN);
    } else if (line.startsWith('|')) {
      type = RULE_TYPES.WILDCARD;
      pattern = `${line.slice(1)}*`;
    } else if (line.includes('*') || line.includes('?')) {
      if (/^\*\.[a-zA-Z0-9.-]+$/.test(line) && !line.slice(2).includes('*')) {
        type = RULE_TYPES.DOMAIN;
        pattern = normalizePattern(line.slice(2), RULE_TYPES.DOMAIN);
      } else {
        type = RULE_TYPES.WILDCARD;
        pattern = line;
      }
    } else {
      type = RULE_TYPES.DOMAIN;
      pattern = normalizePattern(line, RULE_TYPES.DOMAIN);
    }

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
    parsed.push(candidate);
  }

  return parsed;
}
