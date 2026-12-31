import { $, h, api, askText, attempt, menu, toast, ago, base, tilde, clock, left, percent, windowNow } from './util.js';
import { announce, childrenOf, command, model, on, reload, start, store } from './store.js';
import { Feed } from './feed.js';
import { Agents, Changes, Wall } from './panels.js';
import { Composer, askCard } from './composer.js';
import { addAccount } from './accounts.js';

const rail = $('#rail'), main = $('#main'), dock = $('#dock');
let view = null; // what is on screen: { close(), refresh(), composer }

// ---- thread list ----
const STATE = { running: 'working', agents: 'agents working', waiting: 'needs you' };
function item(t, id) {
  const say = [STATE[t.state] || '', t.agents ? `${t.agents} agent${t.agents > 1 ? 's' : ''}` : ''].filter(Boolean);
  const unread = !id.startsWith('w:') && t.updated > (+localStorage['seen:' + id] || 0) + 1500 && t.state === 'idle' && store.open !== id;
  return h('button.item' + (store.open === id && store.view !== 'wall' ? '.on' : '') + (t.state && t.state !== 'idle' ? '.' + t.state : '') + (unread ? '.unread' : ''),
    { type: 'button', onclick: () => open(id), oncontextmenu: e => { e.preventDefault(); if (!id.startsWith('w:')) threadMenu(e.currentTarget, t); } },
    h('span', null, t.title || 'New thread'), h('small', null, say.length ? (t.state !== 'waiting' && t.agents ? say.at(-1) : say[0]) : ago(t.updated || t.at)));
}
function threadMenu(anchor, t) {
  menu(anchor, [
    { label: 'Rename', run: () => askText('Name this thread', t.title, title => attempt(command(t.id, { c: 'set', title }))) },
    { label: 'Copy the resume command', run: () => { const a = store.accounts.find(x => x.id === t.account); navigator.clipboard.writeText(`cd ${JSON.stringify(t.cwd)} && claude --resume ${t.session}`); toast(`Copied. It runs on whichever account you start it with; this thread is on ${a?.label}.`); } },
    '-',
    { label: 'Archive', about: 'Stops it if it is running', run: () => attempt(api('archive', { id: t.id, archived: true }).then(() => { if (store.open === t.id) open(null); })) },
  ]);
}
// A thread with everything it started below it: built-in sub agents and sessions of their own.
const folded = new Set(JSON.parse(localStorage.folded || '[]'));
function branch(t, id, depth = 0) {
  const kids = depth < 4 ? childrenOf(id) : [], tasks = t.tasks || [], n = kids.length + tasks.length;
  const row = item({ ...t, agents: kids.filter(k => k.busy).length + tasks.length }, id);
  if (!n) return row;
  const shut = folded.has(id);
  const fold = h('button.fold', { type: 'button', 'aria-expanded': String(!shut), 'aria-label': shut ? 'Show agents' : 'Hide agents', onclick: () => { if (shut) folded.delete(id); else folded.add(id); localStorage.folded = JSON.stringify([...folded].slice(-50)); drawRail(); } }, shut ? '▸' : '▾');
  return h('div.branch', null, h('div.stem', null, fold, row), shut ? null : h('div.kids', null,
    tasks.map(a => h('button.item.running', { type: 'button', title: 'A sub agent inside this thread', onclick: () => { open(id); if (store.view === 'changes') show('thread'); } }, h('span', null, a.desc), h('small', null, 'working'))),
    kids.map(s => branch({ ...s, state: s.busy ? 'running' : 'idle' }, 'w:' + s.session, depth + 1))));
}
function outside() {
  const ids = new Set([...store.threads.values()].filter(t => !t.archived).map(t => t.id).concat(store.live.map(s => 'w:' + s.session)));
  const top = store.live.filter(s => !ids.has(s.parent)).sort((a, b) => a.started - b.started), stray = new Map(), out = [];
  for (const s of top) {
    // Agents whose lead is gone stay together under the name of their repository.
    if (s.unattended && s.linked) (stray.get(s.repo) || stray.set(s.repo, []).get(s.repo)).push(s);
    else out.push(branch({ ...s, state: s.busy ? 'running' : 'idle' }, 'w:' + s.session));
  }
  for (const [repo, list] of stray) out.push(h('div.branch', null, h('p.lost', { title: tilde(repo) }, `${base(repo)}, no lead running`), h('div.kids', null, list.map(s => branch({ ...s, state: s.busy ? 'running' : 'idle' }, 'w:' + s.session, 1)))));
  return out;
}
function drawRail() {
  const groups = new Map();
  for (const t of [...store.threads.values()].filter(t => !t.archived).sort((a, b) => b.updated - a.updated)) (groups.get(t.project) || groups.set(t.project, []).get(t.project)).push(t);
  const busy = [...store.threads.values()].filter(t => t.state && t.state !== 'idle').length + store.live.filter(s => s.busy).length;
  const scroll = $('.threads', rail)?.scrollTop || 0;
  rail.replaceChildren(
    h('div.top', null, h('button.new', { type: 'button', title: 'Ctrl+N', onclick: () => open(null) }, 'New thread'), h('button.wallbtn' + (store.view === 'wall' ? '.on' : ''), { type: 'button', title: 'Everything running on this machine (Ctrl+E)', onclick: () => show('wall') }, busy ? `Wall ${busy}` : 'Wall')),
    h('div.threads', null,
      ...[...groups].map(([dir, list]) => h('section', null, h('h3', { title: tilde(dir) }, base(tilde(dir))), list.slice(0, 30).map(t => branch(t, t.id)))),
      store.live.length ? h('section', null, h('h3', { title: 'Claude Code sessions running outside loom. You can follow them here.' }, 'In terminals'),
        outside()) : null),
    meters(), h('button.addaccount', { type: 'button', title: 'Sign in to another Claude account', onclick: addAccount }, 'Add an account'));
  $('.threads', rail).scrollTop = scroll;
}
function meters() {
  const line = (w, name, about) => h('div.window' + (w.used >= 90 ? '.high' : ''), { title: `${about}: ${percent(w.used)} used${w.resets ? `, resets ${new Date(w.resets).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false })}` : ''}` },
    h('small', null, name), h('span.meter', null, h('i', { style: `width:${Math.min(100, w.used)}%` })), h('b', null, percent(w.used)), h('small', null, w.resets ? left(w.resets) : ''));
  const rows = store.accounts.filter(a => store.usage[a.id]?.plan || store.usage[a.id]?.five).map(a => {
    const u = store.usage[a.id], five = windowNow(u.five), week = windowNow(u.week);
    return h('div.account', null, h('span', { title: `Read at ${clock(u.at)}` }, a.label), five ? line(five, '5 h', 'Five hours') : null, week ? line(week, 'week', 'This week') : null);
  });
  return rows.length ? h('button.accounts', { type: 'button', title: 'Used so far, and the time left until it resets. Click to refresh.', onclick: () => attempt(api('usage', {}).then(u => { store.usage = u; drawRail(); })) }, rows) : h('span');
}
setInterval(() => $('.accounts', rail)?.replaceWith(meters()), 30000); // the time left counts down

// ---- views ----
function clear() { view?.close(); view = null; main.replaceChildren(); dock.replaceChildren(); document.body.classList.remove('wallview', 'nodock', 'focus-agents', 'focus-changes'); }
function show(v) {
  if (v === 'wall') {
    store.view = 'wall'; clear(); document.body.classList.add('wallview');
    const w = new Wall(id => open(id)); w.onIds = ids => announce(ids); main.append(w.el); announce(w.ids()); view = w; drawRail(); return;
  }
  if (store.view === 'wall') { store.view = v; return open(store.open); }
  store.view = store.view === v ? 'thread' : v;
  document.body.classList.toggle('focus-agents', store.view === 'agents'); document.body.classList.toggle('focus-changes', store.view === 'changes');
  drawTabs();
}
function drawTabs() { document.querySelectorAll('.tabs button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.v === store.view))); }

// Where you were before, for the mouse's back button and Alt+Left.
const trail = [];
const here = () => (store.view === 'wall' ? 'wall' : store.open);
function back() { while (trail.length) { const to = trail.pop(); if (to === here()) continue; if (to === 'wall') show('wall'); else open(to, true); return; } }
const nameOf = id => (id.startsWith('w:') ? store.live.find(s => 'w:' + s.session === id) : store.threads.get(id))?.title;

function open(id, returning) {
  if (!returning && view && here() !== id) { trail.push(here()); trail.splice(0, trail.length - 50); }
  if (store.view === 'wall') store.view = 'thread';
  store.open = id; if (id && !id.startsWith('w:')) localStorage.open = id;
  clear();
  if (!id) { fresh(); announce([]); return drawRail(); }
  localStorage['seen:' + id] = Date.now();
  thread(id); drawRail();
  document.body.classList.toggle('focus-agents', store.view === 'agents'); document.body.classList.toggle('focus-changes', store.view === 'changes'); drawTabs();
}

function thread(id, given) {
  const m = given || model(id), feed = new Feed(m, { onMore: () => attempt(reload(id, 3000).then(n => { if (store.open === id) { clear(); thread(id, n); } })) });
  const agents = new Agents(m, { open, onIds: ids => announce([id, ...ids]) }), changes = new Changes(m);
  const title = h('h1'), where = h('p'), asks = h('div.asks');
  const tabs = h('div.tabs', { role: 'group', 'aria-label': 'View' }, ...[['thread', 'Thread', 'Alt+1'], ['agents', 'Agents', 'Alt+2'], ['changes', 'Changes', 'Alt+3']].map(([v, l, k]) => h('button', { type: 'button', 'data-v': v, title: k, onclick: () => show(v) }, l)));
  let foot;
  if (id.startsWith('w:')) {
    foot = h('div.elsewhere');
  } else {
    foot = new Composer({
      key: id, cwd: () => m.meta.cwd, get: () => m.meta,
      set: (k, v) => attempt(command(id, k === 'account' ? { c: 'account', account: v } : { c: 'set', [k]: v })),
      send: x => { feed.stick = true; return command(id, { c: 'send', ...x }); }, stop: () => attempt(command(id, { c: 'interrupt' })),
    });
  }
  const drawAsks = () => { const have = new Map([...asks.children].map(c => [c.dataset.id, c])); asks.replaceChildren(...[...m.asks.values()].map(e => { let c = have.get(e.id); if (!c) { c = askCard(m, e); c.dataset.id = e.id; } return c; })); };
  const refresh = () => {
    const t = m.meta; if (!t) return;
    title.textContent = t.title || 'New thread'; document.title = `${t.state === 'waiting' ? '(!) ' : ''}${t.title || 'loom'}`;
    where.textContent = [tilde(t.project || t.cwd), t.worktree ? 'own copy' : '', t.copyOf ? 'a copy' : '', t.elsewhere ? (t.ended ? 'ended' : 'in a terminal') : ''].filter(Boolean).join(' · ');
    if (foot instanceof Composer) foot.draw(); else terminalFoot(foot, t, id.slice(2));
    const lead = t.parent && nameOf(t.parent); up.hidden = !lead; up.textContent = lead ? `‹ ${lead}` : '';
    feed.drawLive(); agents.draw();
  };
  const off = m.subscribe((w, e) => { if (w === 'reset' || (w === 'event' && (e.k === 'ask' || e.k === 'asked'))) drawAsks(); });
  title.ondblclick = () => !id.startsWith('w:') && threadMenu(title, m.meta);
  const source = m.meta?.copyOf && store.live.some(s => s.session === m.meta.copyOf) ? h('button.quietly', { type: 'button', onclick: () => open('w:' + m.meta.copyOf) }, 'Go to the live one') : null;
  const up = h('button.up', { type: 'button', title: 'Back to the lead (Esc)', hidden: true, onclick: () => open(m.meta.parent) });
  main.append(h('header.bar', null, up, h('div.names', null, title, where), source, tabs), feed.el, asks, foot.el || foot);
  const cut = h('div.split.across', { 'data-split': 'agents', role: 'separator', 'aria-label': 'Resize sub agents' });
  dock.append(agents.el, cut, changes.el);
  drawAsks(); refresh(); foot.focus?.();
  view = { refresh, up: () => !up.hidden && (up.click(), true), composer: foot instanceof Composer ? foot : null, close() { off(); feed.close(); agents.close(); changes.close(); } };
}

// Under a session that runs in a terminal: follow it, move it here, or copy it.
function terminalFoot(foot, t, session) {
  const working = t.busy || t.tasks?.length, lead = t.parent && nameOf(t.parent), key = [t.ended, working, t.moving, lead].join();
  if (foot.dataset.key === key) return; foot.dataset.key = key;
  const act = (label, about, run, main) => h(main ? 'button.go' : 'button.quietly', { type: 'button', title: about, onclick: e => { const b = e.currentTarget; b.disabled = true; attempt(Promise.resolve(run()).finally(() => { b.disabled = false; })); } }, label);
  const now = () => api('move', { session }).then(arrive);
  const copy = act('Make a copy', 'Starts a second conversation from here. The terminal keeps the original.', () => api('threads', { resume: session, cwd: t.cwd, title: t.title, account: t.account }).then(x => { store.threads.set(x.id, x); open(x.id); }));
  if (t.ended) return foot.replaceChildren(h('p', null, 'This session has ended.'), act('Continue it here', 'Goes on with the same conversation', now, true));
  // Moving an agent would end it while its lead waits for the report.
  if (lead) return foot.replaceChildren(h('p', null, 'Live view of an agent. It answers to its lead, so write to the lead instead.'), copy, act('Back to the lead', 'Esc', async () => open(t.parent), true));
  if (t.moving) return foot.replaceChildren(h('p', null, 'Moves here as soon as it finishes what it is doing.'), act('Move now', 'Cuts off the step it is on', now), act('Cancel', 'Leave it in the terminal', () => api('move', { session, cancel: true })));
  foot.replaceChildren(h('p', null, 'Live from the terminal. To write to it from here, move it.'), copy,
    ...(working ? [act('Move now', 'Cuts off the step it is on, and any sub agents inside it', now), act('Move when it\u2019s done', 'Waits for it to finish, then ends it in the terminal and goes on here', () => api('move', { session, wait: true }), true)]
      : [act('Move to loom', 'Ends it in the terminal and goes on here with the same conversation', now, true)]));
}
function arrive(t) {
  store.threads.set(t.id, t);
  // Commands it was waiting for ended with the terminal, and only a message wakes it up to start them again.
  localStorage['draft:' + t.id] = JSON.stringify({ text: 'You were just moved from the terminal to loom. Same conversation, but background commands and waits you had running stopped with the terminal. Check what is still running and start the waits you need again.', images: [] });
  open(t.id);
}

// ---- new thread ----
function fresh() {
  store.view = 'thread'; document.body.classList.add('nodock'); document.title = 'loom';
  const s = { ...store.defaults, ...JSON.parse(localStorage.last || '{}') };
  if (!store.accounts.some(a => a.id === s.account)) s.account = store.defaults.account;
  const dirs = [...new Set([...store.threads.values()].sort((a, b) => b.updated - a.updated).map(t => t.project))];
  s.cwd ||= dirs[0] || store.home;
  const folder = h('input', { value: tilde(s.cwd), 'aria-label': 'Folder', spellcheck: false, list: 'folders', oninput: async () => { const l = await api('folders?q=' + encodeURIComponent(folder.value)).catch(() => []); dl.replaceChildren(...l.map(d => h('option', { value: tilde(d) }))); } });
  const dl = h('datalist', { id: 'folders' }), own = h('input', { type: 'checkbox' });
  const cwd = () => folder.value.trim().replace(/^~(?=\/|$)/, store.home) || store.home;
  const c = new Composer({
    key: 'new', cwd, get: () => s, set: (k, v) => { s[k] = v; c.draw(); },
    send: async x => {
      const t = await api('threads', { ...x, cwd: cwd(), account: s.account, model: s.model, effort: s.effort, mode: s.mode, worktree: own.checked });
      localStorage.last = JSON.stringify({ cwd: cwd(), account: s.account, model: s.model, effort: s.effort, mode: s.mode });
      store.threads.set(t.id, t); setTimeout(() => open(t.id));
    },
  });
  const recent = h('div.recent');
  main.append(h('div.start', null, h('div.where', null, h('label', null, 'Work in ', folder, dl), h('label.check', { title: 'Makes a git worktree on its own branch, so this thread cannot disturb your files' }, own, 'in its own copy')), c.el,
    dirs.length > 1 ? h('div.dirs', null, dirs.slice(0, 6).map(d => h('button.quietly', { type: 'button', onclick: () => { folder.value = tilde(d); c.focus(); } }, base(tilde(d))))) : null, recent));
  c.focus();
  view = { composer: c, refresh: () => c.draw(), close() {} };
  api('recent').then(l => {
    if (!l.length) return;
    recent.append(h('h2', null, 'Pick up where you left off'), ...l.slice(0, 40).map(r => h('button', { type: 'button', title: r.prompt, onclick: () => attempt(api('threads', { resume: r.session, cwd: r.cwd, title: r.title, account: s.account }).then(t => { store.threads.set(t.id, t); open(t.id); })) }, h('span', null, r.title), h('small', null, `${base(tilde(r.cwd))} · ${ago(r.at)}`))));
  }).catch(() => {});
}

// ---- everything menu ----
async function everything() {
  const list = await api('themes').catch(() => []);
  menu(null, [
    { label: 'New thread', about: 'Ctrl+N', run: () => open(null) }, { label: 'Wall', about: 'Ctrl+E', run: () => show('wall') }, { label: 'Add an account', about: 'Sign in to another Claude account', run: addAccount },
    ...[...store.threads.values()].filter(t => !t.archived).sort((a, b) => b.updated - a.updated).map(t => ({ label: t.title || 'New thread', about: base(tilde(t.project)), run: () => open(t.id) })),
    ...store.live.map(s => ({ label: s.title, about: 'in a terminal', run: () => open('w:' + s.session) })),
    ...list.map(t => ({ label: `Theme: ${t.name}`, about: t.about, on: false, run: () => { toast(`Switching the desktop to ${t.name}`); attempt(api('theme', { id: t.id })); } })),
  ], { search: 'Go to a thread, or change the theme', wide: true });
}

// ---- window ----
addEventListener('keydown', e => {
  const k = e.key.toLowerCase();
  if (e.ctrlKey && !e.altKey && !e.shiftKey) {
    if (k === 'k') everything(); else if (k === 'n') open(null); else if (k === 'e') store.view === 'wall' ? open(store.open) : show('wall'); else return;
    return e.preventDefault();
  }
  if (e.altKey && !e.ctrlKey) {
    if (k === 'arrowleft') { e.preventDefault(); return back(); }
    const v = { 1: 'thread', 2: 'agents', 3: 'changes' }[k];
    if (v && store.open) { e.preventDefault(); if (store.view !== v) show(v); return; }
    if (k === 'arrowdown' || k === 'arrowup') {
      e.preventDefault(); const b = [...rail.querySelectorAll('.item')], i = b.findIndex(x => x.classList.contains('on')); b[(i + (k === 'arrowdown' ? 1 : -1) + b.length) % b.length]?.click(); return;
    }
  }
  if (!e.ctrlKey && !e.altKey && !e.metaKey && e.key.length === 1 && view?.composer && !/^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(document.activeElement?.tagName) && !$('.menu')) view.composer.focus();
});
addEventListener('keydown', e => { if (e.key === 'Escape' && !e.defaultPrevented && !$('.menu') && !$('dialog[open]') && store.view !== 'wall' && view?.up?.()) e.preventDefault(); });
addEventListener('mouseup', e => { if (e.button === 3) { e.preventDefault(); back(); } });
let drags = 0;
const drop = $('#drop'), images = e => [...(e.dataTransfer?.types || [])].includes('Files');
addEventListener('dragenter', e => { if (images(e)) { drags++; drop.hidden = !view?.composer; } });
addEventListener('dragleave', e => { if (images(e) && --drags <= 0) { drags = 0; drop.hidden = true; } });
addEventListener('dragover', e => images(e) && e.preventDefault());
addEventListener('drop', e => { if (!images(e)) return; e.preventDefault(); drags = 0; drop.hidden = true; view?.composer?.attach(e.dataTransfer.files); });

const sizes = JSON.parse(localStorage.sizes || '{}');
const applySizes = () => { for (const [k, v] of Object.entries(sizes)) document.documentElement.style.setProperty(`--${k}-size`, v); };
applySizes();
addEventListener('pointerdown', e => {
  const s = e.target.closest?.('.split'); if (!s) return;
  e.preventDefault(); const kind = s.dataset.split; document.body.classList.add('resizing');
  const move = ev => {
    if (kind === 'rail') sizes.rail = `${Math.max(170, Math.min(420, ev.clientX))}px`;
    else if (kind === 'dock') sizes.dock = `${Math.max(300, Math.min(innerWidth * .7, innerWidth - ev.clientX))}px`;
    else { const r = dock.getBoundingClientRect(); sizes.agents = `${Math.max(12, Math.min(88, (ev.clientY - r.top) / r.height * 100))}%`; }
    applySizes();
  };
  const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); document.body.classList.remove('resizing'); localStorage.sizes = JSON.stringify(sizes); };
  addEventListener('pointermove', move); addEventListener('pointerup', up);
});

let railTimer;
const railSoon = () => { railTimer ||= setTimeout(() => { railTimer = 0; drawRail(); }, 60); };
on('threads', ([t]) => { if (t && t.id === store.open) localStorage['seen:' + t.id] = Date.now(); railSoon(); if (store.view !== 'wall' && store.open) view?.refresh?.(); });
on('usage', () => { railSoon(); view?.composer?.draw(); });
on('moved', o => { if (o.error) return toast(o.error, true); if (store.open === 'w:' + o.session) arrive(o.meta); else { const was = store.open, v = store.view; arrive(o.meta); if (v === 'wall') show('wall'); else open(was); toast(`${o.meta.title} moved to loom`); } });
on('reset', () => { if (store.view === 'wall') show('wall'); else open(store.open); });
setInterval(drawRail, 60000);

await start();
const wanted = localStorage.open;
open(store.threads.has(wanted) && !store.threads.get(wanted).archived ? wanted : null);
