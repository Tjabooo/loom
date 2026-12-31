// What changed in a folder: committed since a base commit, uncommitted, and brand new files.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';

export const git = (cwd, ...args) => new Promise((res, rej) =>
  execFile('git', ['--no-optional-locks', '-C', cwd, ...args], { maxBuffer: 48 << 20, timeout: 20000, env: { ...process.env, LC_ALL: 'C' } },
    (e, out) => (e ? rej(e) : res(out))));

const MAX_LINES = 1500, MAX_NEW_FILES = 150, MAX_NEW_BYTES = 256 << 10;

function parse(diff) {
  const files = [];
  let f = null, h = null;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      f = { path: line.slice(line.lastIndexOf(' b/') + 3), status: 'M', add: 0, del: 0, hunks: [] };
      files.push(f); h = null;
    } else if (!f) continue;
    else if (!h && line.startsWith('new file')) f.status = 'A';
    else if (!h && line.startsWith('deleted file')) f.status = 'D';
    else if (!h && line.startsWith('rename from ')) { f.status = 'R'; f.from = line.slice(12); }
    else if (!h && line.startsWith('+++ b/')) f.path = line.slice(6).replace(/\t$/, '');
    else if (!h && line.startsWith('Binary files')) f.binary = true;
    else if (line.startsWith('@@')) {
      const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      h = { o: +m[1], n: +m[2], lines: [] }; f.hunks.push(h);
    } else if (h && /^[ +-]/.test(line)) {
      if (line[0] === '+') f.add++; else if (line[0] === '-') f.del++;
      if (f.add + f.del <= MAX_LINES) h.lines.push(line); else f.cut = true;
    }
  }
  return files;
}

export async function repoOf(cwd) {
  try { return (await git(cwd, 'rev-parse', '--show-toplevel')).trim(); } catch { return null; }
}

export async function changes(cwd, base) {
  const root = await repoOf(cwd);
  if (!root) return { repo: null, files: [], etag: 'none' };
  let from = 'HEAD';
  if (base) try { await git(root, 'cat-file', '-e', `${base}^{commit}`); from = base; } catch {}
  let diff = '';
  try { diff = await git(root, '-c', 'core.quotepath=off', 'diff', '--no-color', '--no-ext-diff', '-M', '-U3', from, '--'); } catch {}
  const files = parse(diff);
  let fresh = []; try { fresh = (await git(root, 'ls-files', '-o', '--exclude-standard', '-z')).split('\0').filter(Boolean); } catch {}
  for (const name of fresh.slice(0, MAX_NEW_FILES)) {
    const f = { path: name, status: 'A', add: 0, del: 0, hunks: [] };
    files.push(f);
    try {
      if (name.endsWith('/')) { f.nested = f.binary = true; continue; }
      const p = path.join(root, name), st = fs.lstatSync(p);
      if (!st.isFile() || st.size > MAX_NEW_BYTES) { f.binary = true; continue; }
      const buf = fs.readFileSync(p);
      if (buf.includes(0)) { f.binary = true; continue; }
      const lines = buf.toString('utf8').replace(/\n$/, '').split('\n');
      f.add = lines.length; f.cut = lines.length > MAX_LINES;
      f.hunks.push({ o: 0, n: 1, lines: lines.slice(0, MAX_LINES).map(l => '+' + l) });
    } catch {}
  }
  for (const f of files) try { f.at = fs.statSync(path.join(root, f.path)).mtimeMs; } catch { f.at = 0; }
  let branch = ''; try { branch = (await git(root, 'rev-parse', '--abbrev-ref', 'HEAD')).trim(); } catch {}
  const etag = crypto.createHash('sha1').update(diff).update(files.map(f => `${f.path}:${f.at}`).join('|')).update(branch).digest('base64url');
  return { repo: root, branch, files, more: Math.max(0, fresh.length - MAX_NEW_FILES), etag };
}

const listings = new Map();
export async function listFiles(cwd) {
  const hit = listings.get(cwd);
  if (hit && Date.now() - hit.at < 15000) return hit.files;
  let files = [];
  try { files = (await git(cwd, 'ls-files', '-co', '--exclude-standard', '-z')).split('\0').filter(Boolean); }
  catch { try { files = fs.readdirSync(cwd, { withFileTypes: true }).filter(d => !d.name.startsWith('.')).map(d => d.name + (d.isDirectory() ? '/' : '')); } catch {} }
  listings.set(cwd, { at: Date.now(), files });
  return files;
}
