// Attachment / path-line parsing shared by server.js and backend-new.js (Windows + Linux).
'use strict';
const fs = require('fs');
const IMG_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;
const ABS_PATH_RE = /^(?:\/|[A-Za-z]:[\\/])/;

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
    try { if (fs.statSync(cand).isFile()) out.add(cand); } catch {}
  }
  return [...out];
}

module.exports = { IMG_EXT, ABS_PATH_RE, splitAttached, findImagePaths };
