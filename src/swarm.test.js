const test = require('node:test');
const assert = require('node:assert/strict');
const swarm = require('./swarm');

test('blocks simple Q&A and small tasks from Swarm', () => {
  const g1 = swarm.guard('帮我把这段话翻译成英文');
  assert.equal(g1.allow, false);
  assert.equal(g1.canForce, true);
  assert.equal(g1.itemCount, 0);

  const g2 = swarm.guard('检查这两个文件：a.js 和 b.js');
  assert.equal(g2.allow, false);
  assert.ok(g2.reason.includes('5'));
});

test('blocks slash commands and GenTeam conflicts without force option', () => {
  const g1 = swarm.guard('/compact 保留待办');
  assert.equal(g1.allow, false);
  assert.equal(g1.canForce, false);

  const g2 = swarm.guard('1. a\n2. b\n3. c\n4. d\n5. e', { team: 'spark' });
  assert.equal(g2.allow, false);
  assert.equal(g2.canForce, false);
});

test('allows batch prompts with >= 5 bullets, urls, or explicit counts', () => {
  const bullets = '并发审查以下模块：\n- auth\n- billing\n- cache\n- queue\n- sync';
  const g1 = swarm.guard(bullets);
  assert.equal(g1.allow, true);
  assert.equal(g1.itemCount, 5);

  const urls = '同时调研：https://a.com https://b.com https://c.com https://d.com https://e.com';
  const g2 = swarm.guard(urls);
  assert.equal(g2.allow, true);
  assert.equal(g2.itemCount, 5);

  const explicit = '批量分析 8 篇竞品文章的定价策略';
  const g3 = swarm.guard(explicit);
  assert.equal(g3.allow, true);
  assert.equal(g3.itemCount, 8);
});

test('blocks sequential, interactive, or multi-turn prompts even when >= 5 items', () => {
  const seq = '按顺序逐个处理以下 6 个步骤，依赖上一步结果：\n1. a\n2. b\n3. c\n4. d\n5. e\n6. f';
  assert.equal(swarm.guard(seq).allow, false);

  const inter = '帮我登录这 6 个后台并扫码完成二次验证';
  assert.equal(swarm.guard(inter).allow, false);

  const mt = '开 6 个子任务让我能多轮追问每个子任务';
  assert.equal(swarm.guard(mt).allow, false);
});

test('wraps Swarm prompt with bounded flat-depth instructions', () => {
  const out = swarm.wrap('检查 5 个站点', { maxWorkers: 8 });
  assert.ok(out.includes('Promise.allSettled'));
  assert.ok(out.includes('不超过 8 个'));
  assert.ok(out.includes('检查 5 个站点'));
});

test('collects groups from parent.swarm and fallback swarmGroupId rows', () => {
  const groups = swarm.collectGroups([
    {
      key: 'agent:main:chat-1',
      label: 'Batch review',
      updatedAt: 200,
      swarm: {
        groups: [{
          groupId: 'swarm:agent:main:chat-1:r1',
          queued: 1,
          running: 2,
          done: 3,
          failed: 0,
          updatedAt: 250,
          children: [{ sessionKey: 'agent:main:subagent:a', status: 'running' }]
        }]
      }
    },
    { key: 'agent:main:subagent:a', label: 'worker-a', status: 'running', hasActiveRun: true },
    { key: 'agent:main:subagent:b', spawnedBy: 'agent:main:chat-2', swarmGroupId: 'g-legacy', label: 'worker-b', status: 'done', updatedAt: 150 }
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].groupId, 'swarm:agent:main:chat-1:r1');
  assert.equal(groups[0].total, 6);
  assert.equal(groups[0].children[0].label, 'worker-a');
  assert.equal(groups[0].active, true);
  assert.equal(groups[1].groupId, 'g-legacy');
  assert.equal(groups[1].done, 1);
  assert.equal(groups[1].active, false);
});

test('recommendedConfigSnippet emits valid JSON with safe worker caps', () => {
  const cfg = JSON.parse(swarm.recommendedConfigSnippet());
  assert.equal(cfg.tools.swarm.defaultAgentId, 'worker');
  assert.equal(cfg.agents.entries.worker.tools.swarm, false);
  assert.equal(cfg.agents.defaults.subagents.maxSpawnDepth, 1);
});
