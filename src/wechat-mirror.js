// Mirror Claw Studio assistant final outputs to the user's Weixin chat.
'use strict';
const fs = require('fs'), path = require('path'), { execFile } = require('child_process');

module.exports = function createWechatMirror({ runtimeDir, dataDir, log = () => {} } = {}) {
  const rt = runtimeDir || process.env.CS_RUNTIME || '/opt/claw-runtime';
  const state = process.env.CLAW_STATE_DIR || path.join(rt, 'state');
  const ocDir = path.join(rt, 'openclaw');
  const node = path.join(rt, 'node', 'bin', 'node');
  const cli = path.join(ocDir, 'node_modules', '.bin', 'openclaw');
  const weixinDir = path.join(state, 'openclaw-weixin');
  const logFile = path.join(dataDir || path.join(state, 'claw-studio'), 'wechat-mirror.log');
  const sentRuns = new Map();
  const queue = [];
  let pumping = false;

  function say(msg) {
    const line = '[' + new Date().toISOString() + '] ' + msg + '\n';
    try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); fs.appendFileSync(logFile, line); } catch {}
    try { log(msg); } catch {}
  }

  function resolveTarget() {
    if (process.env.CLAW_WECHAT_TARGET) return { to: process.env.CLAW_WECHAT_TARGET, accountId: process.env.CLAW_WECHAT_ACCOUNT || null };
    try {
      const ids = JSON.parse(fs.readFileSync(path.join(weixinDir, 'accounts.json'), 'utf8'));
      if (!Array.isArray(ids) || !ids.length) return null;
      const id = ids[ids.length - 1];
      const acc = JSON.parse(fs.readFileSync(path.join(weixinDir, 'accounts', id + '.json'), 'utf8'));
      if (!id || !acc || !acc.userId) return null;
      return { to: acc.userId, accountId: id };
    } catch { return null; }
  }

  function hasContextToken(target) {
    if (!target || !target.accountId) return false;
    try {
      const f = path.join(weixinDir, 'accounts', target.accountId + '.context-tokens.json');
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      return typeof j[target.to] === 'string' && !!j[target.to];
    } catch { return false; }
  }

  function splitText(text, max = 1600) {
    const chars = Array.from(String(text || ''));
    const out = [];
    let cur = '';
    for (const ch of chars) {
      if (cur.length >= max && ch === '\n') { out.push(cur); cur = ''; continue; }
      cur += ch;
      if (cur.length >= max) { out.push(cur); cur = ''; }
    }
    if (cur) out.push(cur);
    return out;
  }

  function runCli(target, text) {
    return new Promise((resolve, reject) => {
      const args = [cli, 'message', 'send', '--channel', 'openclaw-weixin', '--target', target.to, '--message', text, '--json'];
      if (target.accountId) args.splice(5, 0, '--account', target.accountId);
      const env = Object.assign({}, process.env, {
        CS_RUNTIME: rt,
        CLAW_STATE_DIR: state,
        OPENCLAW_STATE_DIR: state,
        OPENCLAW_CONFIG_PATH: path.join(state, 'openclaw.json'),
      });
      execFile(node, args, { cwd: ocDir, env, timeout: 30000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) return reject(new Error(String((stderr || stdout || err.message || '').trim()).slice(0, 500)));
        let ok = true;
        try { const j = JSON.parse(stdout); if (j && j.ok === false) ok = false; } catch {}
        if (!ok) return reject(new Error(String(stdout || '').trim().slice(0, 500)));
        resolve();
      });
    });
  }

  async function sendNow(title, text) {
    const target = resolveTarget();
    if (!target) { say('skip: weixin target not found'); return; }
    if (!hasContextToken(target)) { say('skip: context token missing for ' + target.to); return; }
    const clean = String(text || '').trim();
    if (!clean || /^NO_REPLY$/i.test(clean)) return;
    const head = '【Claw Studio】' + (title ? ' ' + title : '');
    const chunks = splitText(clean, 1600);
    let all = [];
    chunks.forEach((c, i) => all.push((i === 0 ? head + '\n' : '') + c));
    for (const part of all) await runCli(target, part);
    say('sent ' + all.length + ' chunk(s) to ' + target.to);
  }

  function pump() {
    if (pumping) return;
    pumping = true;
    (async () => {
      while (queue.length) {
        const item = queue.shift();
        try { await sendNow(item.title, item.text); }
        catch (e) { say('send failed: ' + e.message); }
      }
    })().finally(() => { pumping = false; });
  }

  function mirror(title, text, dedupeKey) {
    if (dedupeKey) {
      if (sentRuns.has(dedupeKey)) return;
      sentRuns.set(dedupeKey, Date.now());
      if (sentRuns.size > 200) sentRuns.delete(sentRuns.keys().next().value);
    }
    const clean = String(text || '').trim();
    if (!clean || /^NO_REPLY$/i.test(clean)) return;
    queue.push({ title: title || '', text: clean });
    pump();
  }

  return { mirror, resolveTarget, hasContextToken, _splitText: splitText };
};
