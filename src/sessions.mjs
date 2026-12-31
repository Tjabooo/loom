// Everything about Claude Code's own files: transcripts, sub agent metadata, the registry of running sessions.
import fs from 'node:fs';
import path from 'node:path';
import { cleanPrompt } from './convert.mjs';

const projects = a => path.join(a.dir, 'projects');
const list = d => { try { return fs.readdirSync(d); } catch { return []; } };
const real = p => { try { return fs.realpathSync(p); } catch { return p; } };

const found = new Map();
function locate(session, account) {
  const key = `${account.dir}|${session}`, hit = found.get(key);
  if (hit && fs.existsSync(hit)) return hit;
  for (const slug of list(projects(account))) {
    const f = path.join(projects(account), slug, `${session}.jsonl`);
    if (fs.existsSync(f)) { found.set(key, f); return f; }
  }
  return null;
}
/** The transcript as this account sees it. With `copy`, brings it over from another account's folder. */
export function transcriptFor(session, account, accounts, copy = false) {
  const own = locate(session, account);
  if (own || !copy) return own;
  for (const a of accounts) {
    const f = a.dir !== account.dir && locate(session, a);
    if (!f) continue;
    const to = path.join(projects(account), path.basename(path.dirname(f)), path.basename(f));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(f, to);
    return to;
  }
  return null;
}
export const findTranscript = (session, accounts) => { for (const a of accounts) { const f = locate(session, a); if (f) return f; } return null; };

export function subagentMeta(session, task, account) {
  const f = locate(session, account);
  if (!f) return null;
  try { return JSON.parse(fs.readFileSync(path.join(f.slice(0, -6), 'subagents', `agent-${task}.meta.json`), 'utf8')); } catch { return null; }
}

export function readTail(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const { size } = fs.fstatSync(fd), from = Math.max(0, size - bytes), buf = Buffer.alloc(size - from);
    const n = fs.readSync(fd, buf, 0, buf.length, from);
    let start = 0;
    if (from > 0) start = buf.indexOf(10) + 1;
    return { text: buf.subarray(start, n).toString('utf8'), size: from + n, cut: from > 0 };
  } finally { fs.closeSync(fd); }
}

const facts = new Map();
/** Title, folder and last prompt from the end of a transcript, cached until the file changes. */
export function describe(file) {
  let st; try { st = fs.statSync(file); } catch { return null; }
  const hit = facts.get(file);
  if (hit && hit.size === st.size) return hit;
  const d = { file, session: path.basename(file, '.jsonl'), size: st.size, at: st.mtimeMs, title: hit?.title || '', cwd: hit?.cwd || '', prompt: '' };
  for (const line of readTail(file, 96 << 10).text.split('\n')) {
    if (!line) continue;
    if (!/"(ai-title|custom-title|last-prompt|agent-name)"|"cwd"/.test(line)) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.type === 'custom-title') { d.title = m.customTitle; d.named = true; }
    else if (m.type === 'ai-title' && !d.named) d.title = m.aiTitle;
    else if (m.type === 'last-prompt') d.prompt = cleanPrompt(m.lastPrompt || '').slice(0, 160);
    if (m.cwd) d.cwd = m.cwd;
  }
  facts.set(file, d);
  return d;
}

export function recentSessions(accounts, limit = 80) {
  const seen = new Set(), files = [];
  for (const a of accounts) {
    const root = real(projects(a));
    if (seen.has(root)) continue;
    seen.add(root);
    for (const slug of list(root)) for (const f of list(path.join(root, slug))) {
      if (!f.endsWith('.jsonl')) continue;
      const p = path.join(root, slug, f);
      try { files.push([fs.statSync(p).mtimeMs, p]); } catch {}
    }
  }
  return files.sort((a, b) => b[0] - a[0]).slice(0, limit).map(([, p]) => describe(p)).filter(d => d && d.cwd && (d.title || d.prompt))
    .map(d => ({ session: d.session, title: d.title || d.prompt, prompt: d.prompt, cwd: d.cwd, at: d.at }));
}

function alive(m) {
  try {
    const stat = fs.readFileSync(`/proc/${m.pid}/stat`, 'utf8');
    return !m.procStart || stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] === String(m.procStart);
  } catch { return false; }
}
/** Sessions running right now anywhere on this machine: terminals, scripts, other apps. */
export function liveSessions(accounts) {
  const out = new Map();
  for (const a of accounts) for (const f of list(path.join(a.dir, 'sessions'))) {
    if (!f.endsWith('.json')) continue;
    let m; try { m = JSON.parse(fs.readFileSync(path.join(a.dir, 'sessions', f), 'utf8')); } catch { continue; }
    if (out.has(m.sessionId) || !alive(m)) continue;
    const file = locate(m.sessionId, a), d = file && describe(file);
    if (!d) continue;
    out.set(m.sessionId, { session: m.sessionId, account: a.id, cwd: m.cwd, busy: m.status === 'busy', title: d.title || m.name || d.prompt, at: d.at, started: m.startedAt });
  }
  return [...out.values()];
}
