export function canonicalHost(value) {
  const host = String(value ?? '').trim().toLowerCase().replace(/\.$/, '');
  if (!host || /[\s\\/@?#;'"%]/.test(host)) return '';
  try {
    const address = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    const parsed = new URL(`http://${address}`);
    if (parsed.port || address.includes(']:') || parsed.hostname.includes('..')) return '';
    return parsed.hostname.replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
}

export function parseBypass(value) {
  const entry = String(value ?? '').trim().toLowerCase();
  if (entry === '<local>') return { host: entry };
  const scheme = entry.match(/^(?:https?|wss?|ftp):\/\//)?.[0] || '';
  const address = entry.slice(scheme.length);
  if (address.includes('/')) {
    const [ip, bits, ...rest] = address.split('/');
    const host = canonicalHost(ip);
    const ipv6 = host.includes(':');
    if (rest.length || !/^\d{1,3}$/.test(bits) || Number(bits) > (ipv6 ? 128 : 32)) return null;
    if (!ipv6 && (!/^\d+(\.\d+){3}$/.test(ip) || host !== ip)) return null;
    return { scheme, host, bits: Number(bits) };
  }
  const parts = address.match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/);
  const port = parts?.[2] ? Number(parts[2]) : null;
  if (port !== null && (port < 1 || port > 65535)) return null;
  const name = parts?.[1] ?? address;
  const prefix = name.match(/^\*?\./)?.[0] || '';
  const rawHost = name.slice(prefix.length);
  const host = rawHost.includes('?')
    ? (/^[a-z0-9.*?_-]+$/.test(rawHost) ? rawHost : '')
    : canonicalHost(rawHost);
  if (!host || host.includes(',') || (prefix && host.includes(':'))) return null;
  return { scheme, prefix, host, port };
}

export function formatBypass(rule, native = false) {
  const { scheme, prefix, host, port, bits } = rule;
  if (host === '<local>') return host;
  if (bits !== undefined) return `${scheme}${host}/${bits}`;
  const address = host.includes(':') && (native || scheme || port) ? `[${host}]` : host;
  return scheme + prefix + address + (port ? `:${port}` : '');
}

export function normalizeBypass(value) {
  const rule = parseBypass(value);
  return rule ? formatBypass(rule) : '';
}

export function normalizePattern(rawPattern, type) {
  let pattern = String(rawPattern ?? '').trim();
  if (!pattern) return '';

  if (type === 'domain' || type === 'exact') {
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
      pattern = pattern.split(/[/?#]/, 1)[0];
      if (/^(\[[^\]]+\]|[^:]+):\d+$/.test(pattern)) pattern = pattern.replace(/:\d+$/, '');
    }
    return canonicalHost(pattern);
  }
  if (type === 'wildcard') {
    return pattern.replace(/^((?:[^/]+:\/\/)?)([^/:]+)/, (_, scheme, host) =>
      scheme + host.split('.').map(label => /[^\x00-\x7f]/.test(label) ? canonicalHost(label) || label : label).join('.'));
  }

  return pattern;
}
