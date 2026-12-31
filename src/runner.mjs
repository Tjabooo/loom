// One detached process per open thread. It owns the claude child, writes the thread's journal and
// answers on a unix socket. The web server can restart or crash without touching a running agent.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { claudeEnv, dirs, ensureDirs, lineReader, loadConfig, readJson, writeJson } from './config.mjs';
import { convert } from './convert.mjs';
import { mimeOf, readBlob, saveBlob } from './blobs.mjs';
import { describe, transcriptFor, subagentMeta } from './sessions.mjs';

const id = process.argv[2];
ensureDirs();
const cfg = loadConfig();
const dir = path.join(dirs.threads, id);
const metaFile = path.join(dir, 'meta.json'), journalFile = path.join(dir, 'events.jsonl');
const sock = path.join(dirs.run, `${id}.sock`);
const meta = readJson(metaFile);
if (!meta) { console.error(`no thread ${id}`); process.exit(1); }

const clients = new Set();
const broadcast = o => { const l = JSON.stringify(o) + '\n'; for (const c of clients) c.write(l); };

let seq = 0;
try { for (const l of fs.readFileSync(journalFile, 'utf8').split('\n')) if (l) seq = Math.max(seq, JSON.parse(l).i); } catch {}
const journal = fs.openSync(journalFile, 'a', 0o600);
function emit(e) {
  const ev = { i: ++seq, t: Date.now(), ...e };
  fs.writeSync(journal, JSON.stringify(ev) + '\n');
  broadcast({ e: ev });
}
let metaTimer;
function patch(p) {
  Object.assign(meta, p, { updated: Date.now() });
  broadcast({ m: meta });
  clearTimeout(metaTimer);
  metaTimer = setTimeout(() => writeJson(metaFile, meta), 150);
}
const flushMeta = () => { clearTimeout(metaTimer); writeJson(metaFile, meta); };

let child = null, generation = 0, stopping = false, turnActive = false, lastActive = Date.now(), limitHit = null, interrupted = false, background = 0;
const names = new Map();         // task id -> description
const tasks = new Map();         // task id -> tool use id
const asks = new Map();          // request id -> request
const pending = new Map();       // control request id -> resolve
const accountOf = () => cfg.accounts.find(a => a.id === meta.account) || cfg.accounts[0];

const write = o => child?.stdin.writable && child.stdin.write(JSON.stringify(o) + '\n');
function control(request, ms = 15000) {
  const request_id = randomUUID();
  return new Promise(res => {
    const t = setTimeout(() => { pending.delete(request_id); res(null); }, ms);
    pending.set(request_id, r => { clearTimeout(t); res(r); });
    write({ type: 'control_request', request_id, request });
  });
}
function refreshState() {
  const state = asks.size ? 'waiting' : turnActive ? 'running' : tasks.size ? 'agents' : 'idle';
  lastActive = Date.now();
  patch({ state, agents: tasks.size, asks: asks.size, tasks: [...tasks].map(([task, key]) => ({ key, desc: names.get(task) || 'Sub agent' })) });
}

function start() {
  const account = accountOf();
  const known = transcriptFor(meta.session, account, cfg.accounts);
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--include-partial-messages', '--forward-subagent-text', '--permission-prompt-tool', 'stdio',
    '--permission-mode', meta.mode, '--model', meta.model];
  if (meta.effort) args.push('--effort', meta.effort);
  args.push(known ? '--resume' : '--session-id', meta.session);
  if (known && meta.fork) { args.push('--fork-session'); }
  const mine = ++generation;
  let err = '';
  child = spawn(cfg.claude, args, { cwd: meta.cwd, env: claudeEnv(account), stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {});
  child.stderr.on('data', d => { err = (err + d).slice(-2000); });
  child.stdout.on('data', lineReader(l => { if (mine === generation) { let m; try { m = JSON.parse(l); } catch { return; } onMessage(m); } }));
  const ended = why => {
    if (mine !== generation) return;
    child = null;
    if (turnActive || tasks.size) emit({ k: 'note', level: 'bad', text: `Claude Code stopped (${why}). ${err.trim()}`.trim() });
    else if (err.trim() && !stopping) emit({ k: 'note', level: 'bad', text: err.trim() });
    dropWork();
  };
  child.on('error', e => ended(e.message));
  child.on('exit', (code, sig) => ended(sig || `exit ${code}`));
  control({ subtype: 'initialize', forwardSubagentText: true, agentProgressSummaries: true }, 30000).then(r => {
    if (!r) return;
    writeJson(path.join(dirs.data, 'commands.json'), (r.commands || []).map(c => ({ name: c.name, description: c.description, hint: c.argumentHint })));
    if (r.models?.length) writeJson(path.join(dirs.data, 'models.json'), r.models.map(m => ({ id: m.value, name: m.displayName, about: m.description, effort: m.supportedEffortLevels || [] })));
  });
}
function dropWork() {
  turnActive = false; background = 0;
  for (const [task, key] of tasks) emit({ k: 'task', key, task, status: 'stopped' });
  tasks.clear();
  for (const rid of asks.keys()) emit({ k: 'asked', id: rid, how: 'gone' });
  asks.clear();
  broadcast({ d: { type: 'clear' } });
  refreshState();
}
function stop() {
  return new Promise(res => {
    const c = child;
    if (!c) return res();
    generation++; child = null;
    const t = setTimeout(() => c.kill('SIGTERM'), 2500);
    const k = setTimeout(() => c.kill('SIGKILL'), 8000);
    c.once('exit', () => { clearTimeout(t); clearTimeout(k); res(); });
    c.stdin.end();
  });
}

// Deltas are grouped for ~30 ms so a fast stream does not become thousands of tiny messages.
let deltas = [], deltaTimer = null;
function delta(d) {
  const last = deltas[deltas.length - 1];
  if (last && d.type === 'add' && last.type === 'add' && last.n === d.n) last.s += d.s; else deltas.push(d);
  deltaTimer ||= setTimeout(() => { deltaTimer = null; for (const x of deltas) broadcast({ d: x }); deltas = []; }, 30);
}
const flushDeltas = () => { clearTimeout(deltaTimer); deltaTimer = null; for (const x of deltas) broadcast({ d: x }); deltas = []; };

function onStream(ev) {
  if (ev.type === 'message_start') delta({ type: 'clear' });
  else if (ev.type === 'content_block_start') {
    const b = ev.content_block;
    const kind = b.type === 'text' ? 'text' : b.type === 'thinking' ? 'think' : /tool_use$/.test(b.type) ? 'tool' : null;
    if (kind) delta({ type: 'open', n: ev.index, kind, id: b.id, name: b.name });
  } else if (ev.type === 'content_block_delta') {
    const s = ev.delta.text ?? ev.delta.thinking ?? ev.delta.partial_json;
    if (s) delta({ type: 'add', n: ev.index, s });
  }
}

function onMessage(m) {
  const agent = m.parent_tool_use_id || null;
  switch (m.type) {
    case 'control_response': {
      const r = m.response, done = pending.get(r.request_id);
      pending.delete(r.request_id);
      if (r.subtype === 'error') { console.error('control:', r.error); done?.(null); } else done?.(r.response || {});
      return;
    }
    case 'control_request': {
      const q = m.request;
      if (q.subtype !== 'can_use_tool') {
        return write({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: `loom does not handle ${q.subtype}` } });
      }
      asks.set(m.request_id, q);
      emit({ k: 'ask', id: m.request_id, tool: q.tool_name, input: q.input, agent: q.agent_id ? tasks.get(q.agent_id) || null : null,
        about: q.description, why: q.decision_reason, always: q.suppress_always_allow_rule ? undefined : q.permission_suggestions });
      return refreshState();
    }
    case 'control_cancel_request':
      if (asks.delete(m.request_id)) { emit({ k: 'asked', id: m.request_id, how: 'gone' }); refreshState(); }
      return;
    case 'stream_event':
      if (!agent) onStream(m.event);
      return;
    case 'assistant':
    case 'user':
      flushDeltas();
      for (const e of convert(m, { agent, blob: saveBlob, prompts: !!agent })) emit(e);
      if (!agent && m.type === 'assistant' && m.message.usage) {
        const u = m.message.usage;
        meta.context = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
      }
      return;
    case 'rate_limit_event': {
      const r = m.rate_limit_info;
      broadcast({ limit: { account: meta.account, ...r } });
      limitHit = r.status === 'rejected' && !r.isUsingOverage ? { account: meta.account, resets: r.resetsAt * 1000, window: r.rateLimitType } : null;
      return;
    }
    case 'result': {
      turnActive = false;
      flushDeltas(); broadcast({ d: { type: 'clear' } });
      const e = { k: 'turn', ms: m.duration_ms, cost: m.total_cost_usd };
      if (m.is_error || m.subtype !== 'success') e.err = m.subtype === 'success' ? m.result : (m.errors || []).join('\n') || m.subtype;
      if (limitHit) e.limit = limitHit;
      if (limitHit || interrupted) delete e.err;
      interrupted = false;
      emit(e);
      const max = Math.max(0, ...Object.values(m.modelUsage || {}).map(u => u.contextWindow || 0));
      if (max) meta.contextMax = max;
      if (!meta.named) { const f = transcriptFor(meta.session, accountOf(), cfg.accounts), t = f && describe(f)?.title; if (t) meta.title = t; }
      return refreshState();
    }
    case 'system': return onSystem(m);
  }
}
function onSystem(m) {
  switch (m.subtype) {
    case 'init':
      turnActive = true;
      if (m.session_id !== meta.session || meta.fork) { meta.session = m.session_id; delete meta.fork; }
      meta.modelName = m.model;
      return refreshState();
    case 'status':
      if (m.permissionMode && m.permissionMode !== meta.mode) patch({ mode: m.permissionMode });
      if (m.status === 'compacting') emit({ k: 'note', text: 'Compacting the conversation…' });
      return;
    case 'compact_boundary': return emit({ k: 'note', text: 'Conversation compacted' });
    case 'task_started': {
      if (m.task_type && m.task_type !== 'local_agent') return;
      const key = m.tool_use_id || m.task_id;
      tasks.set(m.task_id, key); names.set(m.task_id, m.description);
      emit({ k: 'task', key, task: m.task_id, status: 'running', desc: m.description, type: m.subagent_type, parent: m.parent_task_id });
      setTimeout(() => {
        const s = subagentMeta(meta.session, m.task_id, accountOf());
        if (s?.worktreePath) emit({ k: 'task', key, task: m.task_id, worktree: s.worktreePath });
      }, 1500);
      return refreshState();
    }
    // Background commands count too: they end with this process, and the thread may be waiting for one.
    case 'background_tasks_changed': background = (m.tasks || []).length; lastActive = Date.now(); return;
    case 'task_progress':
      if (!tasks.has(m.task_id)) return;
      return broadcast({ p: { key: tasks.get(m.task_id), last: m.summary || m.description, tokens: m.usage?.total_tokens, tools: m.usage?.tool_uses } });
    case 'task_notification': {
      const key = tasks.get(m.task_id);
      if (!key) return;
      tasks.delete(m.task_id);
      emit({ k: 'task', key, task: m.task_id, status: m.status, tokens: m.usage?.total_tokens, tools: m.usage?.tool_uses, ms: m.usage?.duration_ms });
      return refreshState();
    }
    case 'api_retry': return broadcast({ p: { retry: m.attempt, max: m.max_retries } });
    case 'local_command_output': return emit({ k: 'text', agent: null, text: String(m.content || '') });
    case 'permission_denied': return emit({ k: 'note', level: 'bad', text: `Blocked: ${m.message || m.tool_name || 'a tool call'}` });
    case 'model_refusal_fallback':
    case 'informational': return m.content && emit({ k: 'note', text: String(m.content) });
  }
}

async function onCommand(c) {
  lastActive = Date.now();
  switch (c.c) {
    case 'send': {
      const content = [];
      for (const name of c.images || []) {
        const data = readBlob(name);
        if (data) content.push({ type: 'image', source: { type: 'base64', media_type: mimeOf(name), data: data.toString('base64') } });
      }
      if (c.text) content.push({ type: 'text', text: c.text });
      if (!content.length) return;
      if (!meta.title) meta.title = (c.text || 'Image').split('\n')[0].slice(0, 90);
      emit({ k: 'user', agent: null, text: c.text || '', ...(c.images?.length ? { images: c.images } : {}) });
      if (!child) start();
      turnActive = true;
      write({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: meta.session });
      return refreshState();
    }
    case 'answer': {
      const q = asks.get(c.id);
      if (!q) return;
      asks.delete(c.id);
      const response = c.allow
        ? { behavior: 'allow', updatedInput: c.input || q.input, ...(c.always && q.permission_suggestions ? { updatedPermissions: q.permission_suggestions } : {}) }
        : { behavior: 'deny', message: c.message || 'The user said no to this. Ask what they want instead, or carry on without it.', ...(c.interrupt ? { interrupt: true } : {}) };
      write({ type: 'control_response', response: { subtype: 'success', request_id: c.id, response } });
      emit({ k: 'asked', id: c.id, how: c.allow ? (c.always ? 'always' : 'yes') : 'no', ...(c.note ? { note: c.note } : {}) });
      return refreshState();
    }
    case 'interrupt':
      if (!turnActive) return;
      interrupted = true;
      if (child && !(await control({ subtype: 'interrupt' }, 5000)) && turnActive) { await stop(); dropWork(); }
      return emit({ k: 'note', text: 'Stopped by you' });
    case 'stopTask': return void control({ subtype: 'stop_task', task_id: c.task });
    case 'set': {
      const p = {};
      if (c.model && c.model !== meta.model) { p.model = c.model; if (child) await control({ subtype: 'set_model', model: c.model }); }
      if (c.mode && c.mode !== meta.mode) { p.mode = c.mode; if (child) await control({ subtype: 'set_permission_mode', mode: c.mode }); }
      if (c.effort && c.effort !== meta.effort) { p.effort = c.effort; if (child) await control({ subtype: 'apply_flag_settings', settings: { effortLevel: c.effort } }); }
      if (c.title) { p.title = c.title; p.named = true; }
      return patch(p);
    }
    case 'account': {
      // The account may have been added after this thread started.
      if (!cfg.accounts.some(a => a.id === c.account)) cfg.accounts = loadConfig().accounts;
      const next = cfg.accounts.find(a => a.id === c.account);
      if (!next || next.id === meta.account) return;
      const before = meta.account;
      await stop(); dropWork(); limitHit = null;
      transcriptFor(meta.session, next, cfg.accounts, true);
      patch({ account: next.id });
      emit({ k: 'note', text: `Moved from ${before} to ${next.id}` });
      if (c.go) onCommand({ c: 'send', text: 'Continue where you left off.' });
      return;
    }
    case 'quit': await stop(); return shutdown();
  }
}

function shutdown() {
  dropWork(); flushMeta();
  try { fs.unlinkSync(sock); } catch {}
  process.exit(0);
}
process.on('SIGTERM', async () => { stopping = true; await stop(); shutdown(); });

setInterval(() => {
  const busy = turnActive || tasks.size || asks.size || background;
  if (!busy && Date.now() - lastActive > cfg.idleMinutes * 60000) { stopping = true; stop().then(shutdown); }
}, 30000);

try { fs.unlinkSync(sock); } catch {}
if (!meta.base) execFile('git', ['-C', meta.cwd, 'rev-parse', 'HEAD'], (e, out) => { if (!e) patch({ base: out.trim() }); });
const server = net.createServer(c => {
  clients.add(c);
  c.on('error', () => {});
  c.on('close', () => clients.delete(c));
  c.write(JSON.stringify({ m: meta }) + '\n');
  let queue = Promise.resolve();
  c.on('data', lineReader(l => { queue = queue.then(() => onCommand(JSON.parse(l))).catch(e => console.error(e)); }));
});
process.umask(0o077);
server.listen(sock, () => refreshState());
