// DeepSeek Harness SDK 客户端（stdio 换行分隔 JSON-RPC 2.0）
// 协议来源：deepseek-harness packages/sdk/protocol（README + src/types.ts）
//   client→server: initialize / session/prompt / session/query / session/resume / session/wait /
//                  session/working-directory/get|set / shutdown
//   server→client 请求: approval/request / user-question/ask
//   server→client 通知: session.event / session.status / session.query.completed /
//                  subagent.started / subagent.finished / user-question.cancelled
'use strict';
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

class JsonRpcError extends Error {
  constructor(code, message, data) { super(message); this.code = code; this.data = data; }
}

// 一条连接：读 input 的行，写 output 的行。与 DSH 的 JsonRpcLineTransport 语义一致：
// 同时有 id 和 method = 请求；只有 id = 响应；只有 method = 通知；坏行忽略。
class LineTransport extends EventEmitter {
  constructor(input, output, { requestHandler, timeoutMs = 120000 } = {}) {
    super();
    this.input = input; this.output = output; this.requestHandler = requestHandler;
    this.timeoutMs = timeoutMs; this.pending = new Map(); this.seq = 0; this.buf = ''; this.closed = false;
    this._onData = d => this._feed(String(d));
    this._onEnd = () => this.close(new Error('runtime stream ended'));
  }
  start() { this.input.on('data', this._onData); this.input.on('end', this._onEnd); return this; }
  _feed(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1);
      if (line) this._frame(line);
    }
  }
  _frame(line) {
    let f; try { f = JSON.parse(line); } catch { return; }
    if (!f || typeof f !== 'object') return;
    const hasId = f.id !== undefined && f.id !== null, hasMethod = typeof f.method === 'string';
    if (hasId && hasMethod) return void this._answer(f);
    if (hasId) {
      const p = this.pending.get(f.id); if (!p) return;
      this.pending.delete(f.id); clearTimeout(p.timer);
      if (f.error) p.reject(new JsonRpcError(f.error.code, f.error.message || 'JSON-RPC error', f.error.data));
      else p.resolve(f.result);
      return;
    }
    if (hasMethod) this.emit('notification', f.method, f.params);
  }
  async _answer(f) {
    if (!this.requestHandler) return this._write({ jsonrpc: '2.0', id: f.id, error: { code: -32601, message: 'Method not found: ' + f.method } });
    try {
      const result = await this.requestHandler(f.method, f.params);
      if (result === undefined) return this._write({ jsonrpc: '2.0', id: f.id, error: { code: -32601, message: 'Method not found: ' + f.method } });
      this._write({ jsonrpc: '2.0', id: f.id, result });
    } catch (e) { this._write({ jsonrpc: '2.0', id: f.id, error: { code: -32603, message: e.message } }); }
  }
  _write(obj) { if (!this.closed) this.output.write(JSON.stringify(obj) + '\n'); }
  request(method, params, timeoutMs) {
    if (this.closed) return Promise.reject(new Error('transport closed'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { if (this.pending.delete(id)) reject(new Error('timeout ' + method)); }, timeoutMs || this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const msg = { jsonrpc: '2.0', id, method }; if (params !== undefined) msg.params = params;
      this._write(msg);
    });
  }
  close(err) {
    if (this.closed) return; this.closed = true;
    this.input.off('data', this._onData); this.input.off('end', this._onEnd);
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(err || new Error('transport closed')); }
    this.pending.clear(); this.emit('close', err);
  }
}

// 一个 dsh 运行时子进程（固定一个 provider/model 路由，因为 initialize 时就要定下来）。
class DshRuntime extends EventEmitter {
  constructor({ command, args = [], env, cwd, shell = false, provider, model, reasoningEffort, workspace, spawnFn = spawn, initializeTimeoutMs = 90000, onStderr } = {}) {
    super();
    Object.assign(this, { command, args, env, cwd, shell, provider, model, reasoningEffort, workspace, spawnFn, initializeTimeoutMs, onStderr });
    this.state = 'stopped'; this.ready = null; this.child = null; this.transport = null;
    this.opened = new Set();          // 本进程里已经 create/resume 过的 sessionId
    this.status = new Map();          // sessionId -> 'running' | 'idle'
    this.approvalHandler = null; this.stderrTail = ''; this.serverInfo = null;
  }
  start() {
    if (this.ready) return this.ready;
    this.state = 'starting';
    this.ready = (async () => {
      const child = this.spawnFn(this.command, this.args, { cwd: this.cwd, env: this.env, shell: this.shell, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      this.child = child;
      child.stderr && child.stderr.on('data', d => { const s = String(d); this.stderrTail = (this.stderrTail + s).slice(-4000); if (this.onStderr) this.onStderr(s); });
      const t = new LineTransport(child.stdout, child.stdin, { requestHandler: (m, p) => this._serverRequest(m, p) }).start();
      this.transport = t;
      t.on('notification', (m, p) => this._notify(m, p));
      const died = new Promise((_, reject) => {
        child.once('error', e => reject(e));
        child.once('exit', (code, sig) => reject(new Error('dsh 运行时退出 code=' + code + ' sig=' + sig + (this.stderrTail ? '\n' + this.stderrTail.slice(-800) : ''))));
      });
      died.catch(() => {});
      child.once('exit', () => { if (this.child === child) this._reset('exited'); });
      const init = { cwd: this.workspace, provider: this.provider, model: this.model, approvalRequests: true, capabilities: { userQuestions: false } };
      if (this.reasoningEffort) init.reasoningEffort = this.reasoningEffort;
      const r = await Promise.race([t.request('initialize', init, this.initializeTimeoutMs), died]);
      this.serverInfo = r && r.serverInfo; this.state = 'ready';
      return r;
    })();
    this.ready.catch(() => { const c = this.child; this._reset('error'); if (c) { try { c.kill(); } catch {} } });
    return this.ready;
  }
  _reset(state) {
    if (this.transport) this.transport.close(new Error('dsh 运行时已停止'));
    this.transport = null; this.child = null; this.ready = null; this.state = state;
    this.opened.clear();
    for (const [id, st] of this.status) if (st === 'running') { this.status.set(id, 'idle'); this.emit('notification', 'session.status', { sessionId: id, status: 'idle', synthetic: true }); }
  }
  _notify(method, params) {
    if (method === 'session.status' && params && params.sessionId) this.status.set(params.sessionId, params.status);
    this.emit('notification', method, params);
  }
  async _serverRequest(method, params) {
    if (method === 'approval/request') {
      if (!this.approvalHandler) return { outcome: 'rejected' };
      return this.approvalHandler(params);
    }
    if (method === 'user-question/ask') return { cancelled: true };
    return undefined;
  }
  async call(method, params, timeoutMs) { await this.start(); return this.transport.request(method, params, timeoutMs); }
  // persisted=true：这个会话在磁盘上已存在，需要先 session/resume，不能让运行时新建同名会话
  async ensureSession(sessionId, { persisted, cwd } = {}) {
    await this.start();
    if (!this.opened.has(sessionId)) {
      if (persisted) await this.transport.request('session/resume', { sessionId });
      this.opened.add(sessionId);
    }
    // 即使会话已经打开，也同步一次工作目录；共享/复用运行时进程后旧 cwd 不能沿用。
    if (cwd) { try { await this.transport.request('session/working-directory/set', { sessionId, path: cwd }); } catch (e) { this.emit('warn', 'set cwd failed: ' + e.message); } }
  }
  async prompt(sessionId, contentBlocks, { persisted, cwd, timeZone } = {}) {
    await this.ensureSession(sessionId, { persisted, cwd });
    const p = { sessionId, contentBlocks }; if (timeZone) p.timeZone = timeZone;
    return this.transport.request('session/query', p, 120000);
  }
  isRunning(sessionId) { return this.status.get(sessionId) === 'running'; }
  // SDK 协议没有取消方法（README: "a client abandons a turn by closing the runtime process"）
  // 先发 shutdown（DSH 会在退出前把会话日志刷盘），给它 graceMs 自己退出；超时才强杀。
  async stop({ graceMs = 2000 } = {}) {
    const child = this.child; if (!child) return;
    let gone = child.exitCode !== null || child.signalCode != null;
    const exited = new Promise(r => { if (gone) return r(); child.once('exit', () => { gone = true; r(); }); });
    const wait = ms => Promise.race([exited, new Promise(r => { const t = setTimeout(r, ms); if (t.unref) t.unref(); })]);
    try { if (this.transport) await Promise.race([this.transport.request('shutdown', undefined, graceMs), exited]); } catch {}
    await wait(graceMs);
    if (!gone) { try { child.kill(); } catch {} await wait(3000); }
    if (this.child === child) this._reset('stopped');
  }
}

module.exports = { LineTransport, DshRuntime, JsonRpcError };
