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
    if (!/"(ai-title|custom-title|last-prompt|permission-mode)"|"cwd"|"model"/.test(line)) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.type === 'custom-title') { d.title = m.customTitle; d.named = true; }
    else if (m.type === 'ai-title' && !d.named) d.title = m.aiTitle;
    else if (m.type === 'last-prompt') d.prompt = cleanPrompt(m.lastPrompt || '').slice(0, 160);
    else if (m.type === 'permission-mode') d.mode = m.permissionMode;
    if (m.type === 'assistant') d.model = m.message?.model?.match(/opus|sonnet|haiku|fable/)?.[0] || d.model;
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
    if (/^[ZX]/.test(stat.slice(stat.lastIndexOf(')') + 2))) return false;
    return !m.procStart || stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] === String(m.procStart);
  } catch { return false; }
}
// The main checkout a folder belongs to, and whether the folder is a separate worktree of it.
const repos = new Map();
function repoOf(cwd) {
  if (repos.has(cwd)) return repos.get(cwd);
  let r = null;
  for (let d = cwd; d && d !== path.dirname(d); d = path.dirname(d)) {
    const g = path.join(d, '.git');
    let st; try { st = fs.statSync(g); } catch { continue; }
    if (st.isDirectory()) r = { root: d, linked: false };
    else { const m = fs.readFileSync(g, 'utf8').match(/^gitdir:\s*(.+?)\/\.git\/worktrees\//); r = { root: m ? m[1] : d, linked: !!m }; }
    break;
  }
  repos.set(cwd, r);
  return r;
}
const parentPid = pid => { try { const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return +s.slice(s.lastIndexOf(')') + 2).split(' ')[1]; } catch { return 0; } };

/** When a transcript last had Claude run something that names `word`, looking no later than `before`. */
export function lastNamed(file, word, before) {
  let buf; try { buf = fs.readFileSync(file); } catch { return 0; }
  const whole = new RegExp(`(?<![\\w-])${word.replace(/[^\w]/g, '\\$&')}(?![\w-])`);
  for (let at = buf.lastIndexOf(word); at >= 0;) {
    const from = buf.lastIndexOf(10, at) + 1, to = buf.indexOf(10, at);
    try {
      const m = JSON.parse(buf.toString('utf8', from, to < 0 ? buf.length : to)), t = Date.parse(m.timestamp);
      if (m.type === 'assistant' && t <= before && m.message.content.some(c => c.type === 'tool_use' && whole.test(Object.values(c.input || {}).join('\n')))) return t;
    } catch {}
    if (!from) break;
    at = buf.lastIndexOf(word, from - 1);
  }
  return 0;
}
const born = f => { try { return fs.statSync(f).birthtimeMs; } catch { return Infinity; } };

// Who started a session: the Claude process above it. An unattended session in a git worktree may have been
// started through systemd, tmux and the like, which cuts that link. Then it is the session in the repository's
// main checkout that last named the worktree in a command before the start; failing that, the latest one that
// already existed. A conversation opened later never takes over agents that were there before it.
const starters = new Map();
function starterOf(s, all, idle) {
  for (let p = parentPid(s.pid), n = 0; p > 1 && n < 30; p = parentPid(p), n++) { const up = all.find(x => x.pid === p && x !== s); if (up) return up.session; }
  if (s.entry === 'cli' || !s.repo?.linked) return null;
  const leads = all.concat(idle.filter(x => !all.some(y => y.session === x.session))).filter(x => x !== s && x.file && x.repo?.root === s.repo.root && !x.repo.linked);
  const key = `${s.session}|${s.started}`, among = leads.map(x => x.session).sort().join(), hit = starters.get(key);
  if (hit?.among === among) return hit.is;
  const word = path.basename(s.cwd);
  const named = leads.map(x => ({ x, t: lastNamed(x.file, word, s.started), b: born(x.file) })).filter(l => l.t).sort((a, b) => b.t - a.t || a.b - b.b)[0];
  const before = leads.filter(x => born(x.file) <= s.started), seated = before.filter(x => x.entry === 'cli');
  const is = (named?.x || (seated.length ? seated : before).sort((a, b) => b.started - a.started)[0])?.session || null;
  // A guess right after the start is not kept: the command may not have reached the transcript yet.
  if (named || Date.now() - s.started > 60000) starters.set(key, { among, is });
  return is;
}

const endings = new Map();
/** Built-in sub agents of a session that have not finished: their transcript does not end with a final answer. */
export function runningAgents(file) {
  const dir = path.join(file.slice(0, -6), 'subagents'), out = [];
  for (const n of list(dir)) {
    if (!n.endsWith('.jsonl')) continue;
    const f = path.join(dir, n);
    let st; try { st = fs.statSync(f); } catch { continue; }
    if (Date.now() - st.mtimeMs > 20 * 60000) continue;
    let e = endings.get(f);
    if (e?.size !== st.size) {
      let over = false;
      for (const l of readTail(f, 64 << 10).text.split('\n')) if (/"type":\s?"(user|assistant)"/.test(l)) try { over = isFinal(JSON.parse(l)); } catch {}
      let meta = {}; try { meta = JSON.parse(fs.readFileSync(f.replace(/\.jsonl$/, '.meta.json'), 'utf8')); } catch {}
      endings.set(f, e = { size: st.size, over, key: meta.toolUseId || n.slice(6, -6), desc: meta.description || 'Sub agent' });
    }
    if (!e.over) out.push({ key: e.key, desc: e.desc });
  }
  return out;
}
export const isFinal = m => m.type === 'assistant' && m.message?.stop_reason === 'end_turn';

/** Sessions running right now anywhere on this machine: terminals, scripts, other apps.
 *  `own` has the sessions loom runs, `resting` its threads ({ session, cwd, at }) that may have started some of the others. */
export function liveSessions(accounts, own = new Set(), resting = []) {
  const all = [], seen = new Set();
  for (const a of accounts) for (const f of list(path.join(a.dir, 'sessions'))) {
    if (!f.endsWith('.json')) continue;
    let m; try { m = JSON.parse(fs.readFileSync(path.join(a.dir, 'sessions', f), 'utf8')); } catch { continue; }
    if (seen.has(m.sessionId) || !alive(m)) continue;
    const file = locate(m.sessionId, a), d = file && describe(file);
    if (!d) continue;
    seen.add(m.sessionId);
    // Unnamed sessions are called after their folder plus two random characters.
    const folder = path.basename(m.cwd || ''), name = m.name?.replace(/-[0-9a-f]{2}$/, '') === folder ? folder : m.name;
    all.push({ session: m.sessionId, file, pid: m.pid, entry: own.has(m.sessionId) ? 'cli' : m.entrypoint, repo: repoOf(m.cwd), account: a.id, cwd: m.cwd, busy: m.status === 'busy', title: d.title || name || d.prompt, at: d.at, started: m.startedAt || 0, tasks: runningAgents(file) });
  }
  const idle = resting.map(t => ({ session: t.session, file: findTranscript(t.session, accounts), entry: 'cli', repo: repoOf(t.cwd), started: t.at || 0 }));
  return all.map(s => { const { entry, repo, file, ...rest } = s; return { ...rest, parent: starterOf(s, all, idle), repo: repo?.root || null, linked: !!repo?.linked, unattended: entry !== 'cli' }; });
}
