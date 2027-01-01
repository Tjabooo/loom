export function h(tag, props, ...kids) {
  const [name, ...cls] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (cls.length) el.className = cls.join(' ');
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null) continue;
    if (v === false) { if (k in el) el[k] = false; continue; }
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat().filter(x => x != null && x !== false));
  return el;
}
export const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
export const $ = (s, r = document) => r.querySelector(s);

export const windowId = crypto.randomUUID();
export async function api(path, body) {
  const r = await fetch('/api/' + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `Error ${r.status}`);
  return d;
}

export const duration = ms => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(s / 3600)}h ${String(Math.floor(s % 3600 / 60)).padStart(2, '0')}m`;
};
export const count = n => n == null ? '' : n < 1000 ? String(n) : n < 1e6 ? `${(n / 1000).toFixed(n < 1e4 ? 1 : 0)}k` : `${(n / 1e6).toFixed(1)}M`;
export const ago = t => {
  const m = (Date.now() - t) / 60000;
  return m < 1 ? 'now' : m < 60 ? `${Math.floor(m)}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
};
export const clock = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
// How long until a moment: 2h 05m, or 6d 15h when it is days away.
export const left = t => {
  const m = Math.max(1, Math.ceil((t - Date.now()) / 60000)), h = Math.floor(m / 60);
  return h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : h ? `${h}h ${String(m % 60).padStart(2, '0')}m` : `${m}m`;
};
export const percent = n => `${+n.toFixed(1)}%`;
/** A usage window as it is right now: once its reset has passed it is empty until the next reading. */
export const windowNow = w => (w?.resets && w.resets <= Date.now() ? { used: 0, resets: null } : w);
let homes = [];
export const setHome = (...list) => { homes = [...new Set(list.filter(Boolean))]; };
export const tilde = p => { const d = homes.find(x => p === x || p?.startsWith(x + '/')); return d ? '~' + p.slice(d.length) : p || ''; };
export const base = p => (p || '').replace(/\/$/, '').split('/').pop() || p;
export const relative = (p, cwd) => (cwd && p?.startsWith(cwd + '/') ? p.slice(cwd.length + 1) : tilde(p));

export function toast(text, bad) {
  const t = h('div.toast' + (bad ? '.bad' : ''), { role: 'status' }, text);
  let box = $('#toasts'); if (!box) document.body.append(box = h('div', { id: 'toasts' }));
  box.append(t); setTimeout(() => t.remove(), bad ? 7000 : 3500);
}
export const attempt = p => Promise.resolve(p).catch(e => toast(e.message, true));

/** A small keyboard-friendly menu. items: { label, about, on, run } or '-'. */
export function menu(anchor, items, { search, wide } = {}) {
  $('.menu')?.closer?.();
  const box = h('div.menu' + (wide ? '.wide' : ''), { role: 'menu' });
  const listEl = h('div.items');
  let shown = [], at = 0;
  const close = () => { box.remove(); removeEventListener('pointerdown', outside, true); removeEventListener('keydown', keys, true); };
  box.closer = close;
  const outside = e => { if (!box.contains(e.target)) close(); };
  const mark = n => { at = (n + shown.length) % (shown.length || 1); [...listEl.querySelectorAll('button')].forEach((b, i) => { b.classList.toggle('at', i === at); if (i === at) b.scrollIntoView({ block: 'nearest' }); }); };
  const choose = it => { close(); it.run(); };
  const draw = (q = '') => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const hit = items.filter(i => i === '-' ? !words.length : words.every(w => `${i.label} ${i.about || ''} ${i.group || ''}`.toLowerCase().includes(w)));
    shown = hit.filter(i => i !== '-').slice(0, 60);
    listEl.replaceChildren(...hit.slice(0, 70).map(i => i === '-' ? h('hr') : h('button' + (i.on ? '.on' : ''), { type: 'button', role: 'menuitem', onclick: () => choose(i) },
      i.swatch ? h('i.swatch', { style: `background:${i.swatch}` }) : null, h('span', null, i.label), i.about ? h('small', null, i.about) : null)));
    if (!shown.length) listEl.append(h('p.none', null, 'Nothing matches'));
    mark(words.length ? 0 : Math.max(0, shown.findIndex(i => i.on)));
  };
  const keys = e => {
    if (e.key === 'Escape') close(); else if (e.key === 'ArrowDown') mark(at + 1); else if (e.key === 'ArrowUp') mark(at - 1);
    else if (e.key === 'Enter' && shown[at]) choose(shown[at]); else return;
    e.preventDefault(); e.stopPropagation();
  };
  const input = search && h('input', { placeholder: search, 'aria-label': search, oninput: () => draw(input.value) });
  box.append(...(input ? [input] : []), listEl);
  document.body.append(box); draw();
  if (anchor) {
    const r = anchor.getBoundingClientRect(), b = box.getBoundingClientRect();
    box.style.left = `${Math.max(8, Math.min(r.left, innerWidth - b.width - 8))}px`;
    box.style.top = `${r.top > innerHeight / 2 ? Math.max(8, r.top - b.height - 6) : r.bottom + 6}px`;
  } else box.classList.add('centre');
  input?.focus();
  setTimeout(() => addEventListener('pointerdown', outside, true)); addEventListener('keydown', keys, true);
}

export function lightbox(src) {
  const d = h('dialog.lightbox', { onclick: () => d.close(), onclose: () => d.remove() }, h('img', { src, alt: 'Image at full size' }));
  document.body.append(d); d.showModal();
}
export function askText(label, value, done) {
  const input = h('input', { value, 'aria-label': label });
  const d = h('dialog.asktext', { onclose: () => d.remove() }, h('form', { method: 'dialog', onsubmit: () => { const v = input.value.trim(); if (v) done(v); } }, h('label', null, label, input), h('div.btns', null, h('button.go', { type: 'submit' }, 'Save'), h('button', { type: 'button', onclick: () => d.close() }, 'Cancel'))));
  document.body.append(d); d.showModal(); input.select();
}
export const picture = src => h('button.pic', { type: 'button', title: 'Show larger', onclick: e => { e.stopPropagation(); lightbox(src); } },
  h('img', { src, alt: 'Attached image', loading: 'lazy', onerror: e => e.target.closest('.pic').remove() }));
