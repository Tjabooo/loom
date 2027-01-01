// The window's copy of the world: threads, live events, and one Model per open thread.
import { api, h, setHome, windowId } from './util.js';

export const store = { threads: new Map(), live: [], usage: {}, accounts: [], defaults: {}, models: [], commands: [], home: '', name: '', machines: [], seen: {}, open: null, view: 'thread', palette: null };
const listeners = new Map();
export const on = (name, fn) => { (listeners.get(name) || listeners.set(name, new Set()).get(name)).add(fn); return () => listeners.get(name).delete(fn); };
export const fire = (name, v) => listeners.get(name)?.forEach(f => f(v));

export const machineOf = id => store.machines.find(m => m.id === id);
/** Accounts, models, commands and so on of the machine something runs on. */
export const placeOf = id => (id && machineOf(id)?.accounts ? machineOf(id) : store);
/** Call for a machine: leaves the name out when it is this one. */
export const atMachine = machine => (machine ? { machine } : {});
export function saw(id) {
  store.seen[id] = Date.now();
  if (!id.startsWith('w:')) api('seen', { id }).catch(() => {});
}

export const COLOURS = 7;
export const isAgentTool = n => n === 'Agent' || n === 'Task';
export const isEditTool = n => n === 'Edit' || n === 'Write' || n === 'MultiEdit';

export class Model {
  constructor(id) {
    this.id = id; this.events = []; this.last = 0; this.more = false; this.agents = new Map(); this.asks = new Map();
    this.live = []; this.touched = new Map(); this.subs = new Set(); this.slots = []; this.ready = false; this.queue = []; this.colour = 0;
  }
  get meta() {
    if (!this.id.startsWith('w:')) return store.threads.get(this.id);
    const s = store.live.find(x => 'w:' + x.session === this.id);
    if (s) this.seen = s;
    return { ...(s || this.seen || { title: 'Ended session', cwd: '' }), id: this.id, elsewhere: true, state: s?.busy ? 'running' : 'idle', ended: !s, project: (s || this.seen)?.cwd };
  }
  async load(limit) {
    this.loading ||= (async () => {
      const r = await api(`events?id=${encodeURIComponent(this.id)}&limit=${limit || 400}`);
      for (const e of r.early) this.apply(e, true);
      for (const e of r.events) this.apply(e);
      this.more = r.more; this.live = r.live || []; this.ready = true;
      for (const e of this.queue) if (e.i > this.last) this.apply(e);
      this.queue = [];
      this.tell('reset');
    })();
    return this.loading;
  }
  agent(key, seed = {}) {
    let a = this.agents.get(key);
    if (!a) this.agents.set(key, a = { key, desc: '', status: 'starting', colour: this.colour++ % COLOURS, events: [], start: 0, slot: -1 });
    for (const [k, v] of Object.entries(seed)) if (v != null) a[k] = v;
    return a;
  }
  begin(a, t) { if (a.slot < 0) { let s = 0; while (this.slots[s]) s++; this.slots[s] = a; a.slot = s; } a.start ||= t; a.end = 0; }
  finish(a, t) { if (a.slot >= 0) { a.was = a.slot; delete this.slots[a.slot]; a.slot = -1; } a.end ||= t; }
  apply(e, early) {
    if (e.i <= this.last && !early) return;
    this.last = Math.max(this.last, e.i);
    if (e.k === 'tool' && isAgentTool(e.name)) this.agent(e.id, { desc: e.input.description, type: e.input.subagent_type, prompt: e.input.prompt });
    if (e.k === 'task') {
      e.same = !!e.status && this.agents.get(e.key)?.status === e.status;
      const a = this.agent(e.key, { task: e.task, desc: e.desc, type: e.type, worktree: e.worktree, tokens: e.tokens, tools: e.tools, ms: e.ms, status: e.status });
      if (e.status === 'running') this.begin(a, e.t); else if (e.status) { a.last = ''; this.finish(a, e.t); }
    }
    if (e.k === 'out' && !e.agent && this.agents.has(e.id)) {
      const a = this.agents.get(e.id);
      if (a.status === 'starting' || (a.status === 'running' && !/launched|background/i.test(e.text.slice(0, 200)))) { a.status = e.err ? 'failed' : 'completed'; this.finish(a, e.t); }
    }
    if (e.k === 'ask') this.asks.set(e.id, e);
    if (e.k === 'asked') { e.was = this.asks.get(e.id); this.asks.delete(e.id); }
    if (e.k === 'tool' && isEditTool(e.name) && e.input.file_path) this.touched.set(e.input.file_path, { agent: e.agent, at: e.t });
    e.lanes = this.slots.map((a, s) => a && [s, a.colour]).filter(Boolean);
    if (early) return;
    if (e.agent) this.agent(e.agent).events.push(e); else this.events.push(e);
    if (!e.agent && ['text', 'think', 'tool'].includes(e.k)) { const i = this.live.findIndex(b => b.kind === e.k); if (i >= 0) this.live.splice(i, 1); }
    if (this.ready) this.tell('event', e);
  }
  delta(d) {
    if (d.type === 'clear') this.live = [];
    else if (d.type === 'open') this.live.push({ n: d.n, kind: d.kind, id: d.id, name: d.name, s: '' });
    else { const b = this.live.findLast(x => x.n === d.n); if (b) b.s += d.s; }
    this.tell('live');
  }
  progress(p) {
    if (!p.key) return;
    const a = this.agents.get(p.key);
    if (a) { Object.assign(a, { last: p.last, tokens: p.tokens ?? a.tokens, tools: p.tools ?? a.tools }); this.tell('agents'); }
  }
  running() { return [...this.agents.values()].filter(a => a.status === 'running'); }
  subscribe(fn) { this.subs.add(fn); return () => this.subs.delete(fn); }
  tell(what, e) { for (const f of [...this.subs]) f(what, e); }
}

const models = new Map();
export function model(id) {
  let m = models.get(id);
  if (!m) { models.set(id, m = new Model(id)); m.load().catch(e => { m.error = e.message; m.tell('reset'); }); }
  return m;
}
export function reload(id, limit) { const old = models.get(id), m = new Model(id); models.set(id, m); if (old) old.subs.clear(); return m.load(limit).then(() => m); }

let watching = [];
export function announce(ids = watching) {
  watching = ids;
  // Keep only what is on screen or was opened as a thread; the rest can be fetched again.
  // A followed terminal session always starts over: the server stops reading it when nobody looks.
  for (const id of models.keys()) if (!ids.includes(id) && id !== store.open && (models.size > 12 || id.startsWith('w:'))) models.delete(id);
  api('window', { window: windowId, watching: ids, open: store.open, focus: document.hasFocus() }).catch(() => {});
}
addEventListener('focus', () => announce()); addEventListener('blur', () => announce());

/** Sessions of their own that this thread started. */
export const childrenOf = id => store.live.filter(s => s.parent === id).sort((a, b) => a.title.localeCompare(b.title));
export const command = (id, c) => api('command', { id, command: c });

export function applyPalette(p) {
  store.palette = p;
  const c = p.colors, t = p.term, root = document.documentElement.style;
  for (const [k, v] of Object.entries(c)) root.setProperty('--' + k.replace('_', '-'), v);
  t.forEach((v, i) => root.setProperty('--t' + i, v));
  [t[6], t[5], t[3], t[2], t[4], c.accent2, c.soft].forEach((v, i) => root.setProperty('--a' + i, v));
  root.colorScheme = p.light ? 'light' : 'dark';
  let m = document.querySelector('meta[name=theme-color]'); if (!m) document.head.append(m = h('meta', { name: 'theme-color' }));
  m.content = c.bg;
  try { localStorage.palette = JSON.stringify(p); } catch {}
}
try { applyPalette(JSON.parse(localStorage.palette)); } catch {}

async function sync() {
  const s = await api('state');
  store.threads = new Map(s.threads.map(t => [t.id, t]));
  store.seen = s.seen;
  Object.assign(store, { live: s.live, usage: s.usage, accounts: s.accounts, defaults: s.defaults, models: s.models, commands: s.commands, home: s.home, name: s.name, machines: s.machines });
  setHome(s.home, ...s.machines.map(m => m.home)); applyPalette(s.palette);
  if (s.font) document.documentElement.style.setProperty('--font', s.font);
}
export function start() {
  let first = true, version;
  return new Promise(ready => {
    const es = new EventSource('/api/stream?window=' + windowId);
    es.onerror = () => { document.querySelector('#offline').hidden = false; };
    es.onmessage = async ev => {
      const o = JSON.parse(ev.data);
      switch (o.k) {
        case 'hello':
          if (version && version !== o.version) return location.reload();
          version = o.version;
          await sync(); document.querySelector('#offline').hidden = true;
          if (first) { first = false; ready(); } else { models.clear(); fire('reset'); }
          announce(); return;
        case 'thread': { const old = store.threads.get(o.meta.id); store.threads.set(o.meta.id, o.meta); fire('threads', [o.meta, old]); return; }
        case 'live': store.live = o.live; return fire('threads', []);
        case 'machines': store.machines = o.machines; return fire('usage');
        case 'seen': store.seen[o.id] = o.at; return fire('usage');
        case 'sync': {
          await sync();
          // Whatever happened while the link was down is missing here, so read those threads again.
          if (o.on) for (const [id, m] of models) if (m.meta?.machine === o.machine || m.error) models.delete(id);
          return fire('sync', o);
        }
        case 'moved': return fire('moved', o);
        case 'accounts': store.accounts = o.accounts; return fire('usage');
        case 'signin': return fire('signin', o);
        case 'usage': store.usage = o.usage; return fire('usage');
        case 'palette': return applyPalette(o.palette);
        case 'ev': { const m = models.get(o.id); if (m) if (m.ready) m.apply(o.e); else m.queue.push(o.e); return; }
        case 'delta': return models.get(o.id)?.ready && models.get(o.id).delta(o.d);
        case 'progress': return models.get(o.id)?.progress(o.p);
      }
    };
  });
}
