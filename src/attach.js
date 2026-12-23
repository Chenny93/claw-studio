// Attachment / path-line parsing shared by server.js and backend-new.js (Windows + Linux).
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const IMG_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;
const ABS_PATH_RE = /^(?:\/|[A-Za-z]:[\\/])/;
const DEFAULT_RT = process.env.CS_RUNTIME || (process.platform === 'win32' ? 'D:\\claw-runtime' : '/opt/claw-runtime');
const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

// Map legacy Windows attachment paths to their migrated Linux locations when needed.
function resolveImagePath(p, runtimeDir = DEFAULT_RT) {
  try { if (fs.statSync(p).isFile()) return p; } catch {}
  if (!/^[A-Za-z]:[\\/]/.test(p)) return p;
  const win = p.replace(/\\/g, '/');
  let m = win.match(/^[A-Za-z]:\/claw-runtime\/(.*)$/i);
  if (m) {
    const cand = path.join(runtimeDir, ...m[1].split('/'));
    try { if (fs.statSync(cand).isFile()) return cand; } catch {}
  }
  m = win.match(/^[A-Za-z]:\/.*\/uploads\/([^/]+)$/i);
  if (m) {
    const cand = path.join(runtimeDir, 'state', 'claw-studio', 'uploads', m[1]);
    try { if (fs.statSync(cand).isFile()) return cand; } catch {}
  }
  return p;
}

function splitAttached(t) {
  const i = t.indexOf('[Attached files]');
  if (i < 0) return { text: t, files: [] };
  const files = t.slice(i + 16).split('\n').map(s => s.trim()).filter(s => ABS_PATH_RE.test(s));
  return { text: t.slice(0, i).trim(), files };
}

function findImagePaths(t) {
  const out = new Set();
  const re = /(?:MEDIA:)?((?:\/|[A-Za-z]:[\\/])[^\r\n"'<>|*?]+?\.(?:png|jpe?g|gif|webp|bmp))/gi;
  let m;
  while ((m = re.exec(t))) {
    const cand = /^[A-Za-z]:/.test(m[1]) ? m[1].replace(/\\\\/g, '\\') : m[1];
    const resolved = resolveImagePath(cand);
    try { if (fs.statSync(resolved).isFile()) out.add(resolved); } catch {}
  }
  return [...out];
}

function resolveUploadedRef(ref, allowedRoot) {
  if (!ref || typeof ref.path !== 'string' || !ref.path) return null;
  const root = path.resolve(allowedRoot);
  const abs = path.resolve(ref.path);
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  let st;
  try { st = fs.statSync(abs); } catch { return null; }
  if (!st.isFile()) return null;
  try {
    const realRoot = fs.realpathSync(root);
    const realAbs = fs.realpathSync(abs);
    const realRel = path.relative(realRoot, realAbs);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) return null;
  } catch { return null; }
  const name = String(ref.name || path.basename(abs)).replace(/[\r\n]/g, ' ').slice(0, 200) || 'file';
  const mime = String(ref.mime || 'application/octet-stream').slice(0, 160) || 'application/octet-stream';
  return { name, mime, size: st.size, path: abs };
}

function fileSizeOrNull(p) {
  try { const st = fs.statSync(p); return st.isFile() ? st.size : null; } catch { return null; }
}

function streamUpload(req, res, { rootDir, name, mime, safeName, maxBytes = MAX_UPLOAD_BYTES, send }) {
  const rawName = String(name || 'file');
  const cleanName = (safeName ? safeName(rawName) : rawName.replace(/[\\/:*?"<>|\r\n]/g, '_').slice(-120)) || 'file';
  const cleanMime = String(mime || 'application/octet-stream').slice(0, 160) || 'application/octet-stream';
  const contentLen = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    req.resume();
    return send(res, 413, { error: '单个附件超过 ' + Math.round(maxBytes / 1048576) + ' MB 上限' });
  }
  const stagedDir = path.join(path.resolve(rootDir), 'staged');
  fs.mkdirSync(stagedDir, { recursive: true });
  const dest = path.join(stagedDir, crypto.randomUUID() + '-' + cleanName);
  const ws = fs.createWriteStream(dest, { flags: 'wx' });
  let bytes = 0;
  let finished = false;
  const cleanup = () => { try { fs.unlinkSync(dest); } catch {} };
  const fail = (code, msg) => {
    if (finished) return;
    finished = true;
    try { ws.destroy(); } catch {}
    cleanup();
    if (!res.headersSent) send(res, code, { error: msg });
  };
  req.on('aborted', () => fail(499, '上传已中断'));
  req.on('error', e => fail(500, '上传失败：' + (e && e.message || e)));
  ws.on('error', e => fail(500, '写入附件失败：' + (e && e.message || e)));
  req.on('data', chunk => {
    if (finished) return;
    bytes += chunk.length;
    if (bytes > maxBytes) {
      req.destroy();
      fail(413, '单个附件超过 ' + Math.round(maxBytes / 1048576) + ' MB 上限');
      return;
    }
    if (!ws.write(chunk)) req.pause();
  });
  ws.on('drain', () => { if (!finished) req.resume(); });
  req.on('end', () => {
    if (finished) return;
    ws.end(() => {
      if (finished) return;
      finished = true;
      send(res, 200, { ok: true, name: rawName.slice(0, 200) || cleanName, mime: cleanMime, size: bytes, path: dest });
    });
  });
}

module.exports = { IMG_EXT, ABS_PATH_RE, MAX_UPLOAD_BYTES, splitAttached, findImagePaths, resolveImagePath, resolveUploadedRef, fileSizeOrNull, streamUpload };
