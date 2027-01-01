// The web server: static files, a small JSON API and one event stream per window.
import http from 'node:http';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { dirs, ensureDirs, lineReader, loadConfig, readJson, token, writeJson, expand } from './config.mjs';
import { TYPES, mimeOf, readBlob, saveBlob } from './blobs.mjs';
import { describe, findTranscript, liveSessions, recentSessions } from './sessions.mjs';
import { Watcher, importTail } from './watch.mjs';
import { changes, git, listFiles, repoOf } from './git.mjs';
import { followPalette, setTheme, themes } from './palette.mjs';
import { readUsage } from './usage.mjs';
import { cancelSignin, openLink, startSignin, takenNames } from './signin.mjs';
import { Link } from './link.mjs';

process.umask(0o077);
ensureDirs();
const cfg = loadConfig(), TOKEN = token();
const here = path.dirname(new URL(import.meta.url).pathname), pub = path.join(here, '../public');

// Changes when the window's own files change, so an open window knows it is out of date.
const VERSION = crypto.createHash('sha1').update(fs.readdirSync(pub).sort().map(f => fs.readFileSync(path.join(pub, f), 'utf8')).join()).digest('hex').slice(0, 12);

// ---- windows ----
// A window marked `own` is loom on another machine. It only hears about what runs here, never what we heard from others.
const windows = new Map(); // id -> { res, own, watching:Set, open, focus, heard }
const sendTo = (w, o) => w.res.write(`data: ${JSON.stringify(o)}\n\n`);
const broadcast = o => { const s = `data: ${JSON.stringify(o)}\n\n`; for (const w of windows.values()) w.res.write(s); };
const relay = o => { for (const w of windows.values()) if (!w.own) sendTo(w, o); };
// A laptop that fell asleep cannot tell us it stopped looking.
const lookingAt = id => [...windows.values()].some(w => w.focus && w.open === id && (!w.own || Date.now() - w.heard < 75000));
const palette = followPalette(cfg.palette, p => broadcast({ k: 'palette', palette: p }));

// ---- threads ----
const threads = new Map(); // id -> { meta, sock, live:[{n,kind,id,name,s}] }
for (const id of fs.readdirSync(dirs.threads)) {
  const meta = readJson(path.join(dirs.threads, id, 'meta.json'));
  if (meta) threads.set(id, { meta, sock: null, live: [] });
}
const saveMeta = t => writeJson(path.join(dirs.threads, t.meta.id, 'meta.json'), t.meta);
const sockPath = id => path.join(dirs.run, `${id}.sock`);

function notify(t, body) {
  if (lookingAt(t.meta.id)) return;
  const title = t.meta.title || 'loom';
  for (const w of windows.values()) if (w.own) sendTo(w, { k: 'notify', id: t.meta.id, title, body });
  popup(title, body);
}
function popup(title, body) { if (cfg.notify) execFile('notify-send', ['-a', 'loom', '-i', 'loom', '--', title, body.slice(0, 200)], () => {}); }
function connect(t) {
  if (t.sock) return t.connecting || Promise.resolve(true);
  return t.connecting = new Promise(res => {
    const s = net.createConnection(sockPath(t.meta.id));
    t.sock = s;
    s.on('connect', () => { t.connecting = null; res(true); });
    s.on('error', () => {});
    s.on('close', () => {
      t.sock = null; t.connecting = null; t.live = [];
      if (t.meta.state && t.meta.state !== 'idle') { Object.assign(t.meta, { state: 'idle', agents: 0, asks: 0 }); saveMeta(t); }
      broadcast({ k: 'thread', meta: t.meta });
      res(false);
    });
    s.on('data', lineReader(l => fromRunner(t, JSON.parse(l))));
  });
}
function fromRunner(t, o) {
  const id = t.meta.id;
  if (o.m) { t.meta = o.m; broadcast({ k: 'thread', meta: t.meta }); }
  else if (o.e) {
    broadcast({ k: 'ev', id, e: o.e });
    if (o.e.k === 'ask') notify(t, o.e.tool === 'AskUserQuestion' ? 'Has a question for you' : `Wants to use ${o.e.tool}`);
    if (o.e.k === 'turn') notify(t, o.e.limit ? `${o.e.limit.account} is out of usage` : o.e.err ? `Failed: ${o.e.err}` : 'Finished');
  } else if (o.d) {
    const d = o.d;
    if (d.type === 'clear') t.live = [];
    else if (d.type === 'open') t.live.push({ n: d.n, kind: d.kind, id: d.id, name: d.name, s: '' });
    else if (d.type === 'add') { const b = t.live.findLast(x => x.n === d.n); if (b) b.s += d.s; }
    broadcast({ k: 'delta', id, d });
  } else if (o.p) broadcast({ k: 'progress', id, p: o.p });
  else if (o.limit) limitEvent(o.limit);
}
async function ensureRunner(t) {
  if (t.sock && await connect(t)) return;
  if (fs.existsSync(sockPath(t.meta.id)) && await connect(t)) return;
  const log = fs.openSync(path.join(dirs.threads, t.meta.id, 'runner.log'), 'a', 0o600);
  spawn(process.execPath, [path.join(here, 'runner.mjs'), t.meta.id], { detached: true, stdio: ['ignore', log, log], cwd: os.homedir() }).unref();
  fs.closeSync(log);
  for (let i = 0; i < 100; i++) {
    await new Promise(r => setTimeout(r, 50));
    if (fs.existsSync(sockPath(t.meta.id)) && await connect(t)) return;
  }
  throw new Error('the thread process did not start; see runner.log in its folder');
}
const command = async (t, c) => { await ensureRunner(t); t.sock.write(JSON.stringify(c) + '\n'); };
for (const t of threads.values()) if (fs.existsSync(sockPath(t.meta.id))) connect(t);
else if (t.meta.state !== 'idle') { Object.assign(t.meta, { state: 'idle', agents: 0, asks: 0 }); saveMeta(t); }

async function createThread(b) {
  let cwd = path.resolve(expand(String(b.cwd || '')) || os.homedir());
  if (!fs.statSync(cwd).isDirectory()) throw new Error('that folder does not exist');
  const pick = (k, list) => (list.includes(b[k]) ? b[k] : cfg.defaults[k]);
  const id = crypto.randomUUID();
  const meta = { id, session: id, title: '', cwd, project: cwd, account: pick('account', cfg.accounts.map(a => a.id)), model: String(b.model || cfg.defaults.model),
    effort: String(b.effort || cfg.defaults.effort), mode: String(b.mode || cfg.defaults.mode), created: Date.now(), updated: Date.now(), state: 'idle', agents: 0, asks: 0 };
  let events = [];
  if (b.resume) {
    if (!/^[\w-]+$/.test(b.resume)) throw new Error('bad session id');
    const file = findTranscript(b.resume, cfg.accounts);
    if (!file) throw new Error('that session has no transcript here');
    meta.session = b.resume; meta.title = String(b.title || '').slice(0, 90);
    // Still running elsewhere: branch off instead of having two processes write one transcript.
    if (live.some(s => s.session === b.resume)) meta.fork = true;
    events = importTail(file, saveBlob);
    events.push({ i: events.length + 1, t: Date.now(), k: 'note', text: b.note || (meta.fork ? 'This is a copy. The original keeps running in its terminal, and what happens there does not show up here.' : 'Picked up here') });
    if (meta.fork) meta.copyOf = b.resume;
  }
  if (b.worktree) {
    const root = await repoOf(cwd);
    if (!root) throw new Error('a separate copy needs a git repository');
    const name = `${path.basename(root)}-${id.slice(0, 6)}`;
    cwd = path.join(dirs.worktrees, name);
    await git(root, 'worktree', 'add', '-b', `loom/${id.slice(0, 6)}`, cwd);
    Object.assign(meta, { cwd, project: root, worktree: true });
  }
  fs.mkdirSync(path.join(dirs.threads, id), { recursive: true });
  fs.writeFileSync(path.join(dirs.threads, id, 'events.jsonl'), events.map(e => JSON.stringify(e) + '\n').join(''));
  const t = { meta, sock: null, live: [] };
  saveMeta(t); threads.set(id, t);
  broadcast({ k: 'thread', meta });
  return t;
}
function eventsOf(id, before, limit) {
  const all = [];
  for (const l of fs.readFileSync(path.join(dirs.threads, id, 'events.jsonl'), 'utf8').split('\n')) if (l) try { all.push(JSON.parse(l)); } catch {}
  return page(all, before, limit);
}
function page(all, before, limit) {
  const upto = before ? all.filter(e => e.i < before) : all;
  const cut = upto.slice(-limit), first = cut[0]?.i || 0;
  // Agents started before the cut still need their name and state.
  const early = before ? [] : upto.filter(e => e.i < first && (e.k === 'task' || e.k === 'tool' && /^(Agent|Task)$/.test(e.name)));
  return { early, events: cut, more: upto.length > cut.length };
}

// ---- sessions that run elsewhere ----
let live = [], liveKey = '';
const watchers = new Map();
const moves = new Map(); // session -> what the window asked for, until the session is done with its turn

/** Ends a session that runs in a terminal and goes on with the same conversation here. */
async function move(session) {
  refreshLive();
  const s = live.find(x => x.session === session);
  if (s) {
    // A process that ended but was not collected by its shell yet (state Z) is gone too.
    const gone = () => { try { const x = fs.readFileSync(`/proc/${s.pid}/stat`, 'utf8'); return /^[ZX]/.test(x.slice(x.lastIndexOf(')') + 2)); } catch { return true; } };
    // Asked nicely, so Claude Code can finish writing its transcript. Never forced.
    try { process.kill(s.pid, 'SIGTERM'); } catch {}
    for (let i = 0; i < 100 && !gone(); i++) await new Promise(r => setTimeout(r, 100));
    if (!gone()) throw new Error('the terminal session did not stop; close it there and try again');
    refreshLive();
  }
  const f = findTranscript(session, cfg.accounts), d = f && describe(f);
  if (!d) throw new Error('that session has no transcript here');
  const t = await createThread({ resume: session, cwd: s?.cwd || d.cwd, title: s?.title || d.title, account: s?.account, model: d.model, mode: ['auto', 'default', 'acceptEdits', 'plan'].includes(d.mode) ? d.mode : undefined, note: 'Moved here from the terminal' });
  // Copies of it that were never used would only be in the way.
  for (const c of threads.values()) if (c !== t && c.meta.fork && c.meta.session === session && !c.sock) { c.meta.archived = true; saveMeta(c); broadcast({ k: 'thread', meta: c.meta }); }
  refreshLive();
  return t.meta;
}
const working = s => s.busy || s.tasks.length > 0;
setInterval(async () => {
  for (const session of [...moves.keys()]) {
    refreshLive();
    const s = live.find(x => x.session === session);
    if (s && working(s)) { moves.set(session, 0); continue; }
    // Quiet twice in a row: between two steps a session can look idle for a moment.
    if (moves.get(session) < 2) { moves.set(session, moves.get(session) + 1); continue; }
    moves.delete(session);
    try { broadcast({ k: 'moved', session, meta: await move(session) }); } catch (e) { broadcast({ k: 'moved', session, error: e.message }); }
  }
}, 1500);
function refreshLive() {
  const own = new Map([...threads.values()].filter(t => t.sock).map(t => [t.meta.session, t.meta.id]));
  // A sleeping loom thread has no process, but it still leads the agents in its repository.
  const resting = [...threads.values()].map(t => t.meta).filter(m => m.session && !m.archived && !m.fork);
  const all = liveSessions(cfg.accounts, own, resting), running = new Set(all.map(s => s.session));
  const idOf = s => own.get(s) || (!running.has(s) && resting.find(m => m.session === s)?.id) || 'w:' + s;
  live = all.filter(s => !own.has(s.session)).map(s => ({ ...s, moving: moves.has(s.session), parent: s.parent ? idOf(s.parent) : null }));
  const key = JSON.stringify(live.map(s => [s.session, s.busy, s.title, s.parent, s.tasks, s.moving]));
  if (key !== liveKey) { liveKey = key; for (const w of windows.values()) sendTo(w, { k: 'live', live: w.own ? live : allLive() }); }
}
setInterval(() => { if (windows.size) refreshLive(); }, 2500);
function watcherFor(session) {
  let w = watchers.get(session);
  if (!w) {
    const file = /^[\w-]+$/.test(session) && findTranscript(session, cfg.accounts);
    if (!file) return null;
    w = new Watcher(file, e => broadcast({ k: 'ev', id: 'w:' + session, e }));
    watchers.set(session, w);
  }
  w.used = Date.now();
  return w;
}
setInterval(() => {
  const wanted = new Set([...windows.values()].flatMap(w => [...w.watching]));
  for (const [s, w] of watchers) if (wanted.has('w:' + s)) w.used = Date.now(); else if (Date.now() - w.used > 60000) { w.close(); watchers.delete(s); }
}, 10000);

// ---- usage ----
const usage = {};
let usageAt = 0;
async function refreshUsage(force) {
  // A window that has reset since it was read is worth asking about again straight away.
  const now = Date.now(), stale = Object.values(usage).some(u => [u.five, u.week].some(w => w?.resets > u.at && w.resets < now));
  if (now - usageAt < (force ? 15000 : stale ? 60000 : 5 * 60000)) return;
  usageAt = Date.now();
  await Promise.all(cfg.accounts.map(async a => { const u = await readUsage(cfg, a); if (u) usage[a.id] = u; }));
  broadcast({ k: 'usage', usage });
}
function limitEvent({ account, unifiedWindows: w }) {
  if (!w) return;
  const win = (x, old) => (x ? { used: x.utilization * 100, resets: x.resetsAt * 1000 } : old);
  usage[account] = { ...usage[account], five: win(w.five_hour, usage[account]?.five), week: win(w.seven_day, usage[account]?.week), at: Date.now() };
  broadcast({ k: 'usage', usage });
}
setInterval(() => { if (windows.size) refreshUsage(); }, 30000);

// ---- accounts ----
const accountList = () => cfg.accounts.map(({ id, label }) => ({ id, label }));
function signinEvent(o) {
  if (o.state === 'done') { broadcast({ k: 'accounts', accounts: accountList(), names: takenNames(cfg.accounts) }); usageAt = 0; refreshUsage(); }
  broadcast({ k: 'signin', ...o });
}
process.on('exit', () => { cancelSignin(); for (const l of links) l.stop?.(); });
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit());

// ---- other machines ----
const links = cfg.machines.map(m => new Link(m, {
  event(l, o) {
    if (o.k === 'thread') relay({ ...o, meta: { ...o.meta, machine: l.id } });
    else if (o.k === 'live') relay({ k: 'live', live: allLive() });
    else if (o.k === 'usage' || o.k === 'accounts') relay({ k: 'machines', machines: machines() });
    else if (o.k === 'moved') relay({ ...o, ...(o.meta ? { meta: { ...o.meta, machine: l.id } } : {}) });
    else if (o.k === 'notify') { if (!lookingAt(o.id)) popup(String(o.title), String(o.body)); }
    else if (['ev', 'delta', 'progress', 'seen'].includes(o.k)) relay(o);
  },
  changed(l) { relay({ k: 'sync', machine: l.id, on: l.on }); },
}));
const machines = () => links.map(l => ({ id: l.id, label: l.label, on: l.on, ...l.facts }));
function allLive() {
  const here = new Set(live.map(s => s.session));
  return live.concat(links.filter(l => l.on).flatMap(l => l.live.filter(s => !here.has(s.session)).map(s => ({ ...s, machine: l.id }))));
}
// Linked only while a window is open here, and for a minute after.
let windowAt = 0;
function tend() {
  const own = [...windows.values()].filter(w => !w.own);
  if (own.length) windowAt = Date.now();
  for (const l of links) l.want(Date.now() - windowAt < 60000);
}
if (links.length) setInterval(tend, 5000);
function tellLinks() {
  const own = [...windows.values()].filter(w => !w.own), front = own.find(w => w.focus);
  for (const l of links) l.tell({ watching: [...new Set(own.flatMap(w => [...w.watching]))].filter(id => l.has(id)), open: front?.open ?? null, focus: !!front });
}
const FAR = new Set(['GET /api/events', 'GET /api/changes', 'GET /api/files', 'GET /api/folders', 'GET /api/projects', 'GET /api/image', 'POST /api/threads', 'POST /api/command', 'POST /api/archive', 'POST /api/move', 'POST /api/seen']);
/** The machine a request is for, or nothing when it is this one. */
function linkFor(key, q, b) {
  if (!links.length || !FAR.has(key)) return null;
  const name = q.get('machine') || b?.machine;
  if (name) return links.find(l => l.id === name) || fail(404, 'no such machine');
  const id = String(q.get('id') || b?.id || (b?.session ? 'w:' + b.session : ''));
  if (!id || threads.has(id) || live.some(s => 'w:' + s.session === id)) return null;
  return links.find(l => l.has(id)) || null;
}
async function forward(l, key, url, b) {
  url.searchParams.delete('machine');
  if (b) {
    delete b.machine;
    // Images were pasted into this window, and the agent over there needs them too.
    for (const n of b.images || b.command?.images || []) { const buf = readBlob(n); if (buf) await l.call('POST', '/api/image', { type: mimeOf(n), data: buf.toString('base64') }); }
  }
  const r = await l.call(key.split(' ')[0], url.pathname + url.search, b);
  if (!r.id || !['POST /api/threads', 'POST /api/move'].includes(key)) return r;
  l.threads.set(r.id, r);
  return { ...r, machine: l.id };
}

// ---- what you have read, the same in every window on every machine ----
const seenFile = path.join(dirs.data, 'seen.json'), seen = readJson(seenFile, {});
let seenTimer;
function markSeen(id) {
  seen[id] = Date.now(); broadcast({ k: 'seen', id, at: seen[id] });
  seenTimer ||= setTimeout(() => { seenTimer = null; writeJson(seenFile, seen); }, 2000);
}

/** Folders worth starting in: where you worked before, the repositories next to those, and the ones in a folder of your home such as ~/projects. */
function projects() {
  const used = [...threads.values()].map(t => t.meta.project).concat(recentSessions(cfg.accounts, 40).map(s => s.cwd)), home = os.homedir(), found = new Map();
  const add = d => { if (found.has(d) || d === home || d.startsWith(dirs.worktrees + path.sep)) return; try { const g = path.join(d, '.git'); if (fs.statSync(g).isDirectory()) found.set(d, Math.max(...['index', 'HEAD', 'logs/HEAD'].map(f => { try { return fs.statSync(path.join(g, f)).mtimeMs; } catch { return 0; } }))); } catch {} };
  for (const d of new Set(used)) add(d);
  for (const up of new Set([...found.keys()].map(d => path.dirname(d)))) if (up !== home && up !== path.dirname(home) && up !== '/') try { for (const e of fs.readdirSync(up, { withFileTypes: true })) if (e.isDirectory()) add(path.join(up, e.name)); } catch {}
  const dirsIn = d => { try { return fs.readdirSync(d, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => path.join(d, e.name)); } catch { return []; } };
  for (const d of dirsIn(home)) { add(d); for (const x of dirsIn(d).slice(0, 200)) add(x); }
  return [...found].sort((a, b) => b[1] - a[1]).slice(0, 12).map(x => x[0]);
}

// ---- http ----
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
const CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const cookie = req => (req.headers.cookie || '').match(/(?:^|;\s*)loom=([\w-]+)/)?.[1] || '';
const body = (req, max = 40 << 20) => new Promise((res, rej) => {
  const parts = []; let n = 0;
  req.on('data', d => { n += d.length; if (n > max) { rej(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); } else parts.push(d); });
  req.on('end', () => { try { res(parts.length ? JSON.parse(Buffer.concat(parts)) : {}); } catch { rej(Object.assign(new Error('bad JSON'), { status: 400 })); } });
  req.on('error', rej);
});
const json = (res, data, status = 200) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(data)); };
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const threadOf = id => threads.get(id) || fail(404, 'no such thread');

const api = {
  'GET /api/state': async ({ q }) => {
    refreshUsage(); refreshLive();
    const own = q.get('own'), far = own ? [] : links;
    return { name: cfg.name, machines: own ? [] : machines(), seen: Object.assign({}, ...far.map(l => l.seen), seen),
      threads: [...threads.values()].map(t => t.meta).concat(far.flatMap(l => [...l.threads.values()].map(t => ({ ...t, machine: l.id })))), live: own ? live : allLive(), usage, palette: palette(), font: cfg.font, home: os.homedir(),
      accounts: accountList(), names: takenNames(cfg.accounts), defaults: cfg.defaults,
      commands: readJson(path.join(dirs.data, 'commands.json'), []), models: readJson(path.join(dirs.data, 'models.json'), []) };
  },
  'GET /api/recent': async ({ q }) => { refreshLive(); const l = new Set([...[...threads.values()].map(t => t.meta.session), ...live.map(s => s.session)]); const list = recentSessions(cfg.accounts).filter(s => !l.has(s.session));
    if (q.get('own')) return list;
    // Transcripts may be mirrored between machines. While the other one is linked, its threads are in the list already; when it is not, the copy here can be picked up.
    const theirs = new Set(links.filter(x => x.on).flatMap(x => [...[...x.threads.values()].map(t => t.session), ...x.live.map(s => s.session)]));
    const far = await Promise.all(links.filter(x => x.on).map(x => x.call('GET', '/api/recent?own=1').then(r => r.map(s => ({ ...s, machine: x.id })), () => []))), had = new Set(list.map(s => s.session));
    return list.concat(far.flat().filter(s => !had.has(s.session) && had.add(s.session))).filter(s => !theirs.has(s.session)).sort((a, b) => b.at - a.at); },
  'GET /api/projects': async () => projects(),
  'POST /api/seen': async ({ b }) => { threadOf(b.id); markSeen(b.id); return {}; },
  'GET /api/themes': async () => themes(),
  'POST /api/theme': async ({ b }) => { await setTheme(String(b.id)); return {}; },
  'POST /api/usage': async ({ q }) => { if (!q.get('own')) for (const l of links) if (l.on) l.call('POST', '/api/usage?own=1', {}).catch(() => {}); await refreshUsage(true); return usage; },
  'POST /api/signin': async ({ b }) => {
    if (b.cancel) { cancelSignin(String(b.cancel)); return {}; }
    if (b.open) { await openLink(String(b.open), !!b.private); return {}; }
    return startSignin(cfg, signinEvent, links.flatMap(l => l.names));
  },
  'POST /api/window': async ({ b }) => {
    const w = windows.get(b.window);
    if (w) { w.watching = new Set(b.watching || []); w.open = b.open; w.focus = !!b.focus; w.heard = Date.now(); if (!w.own) tellLinks(); }
    return {};
  },
  'POST /api/move': async ({ b }) => {
    const session = String(b.session);
    if (!/^[\w-]+$/.test(session)) fail(400, 'bad session id');
    if (b.cancel) { moves.delete(session); refreshLive(); return {}; }
    if (b.wait) { moves.set(session, 0); refreshLive(); return {}; }
    moves.delete(session);
    return move(session);
  },
  'POST /api/image': async ({ b }) => {
    if (!TYPES[b.type]) fail(415, 'PNG, JPEG, WebP and GIF images work; this one does not');
    return { name: saveBlob(String(b.data), b.type) };
  },
  'POST /api/threads': async ({ b }) => {
    const t = await createThread(b);
    if (b.text || b.images?.length) await command(t, { c: 'send', text: b.text, images: b.images });
    return t.meta;
  },
  'GET /api/events': async ({ q }) => {
    const id = q.get('id'), before = +q.get('before') || 0, limit = Math.min(+q.get('limit') || 500, 3000);
    if (id.startsWith('w:')) { const w = watcherFor(id.slice(2)) || fail(404, 'no transcript'); return { ...page(w.events, before, limit), live: [] }; }
    const t = threadOf(id);
    return { ...eventsOf(id, before, limit), live: t.live };
  },
  'POST /api/command': async ({ b }) => {
    const t = threadOf(b.id), c = b.command || {};
    if (!['send', 'answer', 'interrupt', 'stopTask', 'set', 'account'].includes(c.c)) fail(400, 'unknown command');
    // Settings on a sleeping thread need no process.
    if (c.c === 'set' && !t.sock) {
      for (const k of ['model', 'mode', 'effort', 'title']) if (typeof c[k] === 'string' && c[k]) t.meta[k] = c[k];
      if (c.title) t.meta.named = true;
      saveMeta(t); broadcast({ k: 'thread', meta: t.meta }); return {};
    }
    await command(t, c); return {};
  },
  'POST /api/archive': async ({ b }) => {
    const t = threadOf(b.id);
    if (t.sock) { t.sock.write('{"c":"quit"}\n'); await new Promise(r => t.sock.once('close', r)); }
    t.meta.archived = !!b.archived; saveMeta(t); broadcast({ k: 'thread', meta: t.meta }); return {};
  },
  'GET /api/changes': async ({ q }) => {
    let cwd, base;
    const id = q.get('id');
    if (id.startsWith('w:')) { const s = live.find(x => x.session === id.slice(2)); cwd = s?.cwd; } else ({ cwd, base } = threadOf(id).meta);
    const tree = q.get('tree');
    if (tree) { cwd = tree; base = null; if (!fs.existsSync(path.join(tree, '.git'))) return { repo: null, files: [], etag: 'gone' }; }
    if (!cwd) return { repo: null, files: [], etag: 'none' };
    const c = await changes(cwd, q.get('since') === 'head' ? null : base);
    return c.etag === q.get('etag') ? { same: true } : c;
  },
  'GET /api/files': async ({ q }) => {
    const want = (q.get('q') || '').toLowerCase(), files = await listFiles(q.get('cwd'));
    const score = f => { const l = f.toLowerCase(), b = l.slice(l.lastIndexOf('/') + 1), i = b.indexOf(want); return i === 0 ? 0 : i > 0 ? 1 : l.includes(want) ? 2 : 9; };
    return files.map(f => [score(f), f.length, f]).filter(x => x[0] < 9).sort((a, b) => a[0] - b[0] || a[1] - b[1]).slice(0, 12).map(x => x[2]);
  },
  'GET /api/folders': async ({ q }) => {
    const raw = expand(q.get('q') || '~/'), dir = raw.endsWith('/') ? raw : path.dirname(raw), part = raw.endsWith('/') ? '' : path.basename(raw).toLowerCase();
    try { return fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory() && d.name.toLowerCase().startsWith(part) && (part.startsWith('.') || !d.name.startsWith('.'))).slice(0, 12).map(d => path.join(dir, d.name)); } catch { return []; }
  },
};

// `loom open` leaves a one-time ticket, so the lasting key never appears on a command line.
function useTicket(t) {
  if (!/^[\w-]{20,}$/.test(t || '')) return false;
  const f = path.join(dirs.run, `ticket-${t}`);
  try { const age = Date.now() - fs.statSync(f).mtimeMs; fs.unlinkSync(f); return age < 60000; } catch { return false; }
}
function serveImage(res, buf, name) {
  if (!buf) fail(404, 'no such image');
  res.writeHead(200, { 'content-type': mimeOf(name), 'cache-control': 'private, max-age=604800', 'x-content-type-options': 'nosniff' });
  res.end(buf);
}
async function handle(req, res) {
  // Only this machine's own window may talk to us: a website can reach localhost, but not with our Host, Origin and cookie.
  const host = req.headers.host || '';
  if (host !== `127.0.0.1:${cfg.port}` && host !== `localhost:${cfg.port}`) fail(403, 'wrong host');
  const url = new URL(req.url, `http://${host}`), q = url.searchParams;
  if (url.pathname === '/enter') {
    if (!useTicket(q.get('ticket')) && !same(q.get('token') || '', TOKEN)) fail(403, 'wrong token: open loom with `loom open`');
    // A page instead of a redirect: a Strict cookie is not sent along a redirect that began on another site.
    res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
      'set-cookie': `loom=${TOKEN}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000` });
    return res.end('<!doctype html><meta name="color-scheme" content="dark light"><meta http-equiv="refresh" content="0;url=/"><title>loom</title>');
  }
  if (!same(cookie(req), TOKEN)) fail(401, 'open loom with `loom open`');
  if (req.method !== 'GET') {
    if (req.headers.origin !== `http://${host}`) fail(403, 'wrong origin');
    if (!/^application\/json/.test(req.headers['content-type'] || '')) fail(415, 'JSON only');
  }
  if (url.pathname === '/api/stream') {
    const id = q.get('window') || crypto.randomUUID();
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    const w = { res, own: !!q.get('own'), watching: new Set(), open: null, focus: true, heard: Date.now() };
    windows.set(id, w);
    sendTo(w, { k: 'hello', version: VERSION });
    if (!w.own) tend();
    const beat = setInterval(() => res.write(': \n\n'), 20000);
    req.on('close', () => { clearInterval(beat); if (windows.get(id) === w) { windows.delete(id); if (!w.own) tellLinks(); } });
    return;
  }
  if (url.pathname.startsWith('/blob/')) {
    const n = url.pathname.slice(6); let buf = readBlob(n);
    // Named after its contents, so whoever has it has the right one.
    if (!buf && !q.get('own') && /^[\w.]+$/.test(n)) for (const l of links) if (l.on) { const r = await l.fetch('GET', `/blob/${n}?own=1`).catch(() => null); if (r?.status === 200) { buf = r.data; break; } }
    return serveImage(res, buf, n);
  }
  const key = `${req.method} ${url.pathname}`, b = req.method === 'GET' ? null : await body(req), far = linkFor(key, q, b);
  if (far && key === 'GET /api/image') {
    url.searchParams.delete('machine'); const r = await far.fetch('GET', url.pathname + url.search);
    return serveImage(res, r.status === 200 && r.data, q.get('path') || '');
  }
  if (far) return json(res, await forward(far, key, url, b));
  if (url.pathname === '/api/image') {
    // Pictures an agent mentions by path.
    if (req.method === 'GET') {
      const p = path.resolve(expand(q.get('path') || ''));
      if (!mimeOf(p)) fail(415, 'not an image');
      let st; try { st = fs.statSync(p); } catch { fail(404, 'no such image'); }
      if (!st.isFile() || st.size > 40 << 20) fail(413, 'too large');
      return serveImage(res, fs.readFileSync(p), p);
    }
  }
  const route = api[key];
  if (route) return json(res, await route({ q, b }));
  if (req.method !== 'GET' || url.pathname.startsWith('/api/')) fail(404, 'not found');
  const file = path.join(pub, path.normalize(url.pathname === '/' ? '/index.html' : url.pathname));
  if (!file.startsWith(pub + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) fail(404, 'not found');
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache', 'content-security-policy': CSP, 'x-content-type-options': 'nosniff' });
  res.end(fs.readFileSync(file));
}
http.createServer((req, res) => handle(req, res).catch(e => {
  if (!e.status) console.error(req.method, req.url.replace(/token=[^&]*/, 'token=…'), e);
  if (!res.headersSent) json(res, { error: e.message }, e.status || 500); else res.end();
})).listen(cfg.port, '127.0.0.1', () => console.log(`loom on http://127.0.0.1:${cfg.port}`));
