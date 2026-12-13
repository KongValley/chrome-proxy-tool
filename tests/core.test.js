import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import {
  MODES,
  RULE_ACTIONS,
  RULE_TYPES,
  createDefaultState,
  normalizeState,
} from '../src/core/defaults.js';
import {
  getBaseDomain,
  normalizePattern,
  parseBatchLines,
  parseUrlInfo,
  validateProxy,
  validateRule,
} from '../src/core/domain.js';
import {
  evaluateUrl,
  isIpv4InCidr,
  matchesBypassList,
  removeSiteRule,
  upsertSiteRule,
} from '../src/core/matcher.js';
import { buildChromeProxyConfig, generatePacScript } from '../src/core/pac.js';

function runPac(state, url) {
  const script = generatePacScript(state);
  const sandbox = {};
  vm.runInNewContext(script, sandbox);
  const parsed = new URL(url);
  return sandbox.FindProxyForURL(parsed.href, parsed.hostname);
}

test('domain extraction handles standard domains, multi-part TLDs, IPs, and localhost', () => {
  assert.equal(getBaseDomain('gist.github.com'), 'github.com');
  assert.equal(getBaseDomain('a.b.c.example.org'), 'example.org');
  assert.equal(getBaseDomain('news.bbc.co.uk'), 'bbc.co.uk');
  assert.equal(getBaseDomain('mail.tsinghua.edu.cn'), 'tsinghua.edu.cn');
  assert.equal(getBaseDomain('192.168.1.10'), '192.168.1.10');
  assert.equal(getBaseDomain('[::1]'), '::1');
  assert.equal(getBaseDomain('localhost'), 'localhost');

  const subInfo = parseUrlInfo('https://api.github.com/repos');
  assert.equal(subInfo.manageable, true);
  assert.equal(subInfo.host, 'api.github.com');
  assert.equal(subInfo.baseDomain, 'github.com');
  assert.equal(subInfo.canSplitSubdomain, true);

  const chromeUrl = parseUrlInfo('chrome://extensions/');
  assert.equal(chromeUrl.manageable, false);
});

test('pattern normalization and rule/proxy validation', () => {
  assert.equal(normalizePattern('https://docs.github.com/en/get-started', RULE_TYPES.DOMAIN), 'docs.github.com');
  assert.equal(normalizePattern('*.Example.COM:8080/path', RULE_TYPES.DOMAIN), 'example.com');
  assert.equal(normalizePattern('*://*.google.com/*', RULE_TYPES.WILDCARD), '*://*.google.com/*');

  assert.equal(validateRule({ type: RULE_TYPES.DOMAIN, pattern: 'github.com', action: RULE_ACTIONS.PROXY }).valid, true);
  assert.equal(validateRule({ type: RULE_TYPES.DOMAIN, pattern: '*.github.com', action: RULE_ACTIONS.PROXY }).valid, false);
  assert.equal(validateRule({ type: RULE_TYPES.REGEX, pattern: '[unclosed', action: RULE_ACTIONS.PROXY }).valid, false);
  assert.equal(validateRule({ type: RULE_TYPES.REGEX, pattern: '^https://.*\\.dev/', action: RULE_ACTIONS.PROXY }).valid, true);

  assert.equal(validateProxy({ name: 'Local', scheme: 'socks5', host: '127.0.0.1', port: 1080 }).valid, true);
  assert.equal(validateProxy({ name: 'BadPort', scheme: 'http', host: '127.0.0.1', port: 70000 }).valid, false);
  assert.equal(validateProxy({ name: 'BadHost', scheme: 'http', host: '127.0.0.1;evil', port: 7890 }).valid, false);
});

test('batch parser supports domains, wildcards, AutoProxy syntax, regex, URLs, and comments', () => {
  const input = `
    # comment line
    ! gfwlist comment
    github.com
    *.openai.com
    ||wikipedia.org
    @@||cn.bing.com
    https://developer.mozilla.org/en-US/
    /https:\\/\\/api\\.special\\.test\\/.*/
    github.com
  `;
  const parsed = parseBatchLines(input, RULE_ACTIONS.PROXY, 'p1');
  assert.equal(parsed.length, 6);
  assert.deepEqual(
    parsed.map((r) => [r.type, r.pattern, r.action, r.proxyId]),
    [
      [RULE_TYPES.DOMAIN, 'github.com', RULE_ACTIONS.PROXY, 'p1'],
      [RULE_TYPES.DOMAIN, 'openai.com', RULE_ACTIONS.PROXY, 'p1'],
      [RULE_TYPES.DOMAIN, 'wikipedia.org', RULE_ACTIONS.PROXY, 'p1'],
      [RULE_TYPES.DOMAIN, 'cn.bing.com', RULE_ACTIONS.DIRECT, null],
      [RULE_TYPES.DOMAIN, 'developer.mozilla.org', RULE_ACTIONS.PROXY, 'p1'],
      [RULE_TYPES.REGEX, 'https:\\/\\/api\\.special\\.test\\/.*', RULE_ACTIONS.PROXY, 'p1'],
    ]
  );
});

test('CIDR and bypass list matching work accurately', () => {
  assert.equal(isIpv4InCidr('192.168.12.5', '192.168.0.0/16'), true);
  assert.equal(isIpv4InCidr('192.169.0.1', '192.168.0.0/16'), false);
  assert.equal(isIpv4InCidr('10.255.0.1', '10.0.0.0/8'), true);
  assert.equal(isIpv4InCidr('172.20.1.1', '172.16.0.0/12'), true);
  assert.equal(isIpv4InCidr('172.32.1.1', '172.16.0.0/12'), false);

  const bypass = ['localhost', '127.0.0.1', '::1', '<local>', '*.corp.local', '192.168.0.0/16'];
  assert.equal(matchesBypassList('localhost', bypass), 'localhost');
  assert.equal(matchesBypassList('intranet', bypass), '<local>');
  assert.equal(matchesBypassList('git.corp.local', bypass), '*.corp.local');
  assert.equal(matchesBypassList('192.168.50.2', bypass), '192.168.0.0/16');
  assert.equal(matchesBypassList('github.com', bypass), null);
});

test('evaluateUrl and generated PAC script produce identical results across all rule types and priorities', () => {
  const base = createDefaultState();
  const state = normalizeState({
    ...base,
    mode: MODES.AUTO,
    autoDefaultAction: RULE_ACTIONS.DIRECT,
    activeProxyId: 'p_http',
    proxies: [
      { id: 'p_http', name: 'HTTP Local', scheme: 'http', host: '127.0.0.1', port: 7890 },
      { id: 'p_socks', name: 'SOCKS5 HK', scheme: 'socks5', host: '127.0.0.1', port: 1080 },
      { id: 'p_https', name: 'HTTPS Edge', scheme: 'https', host: 'proxy.example.net', port: 443 },
    ],
    rules: [
      // Exact direct exception placed BEFORE broader domain rule
      { id: 'r1', type: RULE_TYPES.EXACT, pattern: 'direct.github.com', action: RULE_ACTIONS.DIRECT, enabled: true },
      // Domain rule using default proxy
      { id: 'r2', type: RULE_TYPES.DOMAIN, pattern: 'github.com', action: RULE_ACTIONS.PROXY, proxyId: null, enabled: true },
      // Disabled rule should be skipped
      { id: 'r3', type: RULE_TYPES.DOMAIN, pattern: 'disabled.com', action: RULE_ACTIONS.PROXY, enabled: false },
      // Wildcard URL path rule using specific SOCKS5 proxy
      { id: 'r4', type: RULE_TYPES.WILDCARD, pattern: '*://*.example.com/secret/*', action: RULE_ACTIONS.PROXY, proxyId: 'p_socks', enabled: true },
      // Regex rule using HTTPS proxy
      { id: 'r5', type: RULE_TYPES.REGEX, pattern: '^https://media\\d+\\.cdn\\.org/', action: RULE_ACTIONS.PROXY, proxyId: 'p_https', enabled: true },
      // Malformed regex should not crash PAC script
      { id: 'r6', type: RULE_TYPES.REGEX, pattern: '[bad-regex', action: RULE_ACTIONS.PROXY, enabled: true },
    ],
  });

  const cases = [
    ['https://direct.github.com/login', 'DIRECT'],
    ['https://github.com/openai', 'PROXY 127.0.0.1:7890'],
    ['https://api.github.com/v3', 'PROXY 127.0.0.1:7890'],
    ['https://notgithub.com/', 'DIRECT'],
    ['https://disabled.com/page', 'DIRECT'],
    ['https://app.example.com/secret/token', 'SOCKS5 127.0.0.1:1080'],
    ['https://app.example.com/public/info', 'DIRECT'],
    ['https://media42.cdn.org/video.mp4', 'HTTPS proxy.example.net:443'],
    ['http://192.168.1.50:8080/admin', 'DIRECT'],
    ['http://localhost:3000/', 'DIRECT'],
    ['http://intranet/dashboard', 'DIRECT'],
    ['https://baidu.com/', 'DIRECT'],
  ];

  for (const [url, expectedPac] of cases) {
    const evaluated = evaluateUrl(state, url);
    const pacOut = runPac(state, url);
    assert.equal(evaluated.pacReturn, expectedPac, `evaluateUrl mismatch for ${url}`);
    assert.equal(pacOut, expectedPac, `PAC script mismatch for ${url}`);
  }
});

test('Auto Switch blacklist mode (default proxy) routes unlisted sites via proxy and respects direct rules', () => {
  const state = normalizeState({
    ...createDefaultState(),
    mode: MODES.AUTO,
    autoDefaultAction: RULE_ACTIONS.PROXY,
    rules: [
      { id: 'r_cn', type: RULE_TYPES.DOMAIN, pattern: 'baidu.com', action: RULE_ACTIONS.DIRECT, enabled: true },
    ],
  });

  assert.equal(evaluateUrl(state, 'https://www.baidu.com/').pacReturn, 'DIRECT');
  assert.equal(runPac(state, 'https://www.baidu.com/'), 'DIRECT');
  assert.equal(evaluateUrl(state, 'https://example.org/').pacReturn, 'PROXY 127.0.0.1:7890');
  assert.equal(runPac(state, 'https://example.org/'), 'PROXY 127.0.0.1:7890');
});

test('upsertSiteRule and removeSiteRule handle mode transitions and global bypass cleanly', () => {
  // Starting from DIRECT mode -> clicking "proxy" switches to AUTO mode and adds rule
  const directState = { ...createDefaultState(), mode: MODES.DIRECT };
  const res1 = upsertSiteRule(directState, {
    targetHost: 'github.com',
    matchType: RULE_TYPES.DOMAIN,
    action: RULE_ACTIONS.PROXY,
  });
  assert.equal(res1.switchedMode, true);
  assert.equal(res1.state.mode, MODES.AUTO);
  assert.equal(evaluateUrl(res1.state, 'https://gist.github.com/').route, 'proxy');

  // Removing site rule returns site to default policy (direct)
  const res2 = removeSiteRule(res1.state, 'github.com', RULE_TYPES.DOMAIN);
  assert.equal(res2.changed, true);
  assert.equal(evaluateUrl(res2.state, 'https://gist.github.com/').route, 'direct');

  // In GLOBAL mode -> setting direct adds bypass entry; removing restores proxy
  const globalState = { ...createDefaultState(), mode: MODES.GLOBAL };
  const g1 = upsertSiteRule(globalState, {
    targetHost: 'corp.example.com',
    matchType: RULE_TYPES.DOMAIN,
    action: RULE_ACTIONS.DIRECT,
  });
  assert.equal(evaluateUrl(g1.state, 'https://a.corp.example.com/').route, 'direct');
  const g2 = removeSiteRule(g1.state, 'corp.example.com');
  assert.equal(evaluateUrl(g2.state, 'https://a.corp.example.com/').route, 'proxy');
});

test('buildChromeProxyConfig produces valid Chrome proxy.settings configs for every mode', () => {
  const base = createDefaultState();

  assert.deepEqual(buildChromeProxyConfig({ ...base, mode: MODES.DIRECT }), { mode: 'direct' });
  assert.deepEqual(buildChromeProxyConfig({ ...base, mode: MODES.SYSTEM }), { mode: 'system' });

  const globalCfg = buildChromeProxyConfig({ ...base, mode: MODES.GLOBAL });
  assert.equal(globalCfg.mode, 'fixed_servers');
  assert.deepEqual(globalCfg.rules.singleProxy, {
    scheme: 'http',
    host: '127.0.0.1',
    port: 7890,
  });
  assert.ok(Array.isArray(globalCfg.rules.bypassList));

  const autoCfg = buildChromeProxyConfig({ ...base, mode: MODES.AUTO });
  assert.equal(autoCfg.mode, 'pac_script');
  assert.equal(typeof autoCfg.pacScript.data, 'string');
  assert.ok(autoCfg.pacScript.data.includes('function FindProxyForURL'));
});

test('manifest.json is valid and every referenced file exists', () => {
  const root = process.cwd();
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);

  const filesToCheck = [
    manifest.background.service_worker,
    manifest.action.default_popup,
    manifest.options_ui.page,
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon),
  ];

  for (const rel of filesToCheck) {
    assert.equal(fs.existsSync(path.join(root, rel)), true, `Missing referenced file: ${rel}`);
  }
});

test('all DOM element IDs referenced by popup.js and options.js exist in their HTML files', () => {
  const root = process.cwd();
  const pairs = [
    ['src/popup/popup.html', 'src/popup/popup.js'],
    ['src/options/options.html', 'src/options/options.js'],
  ];

  for (const [htmlPath, jsPath] of pairs) {
    const html = fs.readFileSync(path.join(root, htmlPath), 'utf8');
    const js = fs.readFileSync(path.join(root, jsPath), 'utf8');
    const htmlIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
    const jsIds = [...js.matchAll(/(?:getElementById|\$)\('([^']+)'\)/g)].map((m) => m[1]);
    assert.ok(jsIds.length > 0, `Expected DOM ID lookups in ${jsPath}`);
    const missing = jsIds.filter((id) => !htmlIds.has(id));
    assert.deepEqual(missing, [], `Missing DOM IDs in ${htmlPath}: ${missing.join(', ')}`);
  }
});
