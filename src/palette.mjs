// Follows the desktop's palette file (https://github.com/Tjabooo/pattern writes one) and pushes every change.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
const run = promisify(execFile);

const fallback = {
  id: 'loom', name: 'loom', light: false,
  colors: { bg: '#14120f', panel: '#1c1915', raised: '#26221d', line: '#3a342c', fg: '#e6dfd3', subtext: '#b5ab9b', dim: '#7d7466',
    accent: '#e0a458', accent2: '#8fb8a8', alert: '#e5675f', ok: '#9cc088', info: '#8aa9d6', on_accent: '#14120f', faint: '#4a4339',
    deep: '#b57a2f', soft: '#edc58f', warn: '#e8c55b', shadow: '#0b0a08' },
  term: ['#3a342c', '#e5675f', '#9cc088', '#e8c55b', '#8aa9d6', '#c79ac9', '#7fc2c2', '#e6dfd3', '#7d7466', '#ee8a83', '#b4d3a3', '#f0d584', '#a6bfe2', '#d6b3d8', '#9dd3d3', '#f4efe6'],
};
const HEX = /^#[0-9a-f]{6}([0-9a-f]{2})?$/i;
export function sanitize(p) {
  const colors = { ...fallback.colors };
  for (const k of Object.keys(colors)) if (HEX.test(p?.colors?.[k])) colors[k] = p.colors[k];
  const term = fallback.term.map((c, i) => (HEX.test(p?.term?.[i]) ? p.term[i] : c));
  return { id: String(p?.id || 'loom'), name: String(p?.name || 'loom'), light: !!p?.light, colors, term };
}

export function followPalette(file, onChange) {
  let current = fallback, last = '';
  const read = () => {
    let raw; try { raw = fs.readFileSync(file, 'utf8'); } catch { return; }
    if (raw === last) return;
    try { current = sanitize(JSON.parse(raw)); last = raw; onChange(current); } catch { /* half written: the next event has the rest */ }
  };
  read();
  let timer, watcher;
  const later = () => { clearTimeout(timer); timer = setTimeout(read, 60); };
  const watch = () => {
    watcher?.close(); watcher = null;
    try { watcher = fs.watch(path.dirname(file), later); watcher.on('error', () => { watcher = null; }); } catch {}
  };
  watch();
  // Slow safety net for a folder that was replaced or did not exist yet.
  setInterval(() => { read(); if (!watcher) watch(); }, 5000).unref();
  return () => current;
}

const bin = () => [path.join(os.homedir(), '.local/bin/pattern'), '/usr/local/bin/pattern', '/usr/bin/pattern'].find(p => fs.existsSync(p));
export async function themes() {
  if (!bin()) return [];
  try {
    const { stdout } = await run(bin(), ['list'], { timeout: 8000 });
    return stdout.split('\n').map(l => l.match(/^(\*)?\s+(\S+)\s{2,}(.+?)\s{2,}(.*)$/)).filter(Boolean).map(m => ({ id: m[2], name: m[3], about: m[4], on: !!m[1] }));
  } catch { return []; }
}
export async function setTheme(id) {
  if (!(await themes()).some(t => t.id === id)) throw new Error('no such theme');
  await run(bin(), ['set', id, '-q'], { timeout: 60000 });
}
