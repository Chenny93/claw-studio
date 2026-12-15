// Attachment / path-line parsing shared by server.js and backend-new.js (Windows + Linux).
'use strict';
const fs = require('fs');
const path = require('path');
const IMG_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;
const ABS_PATH_RE = /^(?:\/|[A-Za-z]:[\\/])/;
const DEFAULT_RT = process.env.CS_RUNTIME || (process.platform === 'win32' ? 'D:\\claw-runtime' : '/opt/claw-runtime');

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

module.exports = { IMG_EXT, ABS_PATH_RE, splitAttached, findImagePaths, resolveImagePath };
