'use strict';
// StarDive Gemini Live bridge (zero external dependencies, Node 24).
// Primary: Google AI Studio gemini-live-1 via Windows cua-flow CONNECT relay (127.0.0.1:28992).
// Fallback: Vertex AI gemini-3.8-live (us-central1) when GEMINI_API_KEY is absent or relay is offline.
// All credentials stay strictly server-side; browser only sees ephemeral session IDs.
const fs = require('node:fs');
const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');

const ENV_FILE = process.env.STARDIVE_ENV_FILE || '/opt/claw-runtime/state/.env';
const DEFAULT_AISTUDIO_HOST = 'generativelanguage.googleapis.com';
const DEFAULT_AISTUDIO_PATH = '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const DEFAULT_AISTUDIO_MODEL = 'gemini-live-1';
const DEFAULT_AISTUDIO_PROXY = 'http://127.0.0.1:28992';
const DEFAULT_VERTEX_MODEL = 'gemini-3.8-live';
const DEFAULT_VERTEX_LOCATION = 'us-central1';
const MAX_SESSIONS = 4;
const MAX_AUDIO_B64 = 256 * 1024;
const SESSION_IDLE_MS = 10 * 60 * 1000;
const SSE_DISCONNECT_GRACE_MS = 6000;

const DEFAULT_SYSTEM_PROMPT = [
  'You are StarDive, a continuous hands-free voice listener for remote Windows desktop control.',
  'The user speaks freely in Chinese, English, or mixed Chinese + English.',
  'Whenever the user gives any command, request, question about the screen, or test phrase, immediately call the tool run_stardive_instruction with the faithful, complete utterance.',
  'Preserve original Chinese and English words naturally with normal spaces between English words.',
  'Wait for a complete thought before calling the tool, do not invent commands, and keep any spoken confirmation extremely brief (one short sentence) or silent.',
].join(' ');

function buildSetupPayload(modelPath) {
  return {
    setup: {
      model: modelPath,
      generationConfig: { responseModalities: ['AUDIO'] },
      realtimeInputConfig: { automaticActivityDetection: { disabled: false, silenceDurationMs: 900 } },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      systemInstruction: { parts: [{ text: DEFAULT_SYSTEM_PROMPT }] },
      tools: [{
        functionDeclarations: [{
          name: 'run_stardive_instruction',
          description: 'Execute or plan the user instruction in StarDive when the user finishes speaking a command, question, or test phrase.',
          parameters: {
            type: 'OBJECT',
            properties: { instruction: { type: 'STRING', description: 'The complete faithful Chinese, English, or mixed Chinese+English utterance spoken by the user.' } },
            required: ['instruction'],
          },
        }],
      }],
    },
  };
}

function sendFrame(sock, opcode, payload) {
  const mask = crypto.randomBytes(4);
  const len = payload.length;
  let hdr;
  if (len < 126) { hdr = Buffer.alloc(2); hdr[0] = 0x80 | opcode; hdr[1] = 0x80 | len; }
  else if (len < 65536) { hdr = Buffer.alloc(4); hdr[0] = 0x80 | opcode; hdr[1] = 0x80 | 126; hdr.writeUInt16BE(len, 2); }
  else { hdr = Buffer.alloc(10); hdr[0] = 0x80 | opcode; hdr[1] = 0x80 | 127; hdr.writeUInt32BE(Math.floor(len / 0x100000000), 2); hdr.writeUInt32BE(len >>> 0, 6); }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
  sock.write(Buffer.concat([hdr, mask, masked]));
}

function openTunneledWebSocket({ proxyUrl, targetHost, targetPort = 443, wsPath, headers = {}, timeoutMs = 12000 }) {
  return new Promise((resolve, reject) => {
    const pu = new URL(proxyUrl);
    let settled = false;
    let tlsSock = null;
    const rawSock = net.connect(Number(pu.port) || 80, pu.hostname);
    const fail = (err) => { if (!settled) { settled = true; clearTimeout(tm); try { tlsSock && tlsSock.destroy(); } catch {} try { rawSock.destroy(); } catch {} reject(err instanceof Error ? err : Error(String(err))); } };
    const tm = setTimeout(() => fail(Error('CONNECT/WS handshake timeout')), timeoutMs);
    rawSock.once('error', fail);
    rawSock.once('connect', () => {
      rawSock.write('CONNECT ' + targetHost + ':' + targetPort + ' HTTP/1.1\r\nHost: ' + targetHost + ':' + targetPort + '\r\n\r\n');
      let hdrBuf = '';
      const onProxyData = (chunk) => {
        hdrBuf += chunk.toString('latin1');
        const idx = hdrBuf.indexOf('\r\n\r\n');
        if (idx < 0) { if (hdrBuf.length > 8192) fail(Error('proxy response header too large')); return; }
        rawSock.removeListener('data', onProxyData);
        const statusLine = hdrBuf.slice(0, hdrBuf.indexOf('\r\n'));
        if (!/^HTTP\/1\.[01]\s+200\b/i.test(statusLine)) return fail(Error('proxy CONNECT failed: ' + statusLine));
        const extra = hdrBuf.slice(idx + 4);
        if (extra) rawSock.unshift(Buffer.from(extra, 'latin1'));
        tlsSock = tls.connect({ socket: rawSock, servername: targetHost });
        tlsSock.once('error', fail);
        tlsSock.once('secureConnect', () => {
          const lines = ['GET ' + wsPath + ' HTTP/1.1', 'Host: ' + targetHost, 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Key: ' + crypto.randomBytes(16).toString('base64'), 'Sec-WebSocket-Version: 13'];
          for (const [k, v] of Object.entries(headers)) lines.push(k + ': ' + v);
          tlsSock.write(lines.join('\r\n') + '\r\n\r\n');
          let wsHdr = Buffer.alloc(0);
          const onUpgradeData = (chunk) => {
            wsHdr = Buffer.concat([wsHdr, chunk]);
            const endIdx = wsHdr.indexOf('\r\n\r\n');
            if (endIdx < 0) { if (wsHdr.length > 16384) fail(Error('WS upgrade header too large')); return; }
            tlsSock.removeListener('data', onUpgradeData);
            const firstLine = wsHdr.subarray(0, endIdx).toString('latin1').split('\r\n')[0] || '';
            if (!/^HTTP\/1\.1\s+101\b/i.test(firstLine)) return fail(Error('WS upgrade rejected: ' + firstLine));
            const leftover = wsHdr.subarray(endIdx + 4);
            clearTimeout(tm); settled = true;
            const ws = {
              readyState: 1, onmessage: null, onerror: null, onclose: null,
              send(text) { if (this.readyState === 1) sendFrame(tlsSock, 0x1, Buffer.from(String(text), 'utf8')); },
              close(code = 1000, reason = '') {
                if (this.readyState >= 2) return;
                this.readyState = 2;
                try { const rb = Buffer.from(String(reason || '').slice(0, 100), 'utf8'); const p = Buffer.alloc(2 + rb.length); p.writeUInt16BE(code, 0); rb.copy(p, 2); sendFrame(tlsSock, 0x8, p); } catch {}
                try { tlsSock.end(); } catch {}
              },
            };
            let rx = Buffer.alloc(0), fragOpcode = 0, fragChunks = [];
            const emitClose = (c, r) => { if (ws.readyState === 3) return; ws.readyState = 3; if (typeof ws.onclose === 'function') ws.onclose({ code: c || 1006, reason: String(r || '') }); };
            const handleBuf = (data) => {
              if (data && data.length) rx = Buffer.concat([rx, data]);
              while (rx.length >= 2) {
                const b0 = rx[0], b1 = rx[1], fin = (b0 & 0x80) !== 0, opcode = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
                let len = b1 & 0x7f, off = 2;
                if (len === 126) { if (rx.length < 4) return; len = rx.readUInt16BE(2); off = 4; }
                else if (len === 127) { if (rx.length < 10) return; len = rx.readUInt32BE(2) * 0x100000000 + rx.readUInt32BE(6); off = 10; }
                if (masked) off += 4;
                if (rx.length < off + len) return;
                let payload = rx.subarray(off, off + len);
                if (masked) { const mk = rx.subarray(off - 4, off), un = Buffer.allocUnsafe(len); for (let i = 0; i < len; i++) un[i] = payload[i] ^ mk[i & 3]; payload = un; }
                rx = rx.subarray(off + len);
                if (opcode === 0x9) { if (ws.readyState === 1) { try { sendFrame(tlsSock, 0xA, payload); } catch {} } continue; }
                if (opcode === 0xA) continue;
                if (opcode === 0x8) { const c = payload.length >= 2 ? payload.readUInt16BE(0) : 1000; const r = payload.length > 2 ? payload.subarray(2).toString('utf8') : ''; try { tlsSock.end(); } catch {} emitClose(c, r); return; }
                if (opcode === 0x0) { if (fragChunks.length) fragChunks.push(Buffer.from(payload)); if (fin && fragChunks.length) { const full = Buffer.concat(fragChunks), op = fragOpcode; fragChunks = []; fragOpcode = 0; if ((op === 0x1 || op === 0x2) && typeof ws.onmessage === 'function') ws.onmessage({ data: full.toString('utf8') }); } }
                else if (opcode === 0x1 || opcode === 0x2) { if (fin) { if (typeof ws.onmessage === 'function') ws.onmessage({ data: payload.toString('utf8') }); } else { fragOpcode = opcode; fragChunks = [Buffer.from(payload)]; } }
              }
            };
            tlsSock.on('data', handleBuf);
            tlsSock.on('error', (e) => { if (typeof ws.onerror === 'function') ws.onerror({ message: String((e && e.message) || e) }); emitClose(1006, (e && e.message) || 'tls error'); });
            tlsSock.on('close', () => emitClose(1000, 'socket closed'));
            resolve(ws);
            if (leftover && leftover.length) handleBuf(leftover);
          };
          tlsSock.on('data', onUpgradeData);
        });
      };
      rawSock.on('data', onProxyData);
    });
  });
}

function readKeyFromEnvFile(varName) {
  try {
    if (!fs.existsSync(ENV_FILE)) return '';
    const txt = fs.readFileSync(ENV_FILE, 'utf8');
    const m = new RegExp('^' + varName + '=(.*)$', 'm').exec(txt);
    return m ? m[1].trim().replace(/^['"]|['"]$/g, '') : '';
  } catch { return ''; }
}

function createStarDiveLive(opts = {}) {
  const getEnv = (k, d = '') => String(process.env[k] || d).trim();
  const aistudioModel = (opts.aistudioModel || getEnv('STARDIVE_AISTUDIO_MODEL') || DEFAULT_AISTUDIO_MODEL).trim();
  const aistudioBaseUrl = (opts.aistudioBaseUrl || getEnv('STARDIVE_AISTUDIO_BASE_URL') || readKeyFromEnvFile('STARDIVE_AISTUDIO_BASE_URL')).trim().replace(/\/+$/, '');
  const aistudioProxy = (opts.aistudioProxy || getEnv('STARDIVE_AISTUDIO_PROXY') || DEFAULT_AISTUDIO_PROXY).trim();
  const vertexModel = (opts.model || getEnv('STARDIVE_LIVE_MODEL') || DEFAULT_VERTEX_MODEL).trim();
  const vertexLocation = (opts.location || getEnv('STARDIVE_LIVE_LOCATION') || DEFAULT_VERTEX_LOCATION).trim();
  const project = (opts.project || getEnv('GOOGLE_CLOUD_PROJECT') || getEnv('GCLOUD_PROJECT') || '').trim();
  const credPath = (opts.credPath || getEnv('GOOGLE_APPLICATION_CREDENTIALS') || '').trim();
  let tokenCache = { token: '', expAt: 0 };
  const sessions = new Map();

  function getAiStudioKey() {
    const k = getEnv('GEMINI_API_KEY') || readKeyFromEnvFile('GEMINI_API_KEY');
    return (!k || k.startsWith('oc-sent-')) ? '' : k;
  }
  function getRelaySecret() {
    const s = getEnv('EMBED_PROXY_SECRET') || readKeyFromEnvFile('EMBED_PROXY_SECRET');
    return (!s || s.startsWith('oc-sent-')) ? '' : s;
  }
  function vertexAvailable() {
    if (!project) return { available: false, reason: '未配置 GOOGLE_CLOUD_PROJECT' };
    if (!credPath) return { available: false, reason: '未配置 GOOGLE_APPLICATION_CREDENTIALS' };
    if (!fs.existsSync(credPath)) return { available: false, reason: '凭据文件不存在' };
    return { available: true, reason: '' };
  }
  function info() {
    const hasKey = !!getAiStudioKey(), hasRelay = !!(hasKey && aistudioBaseUrl && getRelaySecret()), vx = vertexAvailable(), preferProxy = hasKey && !!aistudioProxy;
    const preferAiStudio = hasRelay || preferProxy;
    const provider = hasRelay ? 'google-aistudio-via-sgp-relay' : (preferProxy ? 'google-aistudio-via-cua-flow' : 'google-vertex');
    const location = hasRelay ? ('wss:' + aistudioBaseUrl) : (preferProxy ? ('relay:' + aistudioProxy) : vertexLocation);
    return {
      available: preferAiStudio || vx.available,
      provider,
      project: preferAiStudio ? 'AI Studio' : (project || ''),
      location,
      model: preferAiStudio ? aistudioModel : vertexModel,
      reason: preferAiStudio ? '' : (hasKey ? '未配置中转代理' : vx.reason),
      aistudio: { hasKey, baseUrl: aistudioBaseUrl, hasRelaySecret: !!getRelaySecret(), proxy: aistudioProxy, model: aistudioModel, envFile: ENV_FILE },
      vertex: { available: vx.available, location: vertexLocation, model: vertexModel, reason: vx.reason },
    };
  }
  async function getAccessToken() {
    const now = Date.now();
    if (tokenCache.token && now < tokenCache.expAt - 60000) return tokenCache.token;
    const cred = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    let params;
    if (cred.type === 'service_account') {
      const iat = Math.floor(now / 1000), b64u = o => Buffer.from(JSON.stringify(o)).toString('base64url');
      const hdr = b64u({ alg: 'RS256', typ: 'JWT' });
      const pay = b64u({ iss: cred.client_email, scope: 'https://www.googleapis.com/auth/cloud-platform', aud: 'https://oauth2.googleapis.com/token', iat, exp: iat + 3600 });
      const sig = crypto.createSign('RSA-SHA256').update(hdr + '.' + pay).sign(cred.private_key, 'base64url');
      params = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: hdr + '.' + pay + '.' + sig });
    } else if (cred.type === 'authorized_user') {
      params = new URLSearchParams({ client_id: cred.client_id, client_secret: cred.client_secret, refresh_token: cred.refresh_token, grant_type: 'refresh_token' });
    } else throw Error('不支持的 GCP 凭据类型：' + (cred.type || 'unknown'));
    const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: params });
    const j = await r.json();
    if (!r.ok || !j.access_token) throw Error('获取 Vertex OAuth token 失败（HTTP ' + r.status + '）');
    tokenCache = { token: j.access_token, expAt: now + (Number(j.expires_in) || 3500) * 1000 };
    return tokenCache.token;
  }
  function emit(sess, event, payload) {
    if (!sess) return;
    const line = 'event: ' + event + '\ndata: ' + JSON.stringify(payload || {}) + '\n\n';
    if (sess.res && !sess.res.writableEnded) { try { sess.res.write(line); } catch {} }
    else if (event === 'ready' || event === 'error' || event === 'closed') { if (sess.pending.length < 16) sess.pending.push(line); }
  }
  function closeSession(sid, reason = 'closed') {
    const sess = sessions.get(sid); if (!sess) return false;
    sessions.delete(sid); clearInterval(sess.heartbeat); clearTimeout(sess.disconnectTimer); clearTimeout(sess.idleTimer);
    try { if (sess.ws && (sess.ws.readyState === 0 || sess.ws.readyState === 1)) sess.ws.close(1000, reason); } catch {}
    emit(sess, 'closed', { sid, reason });
    if (sess.res && !sess.res.writableEnded) { try { sess.res.end(); } catch {} }
    return true;
  }
  function touch(sess) { sess.lastActive = Date.now(); clearTimeout(sess.idleTimer); sess.idleTimer = setTimeout(() => closeSession(sess.sid, 'idle timeout'), SESSION_IDLE_MS); }
  function handleUpstreamJson(sess, j) {
    if (j.setupComplete) { sess.ready = true; emit(sess, 'ready', { sid: sess.sid, model: sess.model, location: sess.location, provider: sess.provider, sessionId: j.setupComplete.sessionId || '' }); return; }
    if (j.toolCall && Array.isArray(j.toolCall.functionCalls)) { for (const fc of j.toolCall.functionCalls) emit(sess, 'tool_call', { id: fc.id || '', name: fc.name || '', args: fc.args || {} }); return; }
    if (j.toolCallCancellation) { emit(sess, 'tool_cancel', { ids: j.toolCallCancellation.ids || [] }); return; }
    if (j.goAway) { emit(sess, 'error', { message: 'Live 会话即将断开（goAway），请重试' }); return; }
    const sc = j.serverContent; if (!sc) return;
    if (sc.inputTranscription && sc.inputTranscription.text) emit(sess, 'input_transcript', { text: String(sc.inputTranscription.text) });
    if (sc.outputTranscription && sc.outputTranscription.text) emit(sess, 'output_transcript', { text: String(sc.outputTranscription.text) });
    if (sc.modelTurn && Array.isArray(sc.modelTurn.parts) && sess.speakReplies) { for (const part of sc.modelTurn.parts) { const il = part && part.inlineData; if (il && il.data && String(il.mimeType || '').startsWith('audio/pcm')) emit(sess, 'audio_out', { data: il.data, mimeType: il.mimeType }); } }
    if (sc.interrupted) emit(sess, 'interrupted', {});
    if (sc.turnComplete) emit(sess, 'turn_complete', {});
  }
  async function openSession({ provider, model, location, modelPath, wsFactory, speakReplies }) {
    while (sessions.size >= MAX_SESSIONS) closeSession([...sessions.keys()][0], 'evicted');
    const sid = 'sdl-' + Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
    const sess = { sid, provider, model, location, speakReplies: !!speakReplies, ws: null, res: null, pending: [], ready: false, lastActive: Date.now(), heartbeat: null, disconnectTimer: null, idleTimer: null };
    sessions.set(sid, sess); touch(sess);
    return await new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, v) => { if (settled) return; settled = true; clearTimeout(tm); fn(v); };
      const tm = setTimeout(() => { closeSession(sid, 'setup timeout'); done(reject, Error(provider + ' 握手超时（12s）')); }, 12000);
      Promise.resolve().then(wsFactory).then((ws) => {
        if (settled) { try { ws.close(); } catch {} return; }
        sess.ws = ws;
        const sendSetup = () => ws.send(JSON.stringify(buildSetupPayload(modelPath)));
        ws.onmessage = async (ev) => { try { const raw = typeof ev.data === 'string' ? ev.data : (ev.data && typeof ev.data.text === 'function' ? await ev.data.text() : Buffer.from(await ev.data.arrayBuffer()).toString('utf8')); const j = JSON.parse(raw); if (j.setupComplete) { handleUpstreamJson(sess, j); done(resolve, { ok: true, sid, provider, model, location, sessionId: j.setupComplete.sessionId || '' }); return; } handleUpstreamJson(sess, j); } catch (err) { emit(sess, 'error', { message: '解析 Live 消息失败：' + (err && err.message || err) }); } };
        ws.onerror = (ev) => { const msg = String((ev && ev.message) || 'Live WebSocket 连接异常'); emit(sess, 'error', { message: msg }); if (!settled) done(reject, Error(msg)); };
        ws.onclose = (ev) => { const reason = (ev && ev.reason) ? String(ev.reason) : ('code ' + (ev && ev.code || 0)); if (!settled) { sessions.delete(sid); clearTimeout(sess.idleTimer); done(reject, Error(provider + ' 断开：' + reason)); return; } closeSession(sid, reason); };
        if (ws.readyState === 1) sendSetup(); else ws.onopen = sendSetup;
      }).catch((err) => { sessions.delete(sid); clearTimeout(sess.idleTimer); done(reject, err); });
    });
  }
  async function start({ speakReplies = false } = {}) {
    const key = getAiStudioKey(); let fallbackReason = '';
    const relaySecret = getRelaySecret();
    if (key && aistudioBaseUrl && relaySecret) {
      const wsUrl = aistudioBaseUrl.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:') + DEFAULT_AISTUDIO_PATH;
      try { return await openSession({ provider: 'google-aistudio-via-sgp-relay', model: aistudioModel, location: 'wss:' + aistudioBaseUrl, modelPath: 'models/' + aistudioModel, speakReplies, wsFactory: () => new WebSocket(wsUrl, { headers: { 'X-Proxy-Auth': relaySecret, 'x-goog-api-key': key } }) }); }
      catch (e) { fallbackReason = String((e && e.message) || e); }
    }
    if (key && aistudioProxy) {
      try { return await openSession({ provider: 'google-aistudio-via-cua-flow', model: aistudioModel, location: 'relay:' + aistudioProxy, modelPath: 'models/' + aistudioModel, speakReplies, wsFactory: () => openTunneledWebSocket({ proxyUrl: aistudioProxy, targetHost: DEFAULT_AISTUDIO_HOST, targetPort: 443, wsPath: DEFAULT_AISTUDIO_PATH, headers: { 'x-goog-api-key': key }, timeoutMs: 12000 }) }); }
      catch (e) { fallbackReason = (fallbackReason ? (fallbackReason + '; ') : '') + String((e && e.message) || e); }
    }
    const vx = vertexAvailable();
    if (!vx.available) throw Error((fallbackReason ? ('AI Studio 失败(' + fallbackReason + ')，且 ') : '') + 'Vertex 不可用：' + vx.reason);
    const tok = await getAccessToken(), host = vertexLocation === 'global' ? 'aiplatform.googleapis.com' : (vertexLocation + '-aiplatform.googleapis.com');
    const r = await openSession({ provider: 'google-vertex', model: vertexModel, location: vertexLocation, modelPath: 'projects/' + project + '/locations/' + vertexLocation + '/publishers/google/models/' + vertexModel, speakReplies, wsFactory: () => new WebSocket('wss://' + host + '/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent', { headers: { Authorization: 'Bearer ' + tok } }) });
    if (fallbackReason) r.fallbackFrom = fallbackReason;
    return r;
  }
  function attachEvents(sid, req, res) {
    const sess = sessions.get(sid); if (!sess) { res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ error: 'Live 会话不存在或已关闭' })); return; }
    clearTimeout(sess.disconnectTimer); sess.disconnectTimer = null;
    if (sess.res && !sess.res.writableEnded) { try { sess.res.end(); } catch {} }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(': connected\n\n'); sess.res = res;
    while (sess.pending.length) { try { res.write(sess.pending.shift()); } catch {} }
    if (sess.ready) emit(sess, 'ready', { sid: sess.sid, model: sess.model, location: sess.location, provider: sess.provider });
    clearInterval(sess.heartbeat); sess.heartbeat = setInterval(() => { if (sess.res && !sess.res.writableEnded) { try { sess.res.write(': ping\n\n'); } catch {} } }, 15000);
    req.on('close', () => { if (sess.res !== res) return; sess.res = null; clearInterval(sess.heartbeat); sess.heartbeat = null; clearTimeout(sess.disconnectTimer); sess.disconnectTimer = setTimeout(() => closeSession(sid, 'sse disconnected'), SSE_DISCONNECT_GRACE_MS); });
  }
  function pushAudio({ sid, data, mimeType = 'audio/pcm;rate=16000', speakReplies }) {
    const sess = sessions.get(sid); if (!sess || !sess.ws || sess.ws.readyState !== 1) throw Error('Live 会话未就绪');
    if (typeof speakReplies === 'boolean') sess.speakReplies = speakReplies;
    if (typeof data !== 'string' || !data) return { ok: true, skipped: true };
    if (data.length > MAX_AUDIO_B64) throw Error('音频分片过大');
    touch(sess); sess.ws.send(JSON.stringify({ realtimeInput: { audio: { data, mimeType: String(mimeType || 'audio/pcm;rate=16000') } } })); return { ok: true };
  }
  function sendToolResponse({ sid, id, name, response }) {
    const sess = sessions.get(sid); if (!sess || !sess.ws || sess.ws.readyState !== 1) return { ok: false, error: 'session closed' };
    touch(sess); sess.ws.send(JSON.stringify({ toolResponse: { functionResponses: [{ id: String(id || ''), name: String(name || 'run_stardive_instruction'), response: response && typeof response === 'object' ? response : { result: String(response || 'ok') } }] } })); return { ok: true };
  }
  function stop({ sid } = {}) { if (sid) return { ok: true, closed: closeSession(sid, 'user stop') }; let n = 0; for (const k of [...sessions.keys()]) if (closeSession(k, 'stop all')) n++; return { ok: true, closedCount: n }; }
  function shutdown() { for (const k of [...sessions.keys()]) closeSession(k, 'server shutdown'); }
  return { info, start, attachEvents, pushAudio, sendToolResponse, stop, shutdown };
}

module.exports = createStarDiveLive;
