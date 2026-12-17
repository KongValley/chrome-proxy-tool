import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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
  observePath,
  pathRuleVersion,
  removeSiteRule,
  upsertSiteRule,
} from '../src/core/matcher.js';
import { buildChromeProxyConfig, generatePacScript } from '../src/core/pac.js';
import { changeConfig, deletionImpact, editChange, groupMembers, parseConfig, parseRuleImport, planImport } from '../src/core/config.js';
import { auditRules } from '../src/core/audit.js';
import { historyEntry, historySummary, undoEntry } from '../src/core/history.js';
import { parseFeed, planSubscription, preserveLocalEdits } from '../src/core/subscriptions.js';

function runPac(state, url) {
  const script = generatePacScript(state);
  const sandbox = {};
  vm.runInNewContext(script, sandbox);
  const parsed = new URL(url);
  parsed.hash = '';
  parsed.username = '';
  parsed.password = '';
  if (parsed.protocol === 'https:') {
    parsed.pathname = '/';
    parsed.search = '';
  }
  return sandbox.FindProxyForURL(parsed.href, parsed.hostname);
}

test('observed resource paths preserve PAC precedence across regex, host and wildcard rules', () => {
  const state = createDefaultState();
  state.rules = [
    { type: 'regex', pattern: '/private/|[?]token=', action: 'direct' },
    { type: 'wildcard', pattern: '*.cdn.test', action: 'proxy' },
    { type: 'wildcard', pattern: 'http://*/photos/*', action: 'proxy' },
  ];
  for (const url of ['http://a.cdn.test/private/a', 'http://a.cdn.test/a', 'http://img.test/photos/b',
    'http://img.test/photos/b?token=123', 'http://img.test/other']) {
    const { hostname, origin } = new URL(url);
    const observation = observePath(state.rules, url, hostname);
    assert.equal(evaluateUrl(state, origin, observation).pacReturn, runPac(state, url));
    const override = upsertSiteRule(state, { targetHost: hostname, matchType: 'exact', action: 'proxy' }).state;
    assert.equal(pathRuleVersion(override.rules), pathRuleVersion(state.rules));
    assert.equal(evaluateUrl(override, origin, observation).pacReturn, runPac(override, url));
  }
  assert.notEqual(pathRuleVersion(state.rules.slice(1)), pathRuleVersion(state.rules));
});

test('domain extraction handles standard domains, multi-part TLDs, IPs, and localhost', () => {
  assert.equal(getBaseDomain('shop.example.com.ar'), 'example.com.ar');
  assert.equal(getBaseDomain('app.team.blogspot.com'), 'team.blogspot.com');
  assert.equal(getBaseDomain('x.y.b.ck'), 'y.b.ck');
  assert.equal(getBaseDomain('x.www.ck'), 'www.ck');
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

test('ASCII PAC preserves Unicode patterns, IDNs and AutoProxy direct exceptions', () => {
  const rules = parseBatchLines('||example.com^\n@@||docs.example.com^\n例子.测试\n/内容/');
  const state = normalizeState({ ...createDefaultState(), rules });
  assert.doesNotMatch(generatePacScript(state), /[^\x00-\x7f]/);
  assert.equal(runPac(state, 'https://例子.测试/'), 'PROXY 127.0.0.1:7890');
  assert.equal(runPac(state, 'https://docs.example.com/'), 'DIRECT');
  assert.equal(runPac(state, 'https://app.example.com/'), 'PROXY 127.0.0.1:7890');
});

test('indexed domain and expression matching retains original rule priority', () => {
  const broad = { type: 'domain', pattern: 'example.org', action: 'proxy' };
  const exact = { type: 'exact', pattern: 'a.example.org', action: 'direct' };
  const wildcard = { type: 'wildcard', pattern: '*.example.org', action: 'direct' };
  for (const rules of [[broad, exact, wildcard], [wildcard, broad, exact], [exact, broad, wildcard]]) {
    const state = { ...createDefaultState(), rules };
    const url = 'https://a.example.org/path';
    const evaluation = evaluateUrl(state, url);
    assert.equal(evaluation.matchedRule, rules[0]);
    assert.equal(runPac(state, url), evaluation.pacReturn);
  }
});

test('quick changes leave inherited exemptions and explicit narrower entries intact', () => {
  for (const mode of ['auto', 'global']) {
    const state = { ...createDefaultState(), mode, bypassList: ['192.168.0.0/16', '<local>', '*.corp.test'] };
    for (const targetHost of ['192.168.1.4', 'intranet', 'docs.corp.test']) {
      const result = upsertSiteRule(state, { targetHost, matchType: 'exact', action: 'proxy' });
      assert.ok(result.conflict);
      assert.equal(result.state, state);
    }
    assert.equal(evaluateUrl(state, 'http://192.168.5.2/').route, 'direct');
  }
});

test('import rejects unsupported structure, invalid entries and broken references', () => {
  const base = createDefaultState();
  assert.deepEqual(parseConfig(base), base);
  const legacy = { ...base, settings: { autoReloadOnToggle: false, enableContextMenu: true } };
  assert.equal(parseConfig(legacy).settings.autoReloadOnBatchProxy, false);
  for (const bad of [
    null, {}, { ...base, version: 9 }, { ...base, mode: 'unknown' },
    { ...base, proxies: [...base.proxies, ...base.proxies] },
    { ...base, proxies: [{ ...base.proxies[0], host: 'bad;host' }] },
    { ...base, bypassList: ['192.168.1.0/'] },
    { ...base, rules: [{ id: 'r', type: 'regex', action: 'proxy', pattern: '[', enabled: true }] },
    { ...base, rules: [{ id: 'r', type: 'exact', action: 'proxy', pattern: 'a.test', enabled: true, proxyId: 'missing' }] },
  ]) assert.throws(() => parseConfig(bad));
  assert.throws(() => changeConfig(base, { type: 'SET_BYPASS', original: [], entries: [] }));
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
      [RULE_TYPES.DOMAIN, 'cn.bing.com', RULE_ACTIONS.DIRECT, null],
      [RULE_TYPES.DOMAIN, 'github.com', RULE_ACTIONS.PROXY, 'p1'],
      [RULE_TYPES.DOMAIN, 'openai.com', RULE_ACTIONS.PROXY, 'p1'],
      [RULE_TYPES.DOMAIN, 'wikipedia.org', RULE_ACTIONS.PROXY, 'p1'],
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

test('scoped bypass rules agree in PAC, local prediction and fixed-server output', () => {
  const entries = ['office.test:443', 'https://portal.test', 'fd00::/8', '[::1]:8080',
    'https://*.foo.test:443', '[2001:db8::a]:8080', '2001:db8:8000::/33'];
  const state = parseConfig({ ...createDefaultState(), autoDefaultAction: 'proxy', bypassList: entries });
  const native = buildChromeProxyConfig({ ...state, mode: 'global' }).rules.bypassList;
  assert.deepEqual(native, [...entries.slice(0, 4), 'https://foo.test:443', ...entries.slice(4)]);
  for (const [url, direct] of [
    ['https://office.test/', true], ['http://office.test/', false],
    ['http://office.test:443', true], ['http://portal.test/', false],
    ['https://portal.test:123/', true], ['http://[fd12:aaaa::1]/', true],
    ['https://[fc00::a]/', false], ['https://foo.test/', true],
    ['https://abc.foo.test:443/', true], ['https://abc.foo.test:8443/', false],
    ['http://[2001:db8::a]:8080/', true], ['http://[2001:db8::a]/', false],
    ['https://[2001:db8:ffff::1]/', true], ['https://[2001:db8:7fff::1]/', false],
  ]) {
    assert.equal(evaluateUrl(state, url).route === 'direct', direct, url);
    assert.equal(runPac(state, url) === 'DIRECT', direct, url);
  }
  for (const invalid of ['office.test:0', 'a.test:65536', 'fd00::/129', 'https://foo.test/path']) {
    assert.throws(() => parseConfig({ ...state, bypassList: [invalid] }));
  }
});

test('implicit Chrome exemptions take precedence over rules and global defaults', () => {
  for (const mode of ['auto', 'global']) {
    const state = { ...createDefaultState(), mode, autoDefaultAction: 'proxy', bypassList: [] };
    for (const host of ['localhost', 'app.localhost.', '127.0.0.2', '169.254.12.1', '[::1]', '[febf::1]']) {
      const url = `http://${host}/`;
      assert.equal(evaluateUrl(state, url).reason, 'implicit_bypass');
      assert.equal(runPac(state, url), 'DIRECT');
    }
    for (const host of ['localhost.test', '127.0.0.1.test', '169.255.0.1', '[fec0::1]']) {
      assert.equal(evaluateUrl(state, `http://${host}/`).route, 'proxy');
    }
  }
});

test('editing applies only changed fields and rejects stale related fields', () => {
  const state = normalizeState({ ...createDefaultState(), rules: parseBatchLines('example.org') });
  const rule = state.rules[0];
  const direct = changeConfig(state, editChange('EDIT_RULE', rule, { action: 'direct' }));
  const note = changeConfig(direct, editChange('EDIT_RULE', rule, { ...rule, note: 'new' }));
  assert.equal(note.rules[0].action, 'direct');
  assert.throws(() => changeConfig(note, editChange('EDIT_RULE', rule, { proxyId: state.activeProxyId })), /其他页面/);
  const proxy = state.proxies[0];
  const moved = changeConfig(state, editChange('EDIT_PROXY', proxy, { host: 'new.test' }));
  const renamed = changeConfig(moved, editChange('EDIT_PROXY', proxy, { ...proxy, name: 'new' }));
  assert.equal(renamed.proxies[0].host, 'new.test');
  assert.throws(() => changeConfig(moved, editChange('EDIT_PROXY', proxy, { password: 'changed' })), /其他页面/);
});

test('deletion checks latest references and requires explicit reassignment', () => {
  const state = createDefaultState();
  const id = state.activeProxyId;
  state.rules = normalizeState({ rules: parseBatchLines('a.test', 'proxy', id) }).rules;
  assert.throws(() => changeConfig(state, { type: 'DELETE_PROXY', id }), /启用中/);
  state.proxies.push({ ...state.proxies[0], id: 'other', port: 1234 });
  const command = { type: 'DELETE_PROXY', id, impact: deletionImpact(state, id) };
  assert.throws(() => changeConfig(state, command), /替代/);
  command.replacementId = 'other';
  const next = changeConfig(state, command);
  assert.equal(next.activeProxyId, 'other');
  assert.equal(next.rules[0].proxyId, 'other');
  const stale = { ...state.proxies[1], port: 9999 };
  assert.throws(() => changeConfig(state, { ...command, replacement: stale }), /替代节点已修改/);
  state.rules.push({ ...state.rules[0], id: 'new', proxyId: null });
  assert.throws(() => changeConfig(state, command), /重新确认/);
});

test('JSON rule imports validate every entry and copy only routing fields', () => {
  const rules = parseRuleImport([
    'https://GitHub.com/docs',
    { id: 'old', type: 'exact', pattern: 'docs.github.com', action: 'direct', proxyId: 'old', enabled: false, note: '例外' },
    { type: 'wildcard', pattern: '*.example.org', proxyId: 'spare' },
    { type: 'regex', pattern: '^https://example' },
  ]);
  assert.equal(rules[0].pattern, 'github.com');
  assert.equal(rules[0].action, 'proxy');
  assert.deepEqual(rules[1], {
    type: 'exact', pattern: 'docs.github.com', action: 'direct', enabled: false, proxyId: null, note: '例外',
  });
  assert.equal(rules[2].proxyId, 'spare');
  assert.equal(rules[3].type, 'regex');
  assert.deepEqual(parseRuleImport({ rules }), rules);
  for (const invalid of [null, {}, [], { rules: 'a.test' }, [null], [{ pattern: 'bad host' }],
    [{ pattern: 'a.test', enabled: 'false' }], [{ pattern: 'a.test', action: 'invalid' }]]) {
    assert.throws(() => parseRuleImport(invalid));
  }
  assert.throws(() => parseRuleImport(['a.test', { type: 'regex', pattern: '[' }]), /第 2 条规则/);
});

test('import keeps exceptions first, checks preview and separates duplicates and conflicts', () => {
  const state = normalizeState({ rules: parseBatchLines('a.test\nb.test\nc.test') });
  state.rules[1].proxyId = state.activeProxyId;
  const rules = parseBatchLines('a.test\n@@||a.test\nb.test\nc.test\nd.test').map((r, i) => ({ ...r, id: `i${i}` }));
  const plan = planImport(state.rules, rules);
  assert.deepEqual([plan.insert.length, plan.duplicates, plan.proxyConflicts, plan.actionConflicts], [1, 1, 1, 1]);
  const command = { type: 'ADD_RULES', rules, deduplicate: true, snapshot: plan.snapshot };
  assert.throws(() => changeConfig(state, command), /冲突/);
  const skip = changeConfig(state, { ...command, resolution: 'skip' });
  assert.equal(evaluateUrl(skip, 'https://a.test/').route, 'proxy');
  const replace = changeConfig(state, { ...command, resolution: 'replace' });
  assert.equal(replace.rules.length, 4);
  assert.equal(evaluateUrl(replace, 'https://a.test/').route, 'direct');
  assert.equal(replace.rules.find(r => r.pattern === 'b.test').proxyId, null);
  assert.throws(() => changeConfig(skip, { ...command, resolution: 'replace' }), /预览/);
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
    ['https://app.example.com/secret/token', 'DIRECT'],
    ['http://app.example.com/secret/token', 'SOCKS5 127.0.0.1:1080'],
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

test('rule audit distinguishes full coverage, duplicates, partial bypass and disabled rules', () => {
  const state = normalizeState({ ...createDefaultState(), bypassList: ['*.internal.test', 'https://port.test:443'], rules: [
    { pattern: 'test', enabled: false },
    { pattern: 'github.com' },
    { pattern: 'api.github.com', type: 'exact', action: 'direct' },
    { pattern: 'github.com' },
    { pattern: 'a.internal.test' },
    { pattern: 'port.test', type: 'exact' },
    { pattern: '*.cdn.test', type: 'wildcard' },
    { pattern: 'cdn.test' },
    { pattern: 'sub.cdn.test' },
    { pattern: 'https://app.test/reports/*', type: 'wildcard' },
    { pattern: '127.0.0.1', type: 'exact' },
    { pattern: 'app.test', type: 'exact' },
    { pattern: 'app.test' },
  ] });
  const issues = auditRules(state);
  assert.deepEqual(state.rules.map(rule => issues.get(rule)?.kind), [
    undefined, undefined, 'shadow', 'duplicate', 'bypass', 'partial', undefined, undefined,
    'shadow', 'invalid', 'bypass', undefined, undefined,
  ]);
  const api = state.rules[2];
  assert.equal(issues.get(api).blocker, state.rules[1]);
  const moved = changeConfig(state, { type: 'MOVE_RULE', id: api.id, targetId: state.rules[1].id });
  assert.equal(runPac(moved, 'https://api.github.com'), 'DIRECT');
  assert.equal(auditRules(moved).has(api), false);
});

test('suffix audit preserves first-match priority across other rule types and paused groups', () => {
  const state = normalizeState({ groups: ['暂停'], pausedGroups: ['暂停'], rules: [
    { type: 'wildcard', pattern: '*.test', group: '暂停' },
    { type: 'wildcard', pattern: '*.example.test', enabled: false },
    { type: 'regex', pattern: '^api[.]example[.]test$' },
    { type: 'wildcard', pattern: 'img-??.example.test' },
    { type: 'wildcard', pattern: '*.EXAMPLE.test' },
    { type: 'domain', pattern: 'example.test' },
    { type: 'exact', pattern: 'api.example.test' },
    { type: 'exact', pattern: 'img-ab.example.test' },
    { type: 'domain', pattern: 'sub.example.test' },
    { type: 'wildcard', pattern: '*.deep.sub.example.test' },
    { type: 'wildcard', pattern: '*.example.test' },
  ] });
  const issues = auditRules(state);
  assert.deepEqual(state.rules.map(rule => state.rules.indexOf(issues.get(rule)?.blocker)),
    [-1, -1, -1, -1, -1, -1, 2, 3, 4, 4, 4]);
  assert.equal(issues.get(state.rules[10]).kind, 'duplicate');
});

test('groups survive old imports, pause independently of rule switches and preserve PAC priority', () => {
  const legacy = JSON.parse(fs.readFileSync('proxypilot-common-sites.json', 'utf8'));
  const old = parseConfig(legacy);
  const state = changeConfig(old, { type: 'CLASSIFY_COMMON' });
  assert.ok(state.groups.includes('Discord'));
  assert.ok(state.rules.filter(rule => rule.note.includes('Discord')).every(rule => rule.group === 'Discord'));
  const github = state.rules.find(rule => rule.pattern === 'github.com');
  const other = state.rules.find(rule => rule.pattern === 'githubassets.com');
  other.enabled = false;
  const paused = changeConfig(state, { type: 'SET_GROUP_PAUSED', group: github.group, paused: true });
  const renamed = changeConfig(paused, { type: 'RENAME_GROUP', group: github.group, name: '开发' });
  assert.deepEqual(renamed.pausedGroups, ['开发']);
  const imported = parseConfig(JSON.parse(JSON.stringify(renamed)));
  assert.equal(evaluateUrl(imported, 'https://github.com').route, 'direct');
  assert.equal(runPac(imported, 'https://github.com'), 'DIRECT');
  assert.equal(upsertSiteRule(imported, { targetHost: 'github.com', action: 'proxy' }).paused, '开发');
  const resumed = changeConfig(imported, { type: 'SET_GROUP_PAUSED', group: '开发', paused: false });
  assert.equal(evaluateUrl(resumed, 'https://github.com').route, 'proxy');
  assert.equal(runPac(resumed, 'https://githubassets.com'), 'DIRECT');
  assert.deepEqual(resumed.rules.map(rule => rule.id), state.rules.map(rule => rule.id));
  assert.throws(() => changeConfig(resumed, { type: 'BULK_RULES', ids: [github.id], expected: [github], enabled: false }), /已变化/);
  const dissolved = changeConfig(renamed, { type: 'DELETE_GROUP', group: '开发' });
  assert.deepEqual(dissolved.pausedGroups, []);
  assert.equal(dissolved.rules.find(rule => rule.id === github.id).group, '');
});

test('renaming the ungrouped bucket moves only its rules and subscriptions and is reversible', () => {
  const state = normalizeState({
    groups: ['工作'], pausedGroups: ['工作'],
    subscriptions: [
      { id: 'a', name: '资料', url: 'https://feed.test/a' },
      { id: 'b', name: '文档', url: 'https://feed.test/b', group: '工作' },
    ],
    rules: [
      { pattern: 'one.test', subscriptionId: 'a' },
      { pattern: 'two.test', group: '工作', subscriptionId: 'b' },
      { pattern: 'three.test', enabled: false, action: 'direct' },
    ],
  });
  const change = { type: 'RENAME_GROUP', group: '', name: '常用', expected: groupMembers(state, '') };
  const renamed = parseConfig(preserveLocalEdits(state, changeConfig(state, change)));
  assert.deepEqual(renamed.groups, ['工作', '常用']);
  assert.deepEqual(renamed.pausedGroups, state.pausedGroups);
  assert.deepEqual(renamed.rules, state.rules.map(rule => ({ ...rule, group: rule.group || '常用' })));
  assert.deepEqual(renamed.subscriptions, [{ ...state.subscriptions[0], group: '常用' }, state.subscriptions[1]]);
  const restored = undoEntry(renamed, historyEntry(state, renamed, change));
  assert.deepEqual(restored.groups, state.groups);
  assert.deepEqual(restored.rules, state.rules);
  assert.equal(restored.subscriptions[0].group, '');
  assert.throws(() => changeConfig(state, { ...change, name: '工作' }), /已存在/);
  assert.throws(() => changeConfig(state, { ...change, name: '' }), /分组名/);
  assert.throws(() => changeConfig(state, { type: 'DELETE_GROUP', group: '' }), /分组已变更/);
  assert.throws(() => changeConfig(state, { type: 'CREATE_GROUP', name: '未分组' }), /已存在/);
  assert.equal(changeConfig(state, { ...change, name: '未分组' }), state);
});

test('rename detects replaced rules and subscriptions even when the counts match', () => {
  const state = normalizeState({
    groups: ['工作'],
    subscriptions: [{ id: 'feed', name: '订阅', url: 'https://feed.test/' }],
    rules: [{ pattern: 'first.test' }, { pattern: 'second.test' }, { pattern: 'third.test', group: '工作' }],
  });
  const rename = { type: 'RENAME_GROUP', group: '', name: '常用', expected: groupMembers(state, '') };
  assert.throws(() => changeConfig(state, { ...rename, expected: undefined }), /分组成员已变化/);
  const changedFeed = { ...state.subscriptions[0], id: 'other' };
  assert.throws(() => changeConfig({ ...state, subscriptions: [changedFeed] }, rename), /分组成员已变化/);
  const replaced = state.rules.map((r, i) => i === 0 ? { ...r, id: 'replacement' } : r);
  assert.throws(() => changeConfig({ ...state, rules: replaced }, rename), /分组成员已变化/);
  const named = { ...rename, group: '工作', expected: groupMembers(state, '工作') };
  assert.throws(() => changeConfig({ ...state, rules: state.rules.slice(0, 2) }, named), /分组成员已变化/);
  const reordered = [...state.rules].reverse();
  const saved = changeConfig({ ...state, rules: reordered }, rename);
  assert.deepEqual(saved.rules.map(rule => rule.id), reordered.map(rule => rule.id));
  assert.deepEqual(saved.rules.map(rule => rule.group), ['工作', '常用', '常用']);
});

test('legacy custom groups keep their own members, paused state and distinct names on import', () => {
  const custom = '未分组（自定义）';
  const second = '未分组（自定义 2）';
  const first = { ...createDefaultState(), groups: ['未分组', custom], pausedGroups: ['未分组'],
    subscriptions: [{ id: 'f', name: '未分组', url: 'https://feed.test/', group: '未分组',
      interval: 0, enabled: true, autoApply: false, excluded: [] }],
    rules: ['未分组', custom, ''].map((group, i) => ({
      id: `rule-${i}`, group, type: 'domain', pattern: `site-${i}.test`, action: 'proxy', enabled: true,
    })),
  };
  for (const state of [normalizeState(first), parseConfig(first)]) {
    assert.deepEqual(state.groups, [second, custom]);
    assert.deepEqual(state.pausedGroups, [second]);
    assert.equal(state.subscriptions[0].name, '未分组');
    assert.equal(state.subscriptions[0].group, second);
    assert.deepEqual(state.rules.map(rule => rule.group), [second, custom, '']);
    assert.deepEqual(parseConfig(state), state);
    assert.equal(runPac(state, 'https://site-0.test'), 'DIRECT');
    assert.equal(evaluateUrl(state, 'https://site-2.test').route, 'proxy');
  }
  const local = normalizeState({ groups: [custom], rules: [{ pattern: 'note.test', note: '常用网站 · 未分组' }] });
  const classified = changeConfig(local, { type: 'CLASSIFY_COMMON' });
  assert.deepEqual(classified.groups, [custom, second]);
  assert.equal(classified.rules[0].group, second);
  const imported = changeConfig(local, { type: 'IMPORT_JSON_RULES', rules: first.rules });
  assert.deepEqual(imported.groups, [custom, second]);
  assert.deepEqual(imported.rules.map(rule => rule.group), ['', second, custom, '']);
});

test('history restores batch priority and original actions without overwriting unrelated later work', () => {
  const state = normalizeState({ ...createDefaultState(), rules: parseBatchLines('a.test\nb.test\nc.test\nd.test') });
  const original = state.rules[2];
  const action = { targetHost: 'c.test', matchType: 'domain', action: 'direct' };
  const changed = upsertSiteRule(state, action).state;
  const entry = historyEntry(state, changed, {});
  const edited = changeConfig(changed, { type: 'EDIT_RULE', rule: { id: original.id, note: 'later' } });
  assert.throws(() => undoEntry(edited, entry), /已再次修改/);
  const later = changeConfig(changed, { type: 'ADD_RULES', rules: [{ ...original, id: 'new', pattern: 'new.test' }] });
  const restored = undoEntry(later, entry);
  assert.deepEqual(restored.rules.slice(1), state.rules);
  assert.equal(restored.rules[0].pattern, 'new.test');
  const move = { type: 'MOVE_RULE', id: original.id, targetId: state.rules[0].id };
  const moved = changeConfig(state, move);
  assert.deepEqual(undoEntry(moved, historyEntry(state, moved, move)), state);
  const cleared = { ...state, rules: [] };
  const removal = historyEntry(state, cleared, { type: 'CLEAR_RULES' });
  assert.deepEqual(undoEntry(cleared, removal), state);
  const recreated = upsertSiteRule(cleared, action).state;
  assert.throws(() => undoEntry(recreated, removal), /已再次修改/);
  const grouped = { ...state, groups: ['工作'] };
  const unrelated = { ...grouped, groups: ['工作', '娱乐'] };
  assert.deepEqual(undoEntry(unrelated, historyEntry(state, grouped, { type: 'CREATE_GROUP' })).groups, ['娱乐']);
});

test('history hides orphaned moves but keeps moves recoverable through a later deletion', () => {
  const state = normalizeState({ rules: [{ pattern: 'one.test' }, { pattern: 'two.test' }] });
  const id = state.rules[0].id;
  const move = { type: 'MOVE_RULE', id, delta: 1 };
  const moved = changeConfig(state, move);
  const deleted = changeConfig(moved, { type: 'DELETE_RULE', id });
  const entry = historyEntry(state, moved, move);
  const removal = historyEntry(moved, deleted, { type: 'DELETE_RULE' });
  assert.equal(historySummary(deleted, [entry])[0].expired, true);
  assert.equal(historySummary(deleted, [removal, entry])[1].expired, false);
});

test('subscription wildcard exclusions preserve old keys and match casing without folding regex syntax', () => {
  const state = normalizeState({ subscriptions: [{
    id: 's', name: '测试', url: 'https://feed.test/', excluded: ['wildcard|*.Old.Test', 'regex|\\D'],
  }], rules: [{ type: 'wildcard', pattern: '*.New.Test', subscriptionId: 's' }] });
  const local = preserveLocalEdits(state, { ...state, rules: [] });
  const items = parseFeed([
    { type: 'wildcard', pattern: '*.old.test' },
    { type: 'wildcard', pattern: '*.NEW.TEST' },
    { type: 'regex', pattern: '\\d' },
  ]);
  const plan = planSubscription(local, local.subscriptions[0], items);
  assert.equal(plan.counts.skipped, 2);
  assert.deepEqual(plan.rules.map(rule => rule.pattern), ['\\d']);
  assert.equal(planImport(state.rules, [items[1]]).duplicates, 1);
});

test('subscription status refreshes keep edits valid and real configuration conflicts still fail', () => {
  const state = normalizeState({ subscriptions: [{ id: 's', name: '原名', url: 'https://feed.test/',
    check: { time: 2, pending: true } }] });
  const [feed] = state.subscriptions;
  const original = { ...feed, check: { pending: false, time: 1 } };
  const change = { type: 'SAVE_SUBSCRIPTION', original, feed: { ...original, name: '新名' } };
  const updated = changeConfig(state, change);
  assert.deepEqual(updated.subscriptions[0].check, feed.check);
  assert.throws(() => changeConfig(updated, change), /已变更/);
  const remove = { type: 'DELETE_SUBSCRIPTION', id: feed.id, original };
  assert.throws(() => changeConfig(updated, remove), /已变化/);
  assert.equal(changeConfig(state, remove).subscriptions.length, 0);
});

test('subscription merging tracks local edits, deletions, source removals and missing node warnings', () => {
  const state = normalizeState({ ...createDefaultState(), groups: ['代码'], subscriptions: [
    { id: 'source', name: '测试', url: 'https://feed.test/rules.json', group: '代码' },
  ], rules: [
    { pattern: 'local.test', action: 'direct' },
    { pattern: 'deleted.test', subscriptionId: 'source' },
    { pattern: 'edited.test', subscriptionId: 'source' },
    { pattern: 'update.test', subscriptionId: 'source' },
    { pattern: 'expired.test', subscriptionId: 'source' },
  ] });
  const local = preserveLocalEdits(state, { ...state, rules: state.rules.filter((_, i) => i !== 1)
    .map(rule => rule.pattern === 'edited.test' ? { ...rule, action: 'direct' } : rule) });
  const items = parseRuleImport(['local.test', 'deleted.test', 'edited.test',
    { pattern: 'update.test', action: 'direct' }, { pattern: 'new.test', proxyId: 'missing' }]);
  const plan = planSubscription(local, local.subscriptions[0], items);
  assert.deepEqual(plan.counts, { added: 1, modified: 1, removed: 1, skipped: 3, warnings: 1 });
  assert.deepEqual(plan.rules.map(rule => rule.pattern), ['local.test', 'edited.test', 'update.test', 'new.test']);
  assert.equal(plan.rules[1].subscriptionId, null);
  assert.equal(plan.rules[2].id, state.rules[3].id);
  assert.equal(plan.rules[3].group, '代码');
  const after = parseConfig({ ...local, rules: plan.rules });
  assert.equal(planSubscription(after, after.subscriptions[0], items).changed, false);
  const empty = planSubscription(after, after.subscriptions[0], parseFeed({ rules: [] }));
  assert.equal(empty.counts.removed, 2);
  assert.equal(empty.counts.warnings, 1);
  assert.deepEqual(empty.rules.map(rule => rule.pattern), ['local.test', 'edited.test']);
  assert.throws(() => parseFeed({}));
});

test('manifest.json is valid and every referenced file exists', () => {
  const root = process.cwd();
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(typeof manifest.key, 'string');
  assert.match(manifest.key, /^[A-Za-z0-9+/=]+$/);
  const pubKey = crypto.createPublicKey({
    key: Buffer.from(manifest.key, 'base64'),
    format: 'der',
    type: 'spki',
  });
  assert.equal(pubKey.asymmetricKeyType, 'rsa');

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
    ['src/options/options.html', 'src/options/management.js'],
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
