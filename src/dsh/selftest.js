// Claw Studio 自检：检查 DeepSeek Harness 底座是否可用
// 浅检（默认）：只读本地文件；深检（deep=1）：真的拉起一次 dsh 运行时并发一条消息（会消耗少量 token）
'use strict';
const fs = require('fs'), path = require('path');
const scheduleStore = require('./schedule-store');

module.exports = function makeSelftest({ C, store, runtimeFor, pool, runtimes, listSessions }) {
  return async function run(deep) {
    const R = [];
    const add = (group, name, ok, detail, fix) => R.push({ group, name, status: ok === true ? 'ok' : ok === 'warn' ? 'warn' : 'fail', detail: String(detail || ''), fix: ok === true ? '' : (fix || '') });
    const T = async (group, name, fn, fix) => { try { const [ok, d] = await fn(); add(group, name, ok, d, fix); } catch (e) { add(group, name, false, e.message, fix); } };

    const major = +process.versions.node.split('.')[0];
    add('环境', 'Node 版本', major >= 22 ? true : 'warn', process.version, 'DeepSeek Harness 要求 Node 24+；Studio 本身要求 Node 22.15+（zstd 解压）');
    add('环境', 'zstd 解压', typeof require('zlib').zstdDecompressSync === 'function', typeof require('zlib').zstdDecompressSync === 'function' ? '可用' : '不可用', '升级 Node 到 22.15 或更高');
    await T('数据', 'DSH_HOME', () => [fs.existsSync(C.DSH_HOME) ? true : 'warn', C.DSH_HOME], '第一次发消息后 dsh 会自动创建；也可以用环境变量 DSH_HOME 指定');
    await T('数据', '会话目录', () => { const n = store.list().length; return [fs.existsSync(C.SESSIONS_ROOT) ? true : 'warn', C.SESSIONS_ROOT + '（' + n + ' 个会话）']; });
    await T('数据', '会话解析', () => { const l = listSessions(); return [true, l.length + ' 个会话可读']; });
    await T('数据', '工作区', () => [fs.existsSync(C.WORKSPACE) ? true : 'warn', C.WORKSPACE], '用环境变量 CS_WORKSPACE 指定，或在界面里给会话选工作区');
    await T('数据', '定时任务存储', () => { const r = scheduleStore.readSchedule(C.DSH_HOME); return [r.exists ? true : 'warn', r.exists ? r.path + '（' + r.tasks.length + ' 个任务，只读展示）' : '还没有 schedule.json（在 dsh 里创建定时任务后出现）']; });
    await T('缓存', '缓存安全上下文', () => { let p = ''; try { p = fs.readFileSync(path.join(__dirname, 'deepseek-models.patch.yml'), 'utf8'); } catch {} const ok = /systemPromptUpdate:\s*in-history/.test(p) && /toolUpdate:\s*addition-only/.test(p); return [ok ? true : 'warn', ok ? '默认 deepseek-flash 已声明 in-history / addition-only；动态上下文走 PromptContext（user 角色快照）' : '未在模型 patch 里看到缓存安全能力声明', '检查 src/dsh/deepseek-models.patch.yml；DSH 自己的 time-context / working-directory 属于缓存安全上下文']; });
    await T('运行时', '启动方式', () => {
      if (C.DSH_BIN) return [fs.existsSync(C.DSH_BIN), 'node ' + C.DSH_BIN];
      if (C.DSH_SOURCE) return [fs.existsSync(path.join(C.DSH_SOURCE, 'apps', 'cli', 'src', 'bin.ts')), '源码运行 ' + C.DSH_SOURCE];
      return ['warn', 'npx -y @deepseek-ai/dsh（首次会联网下载）'];
    }, '设置 DSH_BIN 指向本地 dsh 的 lib/bin.js 可以离线启动');
    add('运行时', 'API Key', process.env.DEEPSEEK_API_KEY ? true : 'warn', process.env.DEEPSEEK_API_KEY ? '已设置 DEEPSEEK_API_KEY' : '没有在环境变量里看到 DEEPSEEK_API_KEY', '设置 DEEPSEEK_API_KEY，或用 dsh 自己的凭据存储');
    add('运行时', '活跃运行时', true, (runtimes ? runtimes.size : pool.size) + ' 个');

    if (deep) {
      const sid = 'selftest-' + Date.now();
      await T('运行时', '握手 + 收发消息', async () => {
        const e = runtimeFor(sid);
        const info = await e.rt.start();
        const done = new Promise((resolve, reject) => {
          const to = setTimeout(() => { off(); reject(new Error('60 秒内没有收到 idle')); }, 60000);
          const h = (m, p) => { if (m === 'session.status' && p.sessionId === sid && p.status === 'idle') { clearTimeout(to); off(); resolve(); } };
          const off = () => e.rt.off('notification', h);
          e.rt.on('notification', h);
        });
        await e.rt.prompt(sid, [{ type: 'text', text: '自检：只回复两个字母 OK，不要调用工具' }]);
        await done;
        const ev = store.events(sid) || [];
        const reply = ev.filter(x => x.type === 'assistant/message').map(x => ((x.data.message || {}).content || []).filter(b => b.type === 'text').map(b => b.text).join('')).pop() || '';
        return [/ok/i.test(reply), (info && info.serverInfo ? info.serverInfo.name + ' ' + info.serverInfo.version : '') + ' · 回复：' + reply.slice(0, 40)];
      }, '看 ' + path.join(C.DATA_DIR, 'dsh-runtime.log'));
    }
    const summary = { ok: R.filter(r => r.status === 'ok').length, warn: R.filter(r => r.status === 'warn').length, fail: R.filter(r => r.status === 'fail').length };
    return { at: new Date().toISOString(), backend: 'dsh', summary, results: R };
  };
};
