// Images. Thread images live on disk; images seen while watching other sessions only in memory.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { dirs } from './config.mjs';

export const TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
export const mimeOf = name => Object.entries(TYPES).find(([, ext]) => name.toLowerCase().replace(/jpeg$/, 'jpg').endsWith('.' + ext))?.[0];

const mem = new Map();
let memBytes = 0;
const MEM_MAX = 96 << 20;
const nameOf = (buf, type) => `${crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32)}.${TYPES[type] || 'png'}`;

export function saveBlob(b64, type) {
  const buf = Buffer.from(b64, 'base64'), name = nameOf(buf, type), file = path.join(dirs.blobs, name);
  if (!fs.existsSync(file)) fs.writeFileSync(file, buf, { mode: 0o600 });
  return name;
}
export function holdBlob(b64, type) {
  const buf = Buffer.from(b64, 'base64'), name = nameOf(buf, type);
  if (!mem.has(name)) {
    mem.set(name, buf); memBytes += buf.length;
    for (const [k, v] of mem) { if (memBytes <= MEM_MAX) break; mem.delete(k); memBytes -= v.length; }
  }
  return name;
}
export function readBlob(name) {
  if (!/^[0-9a-f]{32}\.(png|jpg|webp|gif)$/.test(name)) return null;
  if (mem.has(name)) return mem.get(name);
  try { return fs.readFileSync(path.join(dirs.blobs, name)); } catch { return null; }
}
