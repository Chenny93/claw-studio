'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  compareVersions,
  isNewerVersion,
  selectLatestSafeNode,
  classifyReleaseFeatures,
  redactLog,
  normalizeConfig,
  createUpgradeMonitor,
} = require('./upgrade-monitor');
const {
  stripNoise,
  extractChineseSection,
  condenseOpenClawChangelog,
} = require('./upgrade-analyzer');

function mkTmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-upg-test-'));
  const rt = path.join(dir, 'runtime');
  const data = path.join(dir, 'data');
  fs.mkdirSync(path.join(rt, 'openclaw', 'node_modules', 'openclaw'), { recursive: true });
  fs.mkdirSync(path.join(rt, 'dsh-pkg', 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(rt, 'openclaw', 'node_modules', 'openclaw', 'package.json'), JSON.stringify({ version: '2026.12.17' }));
  fs.writeFileSync(path.join(rt, 'dsh-pkg', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ version: '0.3.0-rc.4' }));
  return { dir, rt, data };
}

test('compareVersions handles calver, semver, and prereleases', () => {
  assert.equal(compareVersions('2026.12.20', '2026.12.17'), 1);
  assert.equal(compareVersions('2026.12.17', '2026.12.17'), 0);
  assert.equal(compareVersions('0.3.0-rc.5', '0.3.0-rc.4'), 1);
  assert.equal(compareVersions('0.3.0', '0.3.0-rc.9'), 1);
  assert.equal(compareVersions('0.4.0-alpha.1', '0.3.0-rc.5'), 1);
  assert.equal(isNewerVersion('2026.12.17', '2026.12.20'), true);
  assert.equal(isNewerVersion('0.3.0-rc.4', '0.3.0-rc.4'), false);
  assert.equal(isNewerVersion('0.3.0-rc.4', '0.3.0-rc.5'), true);
});

test('classifyReleaseFeatures separates safe auto items from UI/breaking items', () => {
  const notes = [
    '- Fix timeout retry leak in gateway worker',
    '- Breaking: new Desktop UI dashboard modal for MCP settings',
    '- Improve stability and security defaults for health checks',
    '- Add CUA computer use profile toggle',
  ].join('\n');
  const res = classifyReleaseFeatures('openclaw', notes, { to: '2026.12.20', connectorUpdated: true });
  assert.ok(res.highlights.length >= 4);
  assert.ok(res.autoApplicable.some(x => /doctor --fix/.test(x)));
  assert.ok(res.autoApplicable.some(x => /gateway-client/.test(x)));
  assert.ok(res.autoApplicable.some(x => /timeout retry/i.test(x)));
  assert.ok(res.reviewRequired.some(x => /Breaking:/.test(x)));
  assert.ok(res.reviewRequired.some(x => /CUA/i.test(x)));
});

test('redactLog removes API keys and bearer tokens', () => {
  const raw = 'DEEPSEEK_API_KEY=sk-1234567890abcdef Authorization: Bearer abcdef123456789 token=secretvalue99';
  const out = redactLog(raw);
  assert.equal(out.includes('sk-1234567890abcdef'), false);
  assert.equal(out.includes('abcdef123456789'), false);
  assert.equal(out.includes('secretvalue99'), false);
});

test('normalizeConfig validates channels and policies', () => {
  const cfg = normalizeConfig({ dshChannel: 'invalid', featurePolicy: 'bad', autoUpgrade: false });
  assert.equal(cfg.dshChannel, 'latest');
  assert.equal(cfg.featurePolicy, 'safe_auto');
  assert.equal(cfg.autoUpgrade, false);
  const cfg2 = normalizeConfig({ dshChannel: 'next', featurePolicy: 'upgrade_only' });
  assert.equal(cfg2.dshChannel, 'next');
  assert.equal(cfg2.featurePolicy, 'upgrade_only');
});

test('createUpgradeMonitor checks remote versions, stores summaries, and acks unread cards', async () => {
  const { dir, rt, data } = mkTmp();
  try {
    const mon = createUpgradeMonitor({
      runtimeDir: rt,
      dataDir: data,
      studioDir: __dirname,
      fetchJson: async url => {
        if (url.includes('registry.npmjs.org/openclaw')) return { 'dist-tags': { latest: '2026.12.20' } };
        if (url.includes('registry.npmjs.org/%40deepseek-ai%2Fdsh')) return { 'dist-tags': { latest: '0.3.0-rc.4', next: '0.3.0-rc.5', alpha: '0.4.0-alpha.1' } };
        if (url.includes('nodejs.org/dist/index.json')) return [
          { version: 'v26.15.1', date: '2026-12-09', lts: false, security: true },
          { version: 'v24.24.0', date: '2026-12-07', lts: 'Krypton', security: true },
          { version: 'v24.22.3', date: '2026-11-10', lts: 'Krypton', security: true },
        ];
        throw new Error('not found');
      },
      analyzeFn: async ({ component, from, to }) => ({
        releaseUrl: 'https://example.com/' + component + '/' + to,
        versionsCovered: [to],
        analysis: {
          source: 'deepseek-flash',
          analyzedAt: new Date().toISOString(),
          versionsCovered: [to],
          headline: component + ' ' + from + ' → ' + to + ' 深度测试分析',
          performance: [{ title: '启动更快', detail: '降低内存占用', impact: '高' }],
          bugFixes: [{ title: '修复中断恢复', detail: '网关流式更稳', impact: '高' }],
          studioApplicable: [{ title: '侧栏追问增强', area: 'Side chat', detail: '支持边跑边问', mode: '建议接入UI/后端' }],
          breakingOrRisk: [],
          autoApplicable: ['doctor --fix'],
          reviewRequired: ['侧栏追问增强'],
          irrelevantSummary: '已过滤未启用渠道',
          upcomingPreview: '',
        },
      }),
    });
    const st = await mon.check({ force: true });
    assert.equal(st.components.openclaw.current, '2026.12.17');
    assert.equal(st.components.openclaw.latest, '2026.12.20');
    assert.equal(st.components.openclaw.available, true);
    assert.equal(st.components.dsh.available, false);
    assert.equal(st.pendingUpdates, 1);

    // Switching DSH channel to next reflects available update immediately
    mon.saveConfig({ dshChannel: 'next' });
    const stNext = mon.getStatus();
    assert.equal(stNext.components.dsh.latest, '0.3.0-rc.5');
    assert.equal(stNext.components.dsh.available, true);
    assert.equal(stNext.pendingUpdates, 2);

    // Summary card history & ack
    const rec = mon.appendHistory({
      component: 'openclaw',
      from: '2026.12.17',
      to: '2026.12.20',
      status: 'passed',
      highlights: ['Fix memory leak'],
      autoApplied: ['doctor --fix'],
      reviewRequired: ['New UI dashboard'],
      tests: [{ name: 'unit', ok: true, detail: 'ok' }],
    });
    assert.equal(mon.getStatus().unreadCount, 1);
    const ackRes = mon.ack(rec.id);
    assert.equal(ackRes.changed, 1);
    assert.equal(ackRes.unreadCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stripNoise and extractChineseSection remove HTML tags, anchor links, and boilerplate', () => {
  const raw = [
    '[中文](#cn-v0.3.0-rc.4) | [English](#en-v0.3.0-rc.4)',
    '<h3 id="cn-v0.3.0-rc.4">体验优化</h3>',
    '- 优化 Bash 工具兼容性 @koalazf99',
    '<h3 id="en-v0.3.0-rc.4">Improvements</h3>',
    '- Improve Bash tool compatibility',
    'Full Changelog: https://github.com/org/repo/compare/a...b',
  ].join('\n');
  const cn = extractChineseSection(raw);
  assert.equal(cn.includes('<h3'), false);
  assert.equal(cn.includes('http'), false);
  assert.equal(cn.includes('Improvements'), false);
  assert.ok(cn.includes('优化 Bash 工具兼容性'));
  assert.equal(stripNoise('Read [docs](https://docs.openclaw.ai/foo) now').includes('https://'), false);
});

test('selectLatestSafeNode stays on current LTS major line and flags security updates', () => {
  const idx = [
    { version: 'v26.15.1', date: '2026-12-09', lts: false, security: true },
    { version: 'v25.9.0', date: '2026-12-01', lts: false, security: false },
    { version: 'v24.24.0', date: '2026-12-07', lts: 'Krypton', security: true },
    { version: 'v24.23.0', date: '2026-11-30', lts: 'Krypton', security: false },
    { version: 'v24.22.3', date: '2026-11-10', lts: 'Krypton', security: true },
  ];
  const behind = selectLatestSafeNode(idx, '24.22.3');
  assert.equal(behind.major, 24);
  assert.equal(behind.latest, '24.24.0');
  assert.equal(behind.available, true);
  assert.equal(behind.securityAvailable, true);
  assert.deepEqual(behind.securityReleases, ['24.24.0']);

  const current = selectLatestSafeNode(idx, '24.24.0');
  assert.equal(current.latest, '24.24.0');
  assert.equal(current.available, false);
  assert.equal(current.securityAvailable, false);
});

test('condenseOpenClawChangelog prioritizes relevant sections over unused channels', () => {
  const raw = [
    '## 2026.12.20',
    'Fixes chat recovery after interruptions.',
    '### IRC',
    '- Fix odd IRC nick formatting',
    '### Gateway',
    '- Fix streaming stall and timeout leak on Linux gateway restart',
  ].join('\n');
  const out = condenseOpenClawChangelog(raw, 2000);
  assert.equal(out.includes('IRC nick'), false);
  assert.ok(out.includes('streaming stall'));
});
