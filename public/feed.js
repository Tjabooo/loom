// One conversation as a list of rows: the main thread, a sub agent's lane, or a tile on the wall.
import { h, esc, picture, duration, count, relative, clock, attempt, api } from './util.js';
import { prose, diffHtml, hunksOf, langOf, tally, partial, codeBlock } from './code.js';
import { isAgentTool, isEditTool, placeOf } from './store.js';

const first = s => String(s || '').trim().split('\n')[0];
export function summary(name, x = {}, cwd) {
  const p = f => relative(f, cwd);
  switch (name) {
    case 'Bash': return ['Ran', x.description || first(x.command)];
    case 'Read': return ['Read', p(x.file_path) + (x.offset ? `:${x.offset}${x.limit ? `-${x.offset + x.limit}` : ''}` : '')];
    case 'Edit': case 'MultiEdit': return ['Edited', p(x.file_path)];
    case 'Write': return ['Wrote', p(x.file_path)];
    case 'NotebookEdit': return ['Edited', p(x.notebook_path)];
    case 'Grep': return ['Searched', `${x.pattern}${x.path ? ` in ${p(x.path)}` : ''}`];
    case 'Glob': return ['Looked for', x.pattern];
    case 'WebFetch': return ['Fetched', x.url];
    case 'WebSearch': return ['Searched the web', x.query];
    case 'Agent': case 'Task': return ['Started', x.description || 'a sub agent'];
    case 'Skill': return ['Used skill', x.skill];
    case 'AskUserQuestion': return ['Asked you', first(x.questions?.[0]?.question)];
    case 'ExitPlanMode': return ['Proposed a plan', ''];
    case 'TodoWrite': return ['Updated its list', `${(x.todos || []).filter(t => t.status === 'completed').length} of ${(x.todos || []).length} done`];
    case 'SendMessage': return ['Messaged', x.to || ''];
  }
  const mcp = name.match(/^mcp__(.+?)__(.+)$/);
  const hint = Object.values(x).find(v => typeof v === 'string');
  return [mcp ? `${mcp[2].replace(/_/g, ' ')} (${mcp[1].replace(/_/g, ' ')})` : name, first(hint).slice(0, 160)];
}

const NOW = { Edited: 'Editing', Wrote: 'Writing', Ran: 'Running', Started: 'Starting', Searched: 'Searching', Fetched: 'Fetching', Read: 'Reading' };

export class Feed {
  constructor(model, { agent = null, compact = false, onMore } = {}) {
    Object.assign(this, { model, agent, compact, onMore });
    this.tools = new Map(); this.rows = h('div.rows'); this.tip = h('div.rows.tip');
    this.el = h('div.feed' + (compact ? '.compact' : ''), { tabIndex: -1 }, this.rows, this.tip);
    this.stick = true;
    this.el.addEventListener('scroll', () => { this.stick = this.el.scrollHeight - this.el.scrollTop - this.el.clientHeight < 60; }, { passive: true });
    this.size = new ResizeObserver(() => this.follow()); this.size.observe(this.el); this.size.observe(this.rows);
    this.off = model.subscribe((what, e) => this.on(what, e));
    if (model.ready || model.error) this.fill();
    else this.rows.append(h('p.quiet', null, 'Loading…'));
  }
  close() { this.off(); this.size.disconnect(); }
  follow() { if (this.stick) this.el.scrollTop = this.el.scrollHeight; }
  source() { return this.agent ? this.model.agents.get(this.agent)?.events || [] : this.model.events; }
  fill() {
    this.rows.replaceChildren(); this.tools.clear(); this.group = null;
    if (this.model.error) return void this.rows.append(h('p.quiet', null, this.model.error));
    if (this.model.more && !this.agent && this.onMore) this.rows.append(h('button.more', { type: 'button', onclick: this.onMore }, 'Show earlier'));
    const src = this.source();
    for (const e of this.compact ? src.slice(-120) : src) this.add(e);
    this.drawLive(); this.stick = true; this.follow();
  }
  on(what, e) {
    if (what === 'reset') return this.fill();
    if (what === 'live') return this.agent || this.later();
    if (what === 'event') {
      if ((e.agent || null) !== this.agent) { if (!this.agent && e.k === 'task') this.add(e); return; }
      this.add(e);
      if (this.compact) while (this.rows.children.length > 160) this.rows.firstChild.remove();
      if (!this.agent) this.drawLive();
      this.follow();
    }
  }
  later() { if (!this.raf) this.raf = setTimeout(() => requestAnimationFrame(() => { this.raf = 0; this.drawLive(); this.follow(); }), 25); }

  // The warp: one line for the main thread and one for every sub agent alive at that moment.
  warp(e, node) {
    if (this.compact) return null;
    const w = h('div.warp', { 'aria-hidden': 'true' }, h('i', { style: '--s:0;--c:var(--accent)' }));
    for (const [s, c] of (e?.lanes || this.model.slots.map((a, i) => a && [i, a.colour]).filter(Boolean)).slice(0, 7)) if (s < 7) w.append(h('i', { style: `--s:${s + 1};--c:var(--a${c})` }));
    if (node) w.append(h('b' + (node.end ? '.end' : ''), { style: `--s:${node.slot + 1};--c:${node.colour}` }));
    return w;
  }
  row(e, cls, ...kids) {
    const r = h('div.row' + cls, null, this.warp(e), h('div.cell', null, ...kids));
    this.rows.append(r); return r;
  }
  add(e) {
    if (['text', 'tool', 'user'].includes(e.k)) this.spoke = true;
    if (!['tool', 'out', 'think', 'task'].includes(e.k)) this.group = null;
    switch (e.k) {
      case 'user': return this.user(e);
      case 'text': return void this.row(e, '.text' + (e.err ? '.bad' : ''), prose(e.text, this.model.meta?.machine));
      case 'think': return void this.row(e, '.think', h('details', null, h('summary', null, 'Thought'), prose(e.text, this.model.meta?.machine)));
      case 'tool': return this.tool(e);
      case 'out': return this.out(e);
      case 'task': return this.task(e);
      case 'note': return void this.row(e, '.note' + (e.level === 'bad' ? '.bad' : ''), e.text);
      case 'asked': {
        if (e.how === 'gone' || !e.was) return;
        const [v, o] = summary(e.was.tool, e.was.input, this.model.meta?.cwd);
        return void this.row(e, '.note', e.was.tool === 'AskUserQuestion' ? `You answered: ${e.note || ''}` : e.how === 'always' && isEditTool(e.was.tool) ? 'Allowed all edits from here on' : `${{ yes: 'Allowed', always: 'Always allowed', no: 'Refused' }[e.how]}: ${isEditTool(e.was.tool) ? 'changing' : e.was.tool === 'Bash' ? 'running' : v} ${o}`);
      }
      case 'turn': return this.turn(e);
    }
  }
  user(e) {
    const long = e.text.length > (this.agent ? 240 : 1800);
    const t = h('div.said', null, long ? h('details', null, h('summary', null, e.text.slice(0, this.agent ? 160 : 600).trim() + '…'), h('div', null, e.text)) : e.text);
    this.row(e, '.user', e.images ? h('div.pics', null, e.images.map(n => picture('/blob/' + n))) : null, e.text ? t : null);
  }
  turn(e) {
    if (e.limit) {
      const { accounts, usage } = placeOf(this.model.meta?.machine), others = accounts.filter(a => a.id !== e.limit.account && usage[a.id]?.plan && (usage[a.id].five?.used ?? 0) < 98);
      const go = id => attempt(api('command', { id: this.model.id, command: { c: 'account', account: id, go: true } }));
      return void this.row(e, '.limit', h('p', null, h('strong', null, `${e.limit.account} is out of usage`), e.limit.resets ? ` until ${clock(e.limit.resets)}. ` : '. ', others.length ? 'Another account can carry on with the same conversation.' : 'No other account has room right now.'),
        ...others.map(a => h('button', { type: 'button', onclick: () => go(a.id) }, `Continue on ${a.label}`)));
    }
    if (e.err) return void this.row(e, '.note.bad', e.err);
    // A finished background agent wakes the main thread; if it had nothing to say there is nothing to show.
    if (!this.compact && this.spoke) this.row(e, '.turn', h('span', { title: e.cost ? `$${e.cost.toFixed(2)} at API prices so far` : '' }, `${duration(e.ms || 0)} · ${clock(e.t)}`));
    this.spoke = false;
  }
  task(e) {
    if (this.agent) return;
    const a = this.model.agents.get(e.key); if (!a || !e.status || e.same) return;
    if (e.status === 'running') {
      const t = this.tools.get(e.key);
      if (t && !this.compact && !t.dot) { t.dot = true; t.row.querySelector('.warp')?.append(h('b', { style: `--s:${a.slot + 1};--c:var(--a${a.colour})` })); }
      return;
    }
    const facts = [e.ms && duration(e.ms), e.tokens && `${count(e.tokens)} tokens`].filter(Boolean).join(' · ');
    const r = this.row(e, '.done', h('span', { style: `color:var(--a${a.colour})` }, a.desc || 'Sub agent'), ` ${{ completed: 'finished', failed: 'failed', stopped: 'was stopped' }[e.status] || e.status}`, facts ? h('small', null, facts) : null);
    r.querySelector('.warp')?.append(h('b.end', { style: `--s:${(a.was ?? 0) + 1};--c:var(--a${a.colour})` }));
    this.group = null;
  }
  tool(e) {
    const cwd = this.model.meta?.cwd, [verb, what] = summary(e.name, e.input, cwd);
    const edit = isEditTool(e.name), agent = isAgentTool(e.name);
    const head = h('button.head', { type: 'button', 'aria-expanded': 'false' }, h('span.verb', null, NOW[verb] || verb), h('span.what', { title: what }, what), h('span.stat'));
    const box = h('div.body', { hidden: true }), extra = h('div.extra');
    const t = { e, verb, head, box, extra, edit };
    if (agent) { const a = this.model.agents.get(e.id); head.style.setProperty('--c', `var(--a${a?.colour ?? 0})`); }
    head.onclick = () => { const openIt = box.hidden; if (openIt) this.detail(t); box.hidden = !openIt; head.setAttribute('aria-expanded', openIt); this.stick = false; };
    const wrap = h('div.tool.busy' + (agent ? '.agent' : ''), null, head, extra, box);
    // Runs of small steps share one row and fold, so the prose stays readable.
    if (!edit && !agent && this.group) { this.group.cell.append(wrap); t.row = this.group.row; this.fold(); }
    else { t.row = this.row(e, '.tools', wrap); this.group = edit || agent ? null : { row: t.row, cell: t.row.querySelector('.cell') }; }
    t.wrap = wrap; this.tools.set(e.id, t);
    if (edit) this.diff(t, hunksOf(e.name, e.input));
  }
  fold() {
    const g = this.group, all = [...g.cell.querySelectorAll(':scope > .tool')], keep = this.compact ? 3 : 4;
    if (all.length <= keep + 1 || g.open) return;
    all.slice(0, -keep).forEach(x => { x.hidden = true; });
    g.btn ||= g.cell.insertBefore(h('button.folded', { type: 'button', onclick: () => { g.open = true; g.btn.remove(); g.cell.querySelectorAll('.tool').forEach(x => { x.hidden = false; }); } }), g.cell.firstChild);
    g.btn.textContent = `${all.length - keep} earlier steps`;
  }
  diff(t, hunks, limit = this.compact ? 8 : 18) {
    const { add, del } = tally(hunks), d = diffHtml(hunks, langOf(t.e.input.file_path), { limit });
    t.head.querySelector('.stat').replaceChildren(h('ins', null, `+${add}`), h('del', null, `−${del}`));
    t.extra.replaceChildren(h('div.diff', { html: d.html }));
    if (d.hidden) t.extra.append(h('button.folded', { type: 'button', onclick: () => { this.stick = false; this.diff(t, hunks, Infinity); } }, `${d.hidden} more lines`));
  }
  out(e) {
    const t = this.tools.get(e.id);
    if (!t) return;
    t.out = e; t.wrap.classList.remove('busy'); t.head.querySelector('.verb').textContent = t.verb;
    if (e.err) { t.wrap.classList.add('bad'); if (!/user said no|doesn't want/.test(e.text)) t.extra.append(h('p.err', null, first(e.text.replace(/<\/?tool_use_error>/g, '')).slice(0, 300))); }
    if (e.patch && t.edit) this.diff(t, e.patch);
    if (e.images) t.extra.append(h('div.pics', null, e.images.map(n => picture('/blob/' + n))));
    if (!t.box.hidden) this.detail(t);
  }
  detail(t) {
    const x = t.e.input, parts = [];
    if (t.e.name === 'Bash') parts.push(codeBlock(x.command || '', 'sh'));
    else if (isAgentTool(t.e.name)) parts.push(`<div class="said">${esc(x.prompt || '')}</div>`);
    else if (!t.edit) parts.push(codeBlock(Object.entries(x).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v, null, 1)}`).join('\n'), ''));
    if (t.out?.text) parts.push(codeBlock(t.out.text.replace(/\x1b\[[\d;]*m/g, ''), t.e.name === 'Read' ? langOf(x.file_path) : ''));
    else if (!t.out) parts.push('<p class="quiet">Still running</p>');
    t.box.innerHTML = parts.join('');
  }
  // What is being written this very moment: prose, thinking, or the code inside a tool call.
  drawLive() {
    if (this.agent) return;
    const m = this.model, kids = [];
    for (const b of m.live) {
      if (b.kind === 'text' && b.s.trim()) kids.push(h('div.row.text.now', null, this.warp(), h('div.cell', null, prose(b.s, this.model.meta?.machine))));
      else if (b.kind === 'think') kids.push(h('div.row.note', null, this.warp(), h('div.cell.pulse', null, b.s.trim() ? b.s.trim().split('\n').pop().slice(-160) : 'Thinking')));
      else if (b.kind === 'tool') {
        const x = partial(b.s), [verb, what] = summary(b.name, x, m.meta?.cwd);
        const now = NOW[verb] || verb;
        const text = b.name === 'Write' ? x.content : isEditTool(b.name) ? x.new_string : '';
        kids.push(h('div.row.tools', null, this.warp(), h('div.cell', null, h('div.tool.busy', null, h('div.head', null, h('span.verb', null, now), h('span.what', null, what)), text ? h('div.extra', null, liveCode(text, x.file_path, this.compact ? 6 : 14)) : null))));
      }
    }
    const state = m.meta?.state;
    if (!kids.length && state === 'running') kids.push(h('div.row.note', null, this.warp(), h('div.cell.pulse', null, 'Working')));
    this.tip.replaceChildren(...kids);
  }
}
export function liveCode(text, path, n) {
  const lines = text.split('\n'), from = Math.max(0, lines.length - n);
  const d = diffHtml([{ o: 0, n: from + 1, lines: lines.slice(from).map(l => '+' + l) }], langOf(path));
  return h('div.diff.typing', { html: d.html });
}
