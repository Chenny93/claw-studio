// Claw Studio ↔ 官方 OpenClaw（新版网关）连接器
// 按官方 @openclaw/gateway-client 契约：持久 Ed25519 设备身份 + 宿主签名 + 设备 token 存储
// 首次连接会产生配对请求，需要用户在本机执行 `openclaw devices approve <id>` 批准。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { GatewayClient } from '@openclaw/gateway-client';

const R = process.env.CS_RUNTIME || (process.platform === 'win32' ? 'D:\\claw-runtime' : '/opt/claw-runtime');
const DIR = path.join(R, 'state', 'claw-studio');
const ID_FILE = path.join(DIR, 'device-identity.json');
const TOK_FILE = path.join(DIR, 'device-token.json');
fs.mkdirSync(DIR, { recursive: true });

function readEnv() {
  const out = {};
  try { for (const l of fs.readFileSync(path.join(R, 'state', '.env'), 'utf8').split(/\r?\n/)) { const m = l.match(/^([^=]+)=(.*)$/); if (m) out[m[1]] = m[2]; } } catch {}
  return out;
}
const rawPub = pem => crypto.createPublicKey(pem).export({ format: 'jwk' }).x;          // base64url 32 字节
const fingerprint = pem => crypto.createHash('sha256').update(Buffer.from(rawPub(pem), 'base64url')).digest('hex');

function loadOrCreateIdentity() {
  try { const j = JSON.parse(fs.readFileSync(ID_FILE, 'utf8')); if (j.deviceId === fingerprint(j.publicKeyPem)) return j; } catch {}
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const id = { deviceId: fingerprint(publicKeyPem), publicKeyPem, privateKeyPem, createdAtMs: Date.now() };
  fs.writeFileSync(ID_FILE, JSON.stringify(id, null, 2), { mode: 0o600 });
  return id;
}
const readTok = () => { try { return JSON.parse(fs.readFileSync(TOK_FILE, 'utf8')); } catch { return {}; } };
const writeTok = o => fs.writeFileSync(TOK_FILE, JSON.stringify(o, null, 2), { mode: 0o600 });
const tokKey = (d, r) => d + '|' + r;

export const SCOPES = ['operator.read', 'operator.write', 'operator.approvals', 'operator.admin'];

export function createNewGateway({ port = 28816, onEvent, log = () => {} } = {}) {
  const identity = loadOrCreateIdentity();
  const state = { status: 'idle', hello: null, pairing: null, error: null, deviceId: identity.deviceId };
  let client = null, ready = null, resolveReady, rejectReady;
  const listeners = new Set(); if (onEvent) listeners.add(onEvent);

  const hostDeps = {
    loadOrCreateDeviceIdentity: () => ({ deviceId: identity.deviceId, publicKeyPem: identity.publicKeyPem, privateKeyPem: identity.privateKeyPem }),
    signDevicePayload: (privPem, payload) => crypto.sign(null, Buffer.from(payload, 'utf8'), crypto.createPrivateKey(privPem)).toString('base64url'),
    publicKeyRawBase64UrlFromPem: pem => rawPub(pem),
    loadDeviceAuthToken: ({ deviceId, role }) => readTok()[tokKey(deviceId, role)] || null,
    storeDeviceAuthToken: ({ deviceId, role, token, scopes, expectedToken }) => {
      const all = readTok(), k = tokKey(deviceId, role), cur = all[k] && all[k].token;
      if (expectedToken === null && cur) return; if (typeof expectedToken === 'string' && cur !== expectedToken) return;
      all[k] = { token, scopes }; writeTok(all);
    },
    clearDeviceAuthToken: ({ deviceId, role, expectedToken }) => {
      const all = readTok(), k = tokKey(deviceId, role);
      if (typeof expectedToken === 'string' && all[k] && all[k].token !== expectedToken) return;
      delete all[k]; writeTok(all);
    },
    logDebug: m => log('debug', m), logError: m => log('error', m),
  };

  function connect() {
    if (ready) return ready;
    ready = new Promise((res, rej) => { resolveReady = res; rejectReady = rej; });
    const env = readEnv();
    state.status = 'connecting'; state.error = null;
    client = new GatewayClient({
      url: 'ws://127.0.0.1:' + port, origin: 'http://127.0.0.1:' + port,
      token: env.OPENCLAW_GATEWAY_TOKEN,
      clientName: 'webchat-ui', clientDisplayName: 'Claw Studio', clientVersion: '1.2.0',
      mode: 'webchat', role: 'operator', scopes: SCOPES, platform: process.platform === 'win32' ? 'win32' : process.platform, deviceFamily: 'desktop',
      caps: ['tool-events', 'exec-approvals', 'approvals'],
      minProtocol: 4, maxProtocol: 4,
      hostDeps,
      onHelloOk: h => { state.status = 'ready'; state.hello = h; state.pairing = null; resolveReady(h); },
      onConnectError: e => {
        const d = e && (e.details || (e.error && e.error.details)) || {};
        if (d.code === 'PAIRING_REQUIRED' || /PAIRING_REQUIRED|not paired/i.test(String(e && e.message))) {
          state.status = 'pairing'; state.pairing = { requestId: d.requestId || null, deviceId: d.deviceId || identity.deviceId };
        } else { state.status = 'error'; }
        state.error = String(e && e.message || e);
        log('error', 'connect: ' + state.error + ' ' + JSON.stringify(d));
      },
      onReconnectPaused: info => { state.status = info.detailCode === 'PAIRING_REQUIRED' ? 'pairing' : 'paused'; state.error = info.reason; },
      onClose: (code, reason) => { if (state.status === 'ready') state.status = 'connecting'; },
      onEvent: f => { for (const l of listeners) { try { l(f); } catch {} } },
    });
    client.start();
    return ready;
  }
  return {
    state, connect, identity: { deviceId: identity.deviceId },
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async call(method, params, timeoutMs) { await connect(); return client.request(method, params || {}, timeoutMs ? { timeoutMs } : undefined); },
    stop() { try { client && client.stop(); } catch {} client = null; ready = null; state.status = 'idle'; },
  };
}
