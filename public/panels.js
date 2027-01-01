// The side panel (sub agents over code changes) and the wall.
import { h, api, attempt, duration, count, base, relative } from './util.js';
import { Feed, liveCode } from './feed.js';
import { diffHtml, langOf, partial } from './code.js';
import { COLOURS, childrenOf, command, isEditTool, machineOf, model, store } from './store.js';

const facts = a => [a.start && duration((a.end || Date.now()) - a.start), a.tokens && `${count(a.tokens)} tok`, a.tools && `${a.tools} steps`].filter(Boolean).join(' · ');

export class Agents {
  constructor(m, { open, onIds } = {}) {
    this.m = m; this.open = open; this.onIds = onIds; this.sessions = new Map(); this.lanes = new Map(); this.opened = new Set(); this.shut = new Set();
    this.grid = h('div.lanes'); this.past = h('div.past');
    this.title = h('h2', null, 'Sub agents');
    this.el = h('section.agents', { 'aria-label': 'Sub agents' }, h('header', null, this.title), this.grid, this.past);
    this.off = m.subscribe(w => { if (w === 'reset' || w === 'agents') this.draw(); else if (w === 'event') this.soon(); });
    this.tick = setInterval(() => { for (const [k, l] of this.lanes) { const a = this.sessions.get(k) || m.agents.get(k); if (a?.status === 'running') l.facts.textContent = facts(a); } }, 1000);
    this.draw();
  }
  close() { this.off(); clearInterval(this.tick); for (const l of this.lanes.values()) l.feed.close(); }
  soon() { this.t ||= setTimeout(() => { this.t = 0; this.draw(); }, 80); }
  draw() {
    // Sessions of their own that this one started get a lane too, with the same life cycle.
    const kids = childrenOf(this.m.id), ids = kids.map(s => 'w:' + s.session);
    for (const [k, a] of this.sessions) if (!ids.includes(k) && a.status === 'running') { a.status = 'completed'; a.end = Date.now(); }
    for (const s of kids) {
      const k = 'w:' + s.session, a = this.sessions.get(k) || { key: k, session: true, colour: (this.sessions.size + 1) % COLOURS, start: s.started };
      const status = s.busy ? 'running' : 'completed';
      if (a.status !== status) { a.status = status; a.end = s.busy ? 0 : s.at; }
      a.desc = s.title; this.sessions.set(k, a);
    }
    if (ids.join() !== this.idKey) { this.idKey = ids.join(); this.onIds?.(ids); }
    const all = [...[...this.m.agents.values()].filter(a => a.status !== 'starting' || a.events.length), ...this.sessions.values()];
    const busy = all.filter(a => a.status === 'running');
    // Finished lanes stay until something newer needs the room, so an ending never just vanishes.
    const fresh = all.filter(a => a.status !== 'running' && a.end && Date.now() - a.end < 90000);
    const show = all.filter(a => (busy.includes(a) || fresh.includes(a) || this.opened.has(a.key)) && !this.shut.has(a.key));
    for (const [k, l] of this.lanes) if (!show.some(a => a.key === k)) { l.feed.close(); l.el.remove(); this.lanes.delete(k); }
    for (const a of show) {
      let l = this.lanes.get(a.key);
      if (!l) {
        const feed = a.session ? new Feed(model(a.key), { compact: true }) : new Feed(this.m, { agent: a.key, compact: true });
        l = { feed, facts: h('small'), name: h('strong'), now: h('p.now'), stop: h('button.quietly', { type: 'button', title: 'Stop this sub agent', onclick: () => attempt(command(this.m.id, { c: 'stopTask', task: a.task })) }, 'Stop'),
          hide: h('button.quietly', { type: 'button', title: 'Close this lane', onclick: () => { this.shut.add(a.key); this.opened.delete(a.key); this.draw(); } }, 'Close') };
        l.el = h('article.lane', { style: `--c:var(--a${a.colour})` }, h('header', null, a.session ? h('button.title', { type: 'button', title: 'Open this session', onclick: () => this.open(a.key) }, l.name) : l.name, l.facts, l.stop, l.hide), feed.el, l.now);
        this.lanes.set(a.key, l); this.grid.append(l.el);
        l.el.ondblclick = e => { if (e.target.closest('header')) l.el.classList.toggle('big'); };
      }
      const run = a.status === 'running';
      l.el.classList.toggle('over', !run); l.el.classList.toggle('bad', a.status === 'failed');
      l.name.textContent = a.desc || 'Sub agent'; l.name.title = a.type || '';
      l.facts.textContent = (run ? '' : { completed: 'Done · ', failed: 'Failed · ', stopped: 'Stopped · ' }[a.status] || '') + facts(a);
      l.stop.hidden = !run || a.session || this.m.meta?.elsewhere; l.hide.hidden = run;
      l.now.textContent = run && a.last || ''; l.now.hidden = !l.now.textContent;
    }
    this.grid.style.setProperty('--n', Math.min(show.length, 3) || 1);
    const rest = all.filter(a => !show.includes(a)).reverse();
    this.past.replaceChildren(...rest.slice(0, 40).map(a => h('button', { type: 'button', style: `--c:var(--a${a.colour})`, title: `${a.desc}: ${facts(a)}`, onclick: () => { this.opened.add(a.key); this.shut.delete(a.key); this.draw(); } }, a.desc || 'Sub agent')));
    this.past.hidden = !rest.length;
    this.title.textContent = busy.length ? `${busy.length} sub agent${busy.length > 1 ? 's' : ''} working` : 'Sub agents';
    this.el.classList.toggle('empty', !show.length && !rest.length);
    this.el.classList.toggle('calm', !show.length);
  }
}

export class Changes {
  constructor(m) {
    this.m = m; this.files = new Map(); this.since = 'start'; this.tree = ''; this.etag = ''; this.follow = true; this.shut = new Set();
    this.title = h('h2', null, 'Changes'); this.sum = h('span.sum');
    this.pick = h('select', { 'aria-label': 'What to compare with', onchange: () => { const [a, b] = this.pick.value.split('|'); this.since = a; this.tree = b || ''; this.etag = ''; this.old = null; this.poll(); } });
    this.typing = h('div.typingbox', { hidden: true }); this.list = h('div.files');
    this.list.addEventListener('scroll', () => { this.follow = this.list.scrollTop < 40; }, { passive: true });
    this.el = h('section.changes', { 'aria-label': 'Code changes' }, h('header', null, this.title, this.sum, this.pick), this.typing, this.list);
    this.off = m.subscribe((w, e) => {
      if (w === 'live') this.type();
      else if (w === 'reset') { this.options(); this.poll(); }
      else if (w === 'event') { if (e.k === 'out') this.soon(); if (e.k === 'task') this.options(); this.type(); }
    });
    this.options(); this.poll();
    this.timer = setInterval(() => { if (document.visibilityState === 'visible' && (m.meta?.state !== 'idle' || Date.now() - (this.at || 0) > 8000)) this.poll(); }, 1600);
  }
  close() { this.off(); clearInterval(this.timer); this.closed = true; }
  soon() { clearTimeout(this.t); this.t = setTimeout(() => this.poll(), 120); }
  options() {
    const trees = [...new Map([...this.m.agents.values()].filter(a => a.worktree).map(a => [a.worktree, a])).values()].slice(-12);
    const key = trees.map(a => a.worktree).join(); if (key === this.optKey && this.pick.length) return; this.optKey = key;
    this.pick.replaceChildren(...(this.m.meta?.elsewhere ? [] : [h('option', { value: 'start' }, 'Since the start')]), h('option', { value: 'head' }, 'Uncommitted'), ...trees.map(a => h('option', { value: `head|${a.worktree}` }, `${a.desc} (own copy)`)));
    if (this.m.meta?.elsewhere && this.since === 'start') this.since = 'head';
    this.pick.value = this.since + (this.tree ? '|' + this.tree : '');
  }
  async poll() {
    if (this.busy) { this.again = true; return; }
    this.busy = true; this.at = Date.now();
    try {
      const r = await api(`changes?${new URLSearchParams({ id: this.m.id, since: this.since, etag: this.etag, ...(this.tree ? { tree: this.tree } : {}) })}`);
      if (!r.same && !this.closed) { this.etag = r.etag; this.draw(r); }
    } catch (e) { if (!this.files.size) this.list.replaceChildren(h('p.quiet', null, e.message)); }
    this.busy = false;
    if (this.again) { this.again = false; this.soon(); }
  }
  // Outside a git repository the edits themselves are the only record.
  own() {
    const by = new Map();
    const from = es => { for (const e of es) if (e.k === 'out' && e.patch) by.set(e.id, e); };
    from(this.m.events); for (const a of this.m.agents.values()) from(a.events);
    const files = new Map();
    const tools = [...this.m.events, ...[...this.m.agents.values()].flatMap(a => a.events)].filter(e => e.k === 'tool' && isEditTool(e.name)).sort((a, b) => a.t - b.t);
    for (const t of tools) {
      const hunks = by.get(t.id)?.patch || (t.name === 'Write' && t.input.content ? [{ o: 0, n: 1, lines: t.input.content.split('\n').map(l => '+' + l) }] : null);
      if (!hunks) continue;
      const f = files.get(t.input.file_path) || { path: t.input.file_path, abs: t.input.file_path, status: 'M', hunks: [], add: 0, del: 0 };
      f.hunks = t.name === 'Write' ? hunks : [...f.hunks, ...hunks]; f.at = t.t; files.set(f.path, f);
    }
    for (const f of files.values()) for (const x of f.hunks) for (const l of x.lines) if (l[0] === '+') f.add++; else if (l[0] === '-') f.del++;
    return [...files.values()];
  }
  draw(r) {
    const files = r.repo ? r.files : this.own();
    files.sort((a, b) => b.at - a.at);
    const add = files.reduce((n, f) => n + f.add, 0), del = files.reduce((n, f) => n + f.del, 0);
    this.title.textContent = files.length ? `${files.length} file${files.length > 1 ? 's' : ''} changed` : 'Changes';
    this.sum.replaceChildren(...(files.length ? [h('ins', null, `+${add}`), h('del', null, `−${del}`)] : []));
    this.pick.hidden = !r.repo; if (r.branch) this.pick.title = `Branch ${r.branch}`;
    const firstTime = !this.old; const next = new Map(), els = [];
    files.forEach((f, i) => {
      const key = f.path, sig = `${f.at}|${f.add}|${f.del}|${f.hunks.length}`, was = this.files.get(key);
      if (was && was.sig === sig) { next.set(key, was); els.push(was.el); return; }
      const lines = new Set(f.hunks.flatMap(x => x.lines.filter(l => l[0] === '+').map(l => l.slice(1))));
      const fresh = firstTime ? null : new Set([...lines].filter(l => l.trim() && !was?.lines.has(l)));
      const rec = { sig, lines, el: this.file(f, r.repo, fresh, was ? was.open : i < 12) };
      Object.defineProperty(rec, 'open', { get: () => !this.shut.has(key) && rec.el.open });
      next.set(key, rec); els.push(rec.el);
    });
    this.files = next; this.old = true;
    const keep = this.list.scrollTop;
    this.list.replaceChildren(...els);
    if (!files.length) this.list.append(h('p.quiet', null, 'Nothing changed yet. Edits show up here as they land.'));
    if (r.more) this.list.append(h('p.quiet', null, `${r.more} more new files not shown`));
    this.list.scrollTop = this.follow ? 0 : keep;
  }
  file(f, repo, fresh, open) {
    const abs = f.abs || `${repo}/${f.path}`, who = this.m.touched.get(abs), a = who?.agent && this.m.agents.get(who.agent);
    const name = f.abs ? relative(f.path, this.m.meta?.cwd) : f.path;
    const c2 = name.lastIndexOf('/') + 1;
    const d = h('details.file', { open }, h('summary', null,
      who ? h('i.who', { style: `--c:${a ? `var(--a${a.colour})` : 'var(--accent)'}`, title: a ? a.desc : 'The main thread' }) : h('i.who'),
      h('span.name', { title: abs }, h('span', null, name.slice(0, c2)), h('b', null, name.slice(c2))),
      f.status === 'A' ? h('small', null, 'new') : f.status === 'D' ? h('small', null, 'deleted') : f.status === 'R' ? h('small', { title: f.from }, 'renamed') : null,
      h('ins', null, `+${f.add}`), h('del', null, `−${f.del}`)));
    const fill = limit => {
      const x = diffHtml(f.hunks, langOf(f.path), { limit, fresh });
      d.querySelector('.diff')?.remove(); d.querySelector('.folded')?.remove();
      d.append(f.binary ? h('p.quiet.diff', null, f.nested ? 'A separate git repository inside this one' : 'Not a text file') : h('div.diff', { html: x.html }));
      if (x.hidden || f.cut) d.append(h('button.folded', { type: 'button', onclick: () => fill(Infinity) }, x.hidden ? `${x.hidden} more lines` : 'The rest is too long to show'));
    };
    if (open) fill(160); else d.addEventListener('toggle', () => { if (d.open && !d.querySelector('.diff')) fill(160); });
    return d;
  }
  type() {
    const b = this.m.live.find(x => x.kind === 'tool' && isEditTool(x.name));
    if (!b) { this.typing.hidden = true; return; }
    if (this.raf) return;
    this.raf = setTimeout(() => {
      this.raf = 0;
      const now = this.m.live.find(x => x.kind === 'tool' && isEditTool(x.name));
      if (!now) return void (this.typing.hidden = true);
      const x = partial(now.s), text = now.name === 'Write' ? x.content : x.new_string;
      if (!x.file_path) return;
      this.typing.hidden = false;
      this.typing.replaceChildren(h('p', null, h('span.pulse', null, now.name === 'Write' ? 'Writing ' : 'Editing '), h('b', null, relative(x.file_path, this.m.meta?.cwd))), text ? liveCode(text, x.file_path, 12) : '');
    }, 60);
  }
}

export class Wall {
  constructor(open) {
    this.open = open; this.tiles = new Map(); this.grid = h('div.wallgrid'); this.head = h('h1');
    this.el = h('div.wall', null, h('header.bar', null, this.head), this.grid);
    this.tick = setInterval(() => this.draw(), 1000); this.draw();
  }
  ids() {
    const own = [...store.threads.values()].filter(t => !t.archived && t.state && t.state !== 'idle').map(t => t.id);
    const rest = store.live.filter(s => s.busy || Date.now() - s.at < 15 * 60000 || childrenOf('w:' + s.session).some(k => k.busy)).sort((a, b) => a.started - b.started).map(s => 'w:' + s.session);
    // A lead comes first, with what it started right behind it.
    const all = [...own, ...rest], out = [], seen = new Set();
    const add = id => { if (seen.has(id) || !all.includes(id)) return; seen.add(id); out.push(id); childrenOf(id).forEach(s => add('w:' + s.session)); };
    all.filter(id => { const s = id.startsWith('w:') && store.live.find(x => 'w:' + x.session === id); return !s || !all.includes(s.parent); }).forEach(add); all.forEach(add);
    return out.slice(0, 20);
  }
  close() { clearInterval(this.tick); for (const t of this.tiles.values()) t.close(); }
  draw() {
    const ids = this.ids(), want = new Map();
    for (const id of ids) {
      const m = model(id); want.set(id, [m, null]);
      for (const a of m.running()) if (want.size < 28) want.set(`${id}#${a.key}`, [m, a]);
    }
    for (const [k, t] of this.tiles) if (!want.has(k) || want.get(k)[0] !== t.m) { t.close(); t.el.remove(); this.tiles.delete(k); }
    for (const [k, [m, a]] of want) {
      let t = this.tiles.get(k);
      if (!t) {
        const feed = new Feed(m, { compact: true, agent: a?.key || null });
        t = { m, feed, name: h('strong'), sub: h('small'), close: () => feed.close() };
        t.el = h('article.lane.tile' + (a ? '.child' : ''), { style: `--c:${a ? `var(--a${a.colour})` : 'var(--accent)'}` }, h('header', null, h('button.title', { type: 'button', onclick: () => this.open(m.id) }, t.name), t.sub), feed.el);
        this.tiles.set(k, t); this.grid.append(t.el);
      }
      const x = m.meta || {}, state = a ? 'running' : x.state;
      t.name.textContent = a ? a.desc : x.title || 'New thread';
      t.sub.textContent = a ? facts(a) : [machineOf(x.machine)?.label, base(x.project || x.cwd), x.account, x.parent && 'agent', { waiting: 'needs you', idle: 'quiet', agents: 'agents working' }[state]].filter(Boolean).join(' · ');
      t.el.classList.toggle('over', state === 'idle'); t.el.classList.toggle('needs', state === 'waiting');
    }
    const n = this.tiles.size, order = [...want.keys()].map(k => this.tiles.get(k).el);
    if (order.some((el, i) => this.grid.children[i] !== el)) this.grid.append(...order);
    this.grid.style.setProperty('--n', Math.max(1, Math.min(n <= 1 ? 1 : n <= 4 ? 2 : n <= 9 ? 3 : 4, Math.floor(this.grid.clientWidth / 320))));
    const busy = [...want.keys()].length;
    this.head.textContent = busy ? `${busy} agent${busy > 1 ? 's' : ''} at work` : 'Everything running';
    if (!n && !this.none) this.grid.append(this.none = h('p.quiet', null, 'Nothing is running. Start a thread, or run claude in any terminal and it shows up here.')); else if (n) { this.none?.remove(); this.none = null; }
    const key = ids.join(); if (key !== this.key) { this.key = key; this.onIds?.(ids); }
  }
}
