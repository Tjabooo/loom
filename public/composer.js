// Where you write: text, images, slash commands, @files, and the settings for the thread.
import { h, api, attempt, menu, toast, picture, base, count, tilde, left, percent, windowNow } from './util.js';
import { addAccount } from './accounts.js';
import { atMachine, command, isEditTool, placeOf } from './store.js';
import { diffHtml, hunksOf, langOf, prose } from './code.js';

const OK = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
export const MODES = [
  { id: 'auto', label: 'Auto', about: 'Works on its own, checks risky steps' },
  { id: 'default', label: 'Ask', about: 'Asks before it changes anything' },
  { id: 'acceptEdits', label: 'Accept edits', about: 'Edits freely, asks before commands' },
  { id: 'plan', label: 'Plan', about: 'Reads and plans, changes nothing' },
];
const EFFORT = ['low', 'medium', 'high', 'xhigh', 'max'];
const MODELS = [{ id: 'opus', name: 'Opus' }, { id: 'sonnet', name: 'Sonnet' }, { id: 'haiku', name: 'Haiku' }, { id: 'fable', name: 'Fable' }];

async function shrink(file) {
  // Large screenshots are scaled to what the model looks at anyway, which keeps them under its size limit.
  if (!OK.includes(file.type) || file.size > 3.5e6) {
    const bmp = await createImageBitmap(file).catch(() => { throw new Error(`${file.name || 'That file'} is not an image loom can read`); });
    const k = Math.min(1, 2576 / Math.max(bmp.width, bmp.height)), c = new OffscreenCanvas(Math.round(bmp.width * k), Math.round(bmp.height * k));
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    file = await c.convertToBlob({ type: 'image/webp', quality: .9 });
  }
  const url = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(file); });
  return (await api('image', { type: file.type, data: url.slice(url.indexOf(',') + 1) })).name;
}

export class Composer {
  /** `get` returns the current settings, `set` changes one, `send` receives { text, images }. */
  constructor({ key, get, set, send, stop, cwd }) {
    Object.assign(this, { key, get, set, send, stop, cwd }); this.images = [];
    this.input = h('textarea', { rows: 1, placeholder: 'What should Claude do?', 'aria-label': 'Message', spellcheck: false, oninput: () => { this.grow(); this.save(); this.suggest(); }, onkeydown: e => this.keys(e), onpaste: e => this.paste(e) });
    this.thumbs = h('div.thumbs', { hidden: true });
    this.file = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true, onchange: () => { this.attach(this.file.files); this.file.value = ''; } });
    this.go = h('button.go', { type: 'button', onclick: () => this.submit() }, 'Send');
    this.halt = h('button.halt', { type: 'button', title: 'Esc', onclick: () => this.stop?.(), hidden: true }, 'Stop');
    this.opts = h('div.opts'); this.hint = h('div.suggest', { hidden: true });
    this.el = h('div.composer', null, this.hint, h('div.box', null, this.thumbs, this.input, h('div.under', null, h('button.quietly', { type: 'button', title: 'Attach images (or paste, or drop them anywhere)', onclick: () => this.file.click() }, 'Image'), this.opts, this.halt, this.go)), this.file);
    const saved = JSON.parse(localStorage['draft:' + key] || 'null');
    if (saved) { this.input.value = saved.text; this.images = saved.images || []; }
    this.drawThumbs(); this.draw(); requestAnimationFrame(() => this.grow());
  }
  save() { const text = this.input.value; if (text || this.images.length) localStorage['draft:' + this.key] = JSON.stringify({ text, images: this.images }); else delete localStorage['draft:' + this.key]; }
  grow() { this.input.style.height = 'auto'; this.input.style.height = Math.min(this.input.scrollHeight, innerHeight * .4) + 'px'; }
  focus() { this.input.focus(); }
  draw() {
    const s = this.get(), at = placeOf(s.machine), model = [...at.models, ...MODELS].find(m => m.id === s.model), acc = at.accounts.find(a => a.id === s.account);
    const chip = (label, title, items) => h('button.quietly', { type: 'button', title, onclick: e => menu(e.currentTarget, items()) }, label);
    const efforts = model?.effort?.length ? model.effort : EFFORT;
    this.opts.replaceChildren(...[
      at.accounts.length > 1 && chip(acc?.label || s.account, 'Account', () => at.accounts.map(a => {
        const u = at.usage[a.id], say = (w, name) => (w ? `${name} ${percent(w.used)}${w.resets ? `, ${left(w.resets)} left` : ''}` : '');
        return { label: a.label, on: a.id === s.account, about: !u ? '' : !u.plan ? 'not signed in' : [say(windowNow(u.five), '5 h'), say(windowNow(u.week), 'week')].filter(Boolean).join(' · '), run: () => this.set('account', a.id) };
      }).concat(s.machine ? [] : ['-', { label: 'Add an account', run: addAccount }])),
      chip(model?.name || s.model, 'Model', () => (at.models.length ? at.models : MODELS).map(m => ({ label: m.name, about: m.about, on: m.id === s.model, run: () => this.set('model', m.id) }))),
      chip(s.effort || 'effort', 'Effort', () => efforts.map(e => ({ label: e, on: e === s.effort, run: () => this.set('effort', e) }))),
      chip(MODES.find(m => m.id === s.mode)?.label || s.mode, 'Permissions (Shift+Tab)', () => MODES.map(m => ({ label: m.label, about: m.about, on: m.id === s.mode, run: () => this.set('mode', m.id) }))),
      s.context && s.contextMax ? h('span.ctx', { title: `${count(s.context)} of ${count(s.contextMax)} tokens in context` }, h('i', { style: `width:${Math.min(100, s.context / s.contextMax * 100)}%` })) : null,
    ].filter(Boolean));
    const busy = ['running', 'waiting'].includes(s.state);
    this.halt.hidden = !busy; this.go.textContent = busy ? 'Send now' : 'Send';
  }
  async attach(files) {
    for (const f of [...files].filter(f => f.type.startsWith('image/')).slice(0, 20)) {
      this.pending = (this.pending || 0) + 1;
      await attempt(shrink(f).then(n => { if (!this.images.includes(n)) this.images.push(n); }));
      this.pending--; this.drawThumbs(); this.save();
    }
  }
  drawThumbs() {
    this.thumbs.hidden = !this.images.length;
    this.thumbs.replaceChildren(...this.images.map(n => h('div', null, picture('/blob/' + n), h('button.x', { type: 'button', 'aria-label': 'Remove image', onclick: () => { this.images = this.images.filter(x => x !== n); this.drawThumbs(); this.save(); } }, '×'))));
  }
  paste(e) { const f = [...e.clipboardData.files].filter(x => x.type.startsWith('image/')); if (f.length) { e.preventDefault(); this.attach(f); } }
  async submit() {
    if (this.sending) return;
    if (this.pending) return toast('An image is still being added');
    const text = this.input.value.trim(), images = this.images;
    if (!text && !images.length) return;
    this.sending = true; this.go.disabled = true;
    try {
      await this.send({ text, images });
      this.input.value = ''; this.images = []; this.drawThumbs(); this.grow(); this.save(); this.hint.hidden = true;
    } catch (e) { toast(e.message, true); }
    this.sending = false; this.go.disabled = false;
  }
  keys(e) {
    if (!this.hint.hidden && this.found?.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); this.pos = (this.pos + (e.key === 'ArrowDown' ? 1 : -1) + this.found.length) % this.found.length; return this.drawHint(); }
      if ((e.key === 'Enter' && !e.shiftKey) || (e.key === 'Tab' && !e.shiftKey)) { e.preventDefault(); return this.take(this.found[this.pos]); }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.hint.hidden = true; return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.submit(); }
    else if (e.key === 'Tab' && e.shiftKey) { e.preventDefault(); const i = MODES.findIndex(m => m.id === this.get().mode); this.set('mode', MODES[(i + 1) % MODES.length].id); }
    else if (e.key === 'Escape' && !this.halt.hidden) { e.preventDefault(); this.stop?.(); }
  }
  async suggest() {
    const upto = this.input.value.slice(0, this.input.selectionStart), slash = upto.match(/^\/([\w:-]*)$/), at = upto.match(/(?:^|\s)@([^\s@]*)$/);
    const mine = this.asked = {}; let found = [];
    if (slash) found = placeOf(this.get().machine).commands.filter(c => c.name.toLowerCase().includes(slash[1].toLowerCase())).sort((a, b) => b.name.startsWith(slash[1]) - a.name.startsWith(slash[1])).slice(0, 10).map(c => ({ text: '/' + c.name, about: c.description, from: 0 }));
    else if (at) found = (await api(`files?${new URLSearchParams({ cwd: this.cwd(), q: at[1], ...atMachine(this.get().machine) })}`).catch(() => [])).map(f => ({ text: '@' + f, from: upto.length - at[1].length - 1 }));
    if (mine !== this.asked) return;
    this.found = found; this.pos = 0; this.end = upto.length; this.drawHint();
  }
  drawHint() {
    this.hint.hidden = !this.found.length;
    this.hint.replaceChildren(...this.found.map((f, i) => h('button' + (i === this.pos ? '.at' : ''), { type: 'button', onpointerdown: e => { e.preventDefault(); this.take(f); } }, h('span', null, f.text), f.about ? h('small', null, f.about) : null)));
  }
  take(f) {
    const v = this.input.value;
    this.input.value = `${v.slice(0, f.from)}${f.text} ${v.slice(this.end)}`;
    const p = f.from + f.text.length + 1; this.input.setSelectionRange(p, p); this.hint.hidden = true; this.save(); this.grow();
  }
}

/** Permission requests and questions, right above the composer. */
export function askCard(m, e) {
  const from = e.agent && m.agents.get(e.agent), answer = c => attempt(command(m.id, { c: 'answer', id: e.id, ...c }));
  const who = from ? h('span.from', { style: `color:var(--a${from.colour})` }, from.desc) : null;
  if (e.tool === 'AskUserQuestion') return question(e, who, answer);
  const x = e.input, body = [];
  if (e.tool === 'ExitPlanMode') {
    const say = h('textarea', { rows: 1, placeholder: 'What should change? (optional)', 'aria-label': 'Feedback on the plan' });
    return h('div.ask', null, h('p', null, 'Start on this plan?'), plan(x.plan || '', m.meta?.machine), say, h('div.btns', null,
      h('button.go', { type: 'button', onclick: () => answer({ allow: true }) }, 'Start'), h('button', { type: 'button', onclick: () => answer({ allow: false, message: say.value.trim() || 'Keep planning.' }) }, 'Keep planning')));
  }
  if (x.command) body.push(h('pre', null, x.command)); else if (isEditTool(e.tool)) body.push(h('small', null, tilde(x.file_path)), h('div.diff.peek', { html: diffHtml(hunksOf(e.tool, x), langOf(x.file_path), { limit: 200 }).html }));
  else if (x.file_path) body.push(h('pre', null, tilde(x.file_path)));
  else body.push(h('pre', null, Object.entries(x).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n').slice(0, 1500)));
  const verb = { Bash: 'Run this command?', Write: `Write ${base(x.file_path)}?`, Edit: `Edit ${base(x.file_path)}?`, WebFetch: 'Fetch this page?' }[e.tool] || `Use ${e.tool.replace(/^mcp__/, '').replace(/__/g, ': ')}?`;
  const always = e.always?.length ? describeRule(e.always) : '';
  return h('div.ask', null, h('p', null, verb, who), e.why ? h('small', null, e.why) : null, ...body, h('div.btns', null,
    h('button.go', { type: 'button', onclick: () => answer({ allow: true }) }, 'Allow'),
    always ? h('button', { type: 'button', onclick: () => answer({ allow: true, always: true }) }, always) : null,
    h('button', { type: 'button', onclick: () => answer({ allow: false }) }, 'Refuse')));
}
const plan = (t, machine) => { const p = prose(t, machine); p.classList.add('plan'); return p; };
function describeRule(list) {
  const u = list[0];
  if (u.type === 'setMode') return u.mode === 'acceptEdits' ? 'Allow all edits' : `Switch to ${u.mode}`;
  if (u.type === 'addDirectories') return `Always allow ${tilde(u.directories?.[0] || 'this folder')}`;
  const r = u.rules?.[0];
  return r ? `Always allow ${r.ruleContent ? r.ruleContent.slice(0, 40) : r.toolName}` : 'Always allow';
}
function question(e, who, answer) {
  const picks = {}, qs = e.input.questions || [], card = h('div.ask.question');
  const send = h('button.go', { type: 'button', onclick: () => {
    const answers = {};
    for (const q of qs) { const p = picks[q.question], own = p.own.value.trim(); answers[q.question] = [...p.set, ...(own ? [own] : [])].join(', '); }
    if (Object.values(answers).some(a => !a)) return toast('Pick an answer for each question, or write your own');
    answer({ allow: true, input: { ...e.input, answers }, note: Object.values(answers).join('; ') });
  } }, 'Answer');
  for (const q of qs) {
    const p = picks[q.question] = { set: new Set(), own: h('input', { placeholder: 'Or write your own answer', 'aria-label': 'Your own answer', onkeydown: ev => { if (ev.key === 'Enter') send.click(); } }) };
    const row = h('div.choices', null, q.options.map(o => h('button', { type: 'button', 'aria-pressed': 'false', onclick: ev => {
      const b = ev.currentTarget, was = p.set.has(o.label);
      if (!q.multiSelect) { p.set.clear(); row.querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', 'false')); }
      if (was) p.set.delete(o.label); else p.set.add(o.label);
      b.setAttribute('aria-pressed', String(!was));
    } }, h('strong', null, o.label), o.description ? h('small', null, o.description) : null)));
    card.append(h('p', null, q.question, who), row, p.own);
  }
  card.append(h('div.btns', null, send, h('button', { type: 'button', onclick: () => answer({ allow: false, message: 'The user skipped the question. Use your own judgment.' }) }, 'Skip')));
  return card;
}
