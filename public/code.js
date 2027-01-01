// Syntax colours, diffs and markdown. Small on purpose: enough for reading, not an editor.
import { esc, h, picture } from './util.js';

const WORDS = 'abstract and as async await break case catch class const continue crate debugger def default defer del delete do elif else enum except export extends extern false False final finally fn for from func function global go if impl implements import in instanceof interface is lambda let local loop match mod module move mut namespace new nil None not null of or package pass private protected pub public raise readonly ref return self Self static struct super switch then this throw trait true True try type typeof union unsafe until use using var void where while with yield end elseif repeat fi done esac echo set';
const KEY = new Set(WORDS.split(' '));
const HASH = /^(py|sh|bash|zsh|fish|rb|toml|ya?ml|conf|ini|cfg|make|dockerfile|pl|r|nix|env|gitignore)$/i, DASH = /^(lua|luau|sql|hs|elm)$/i, MARK = /^(html?|xml|svg|vue|svelte)$/i, PLAIN = /^(md|markdown|txt|text|log|csv|)$/i;
const cache = new Map();
function rule(lang) {
  const kind = PLAIN.test(lang) ? 'plain' : MARK.test(lang) ? 'mark' : HASH.test(lang) ? 'hash' : DASH.test(lang) ? 'dash' : 'c';
  if (!cache.has(kind)) {
    const comment = { hash: '(?:^|(?<=\\s))#.*', dash: '--.*', mark: '<!--.*?(?:-->|$)', c: '\\/\\/.*|\\/\\*.*?(?:\\*\\/|$)|^\\s*\\*(?:\\s.*|\\/|$)' }[kind];
    cache.set(kind, kind === 'plain' ? null : new RegExp(`(${comment})|("(?:[^"\\\\]|\\\\.)*"?|'(?:[^'\\\\]|\\\\.)*'?|\`(?:[^\`\\\\]|\\\\.)*\`?)|(\\b\\d[\\w.]*\\b|#[0-9a-fA-F]{3,8}\\b)|([A-Za-z_$][\\w$]*)(\\s*\\()?`, 'g'));
  }
  return cache.get(kind);
}
export function colour(line, lang = '') {
  const re = rule(lang);
  if (!re || line.length > 1200) return esc(line);
  let out = '', at = 0;
  for (const m of line.matchAll(re)) {
    out += esc(line.slice(at, m.index)); at = m.index + m[0].length;
    const [all, com, str, num, word, call] = m;
    if (com) out += `<i class="c">${esc(com)}</i>`;
    else if (str) out += `<i class="s">${esc(str)}</i>`;
    else if (num) out += `<i class="n">${esc(num)}</i>`;
    else if (KEY.has(word)) out += `<i class="k">${word}</i>${esc(call || '')}`;
    else if (call) out += `<i class="f">${esc(word)}</i>${esc(call)}`;
    else if (/^[A-Z]\w*[a-z]/.test(word)) out += `<i class="t">${esc(word)}</i>`;
    else out += esc(all);
  }
  return out + esc(line.slice(at));
}
export const langOf = path => (path || '').split('/').pop().split('.').pop().toLowerCase();

const line = (cls, no, sign, html) => `<div class="ln ${cls}"><b>${no}</b><u>${sign}</u><code>${html || ' '}</code></div>`;
// Marks what differs inside a changed line, when most of the line stayed the same.
function inner(a, b, lang) {
  let s = 0, e = 0;
  const max = Math.min(a.length, b.length);
  while (s < max && a[s] === b[s]) s++;
  while (e < max - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  if (s + e < max * .4) return [colour(a, lang), colour(b, lang)];
  const wrap = t => { const mid = t.slice(s, t.length - e); return esc(t.slice(0, s)) + (mid ? `<mark>${esc(mid)}</mark>` : '') + esc(t.slice(t.length - e)); };
  return [wrap(a), wrap(b)];
}
/** hunks: [{ o, n, lines:['+x','-y',' z'] }] → html. `fresh` is a set of added lines to flash. */
export function diffHtml(hunks, lang, { limit = Infinity, fresh } = {}) {
  let out = '', shown = 0, total = 0;
  hunks.forEach((hk, hi) => {
    let o = hk.o, n = hk.n;
    if (hi && shown < limit) out += '<div class="gap"></div>';
    for (let i = 0; i < hk.lines.length;) {
      const c = hk.lines[i][0];
      if (c !== '-' && c !== '+') { if (shown++ < limit) out += line('', n, ' ', colour(hk.lines[i].slice(1), lang)); o++; n++; i++; total++; continue; }
      const del = [], add = [];
      while (hk.lines[i]?.[0] === '-') del.push(hk.lines[i++].slice(1));
      while (hk.lines[i]?.[0] === '+') add.push(hk.lines[i++].slice(1));
      if (!del.length && !add.length) { i++; continue; }
      const pairs = del.length === add.length ? del.map((d, j) => inner(d, add[j], lang)) : null;
      del.forEach((d, j) => { if (shown++ < limit) out += line('del', o, '−', pairs ? pairs[j][0] : colour(d, lang)); o++; });
      add.forEach((a, j) => { if (shown++ < limit) out += line(fresh?.has(a) ? 'add fresh' : 'add', n, '+', pairs ? pairs[j][1] : colour(a, lang)); n++; });
      total += del.length + add.length;
    }
  });
  return { html: out, total, hidden: Math.max(0, total - limit) };
}
// Longest common subsequence, so an edit in the middle shows as that edit. Too big: plain before and after.
function between(a, b) {
  if (!a.length || !b.length || a.length * b.length > 250000) return [...a.map(l => '-' + l), ...b.map(l => '+' + l)];
  const w = b.length + 1, len = new Uint16Array((a.length + 1) * w), out = [];
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) len[i * w + j] = a[i] === b[j] ? len[(i + 1) * w + j + 1] + 1 : Math.max(len[(i + 1) * w + j], len[i * w + j + 1]);
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { out.push(' ' + a[i++]); j++; }
    else if (i < a.length && (j >= b.length || len[(i + 1) * w + j] >= len[i * w + j + 1])) out.push('-' + a[i++]);
    else out.push('+' + b[j++]);
  }
  return out;
}
/** A diff from an Edit/Write tool call, before (or without) a patch from the tool itself. */
export function hunksOf(name, input) {
  const split = s => (s ? s.replace(/\n$/, '').split('\n') : []);
  const one = (a, b) => {
    a = split(a); b = split(b);
    let s = 0, e = 0;
    while (s < Math.min(a.length, b.length) && a[s] === b[s]) s++;
    while (e < Math.min(a.length, b.length) - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
    const from = Math.max(0, s - 2);
    return { o: from + 1, n: from + 1, lines: [...a.slice(from, s).map(l => ' ' + l), ...between(a.slice(s, a.length - e), b.slice(s, b.length - e)), ...a.slice(a.length - e, a.length - e + 2).map(l => ' ' + l)] };
  };
  if (name === 'Write') return [{ o: 0, n: 1, lines: split(input.content).map(l => '+' + l) }];
  if (Array.isArray(input.edits)) return input.edits.map(x => one(x.old_string, x.new_string));
  return [one(input.old_string, input.new_string)];
}
export const tally = hunks => { let add = 0, del = 0; for (const x of hunks) for (const l of x.lines) if (l[0] === '+') add++; else if (l[0] === '-') del++; return { add, del }; };

/** Reads string fields out of JSON that is still being written. */
export function partial(s) {
  const out = {};
  let i = s.indexOf('{') + 1, key = null;
  if (!i) return out;
  while (i < s.length) {
    if (s[i] !== '"') { if (s[i] === '[' || s[i] === '{') return out; if (s[i] === ',') key = null; i++; continue; }
    let j = i + 1;
    while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1;
    let raw = s.slice(i + 1, Math.min(j, s.length));
    if (j >= s.length) raw = raw.replace(/\\(u[0-9a-fA-F]{0,3})?$/, '');
    let v = ''; try { v = JSON.parse(`"${raw}"`); } catch {}
    if (key === null) key = v; else { out[key] = v; key = null; }
    i = j + 1;
  }
  return out;
}

// ---- markdown ----
function inline(s) {
  const keep = [];
  const hold = x => `\u0000${keep.push(x) - 1}\u0000`;
  s = s.replace(/(`+)([^]*?[^`])\1(?!`)/g, (_, q, c) => hold(`<code>${esc(c.trim())}</code>`));
  s = esc(s);
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, t, u) => hold(`<a href="${u}" target="_blank" rel="noreferrer noopener">${t}</a>`));
  s = s.replace(/\bhttps?:\/\/[^\s<>")\]\u0000]+[^\s<>")\].,;:!?\u0000]/g, u => hold(`<a href="${u}" target="_blank" rel="noreferrer noopener">${u}</a>`));
  s = s.replace(/\*\*([^*]+(?:\*[^*]+)*)\*\*/g, '<strong>$1</strong>').replace(/(^|[^\w*])\*([^*\s][^*]*)\*(?![\w*])/g, '$1<em>$2</em>').replace(/~~([^~]+)~~/g, '<s>$1</s>');
  for (let n = 0; n < 3 && s.includes('\u0000'); n++) s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => keep[i]);
  return s;
}
export function codeBlock(text, lang) {
  return `<div class="block"><button type="button" class="copy">Copy</button><pre>${text.split('\n').map(l => colour(l, lang)).join('\n')}</pre></div>`;
}
export function markdown(src) {
  const lines = src.replace(/\r/g, '').split('\n');
  let out = '', para = [], i = 0;
  const flush = () => { if (para.length) out += `<p>${para.map(inline).join('<br>')}</p>`; para = []; };
  const listAt = k => lines[k]?.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
  function list(indent) {
    const ordered = /\d/.test(listAt(i)[2]);
    let s = ordered ? `<ol start="${parseInt(listAt(i)[2])}">` : '<ul>';
    while (i < lines.length) {
      const m = listAt(i);
      if (!m || m[1].length < indent) break;
      if (m[1].length > indent + 1) { s = s.replace(/<\/li>$/, '') + list(m[1].length) + '</li>'; continue; }
      if (/\d/.test(m[2]) !== ordered) break;
      let t = m[3]; i++;
      while (i < lines.length && lines[i].trim() && !listAt(i) && /^\s{2,}/.test(lines[i]) && !/^\s*```/.test(lines[i])) t += '\n' + lines[i++].trim();
      const box = t.match(/^\[([ xX])\]\s+/);
      s += box ? `<li class="task${box[1] === ' ' ? '' : ' did'}">${inline(t.slice(box[0].length))}</li>` : `<li>${inline(t)}</li>`;
      if (!lines[i]?.trim() && listAt(i + 1) && listAt(i + 1)[1].length >= indent) i++;
    }
    return s + (ordered ? '</ol>' : '</ul>');
  }
  while (i < lines.length) {
    const l = lines[i];
    const fence = l.match(/^\s*(```+|~~~+)\s*([\w+-]*)/);
    if (fence) {
      flush(); const body = []; i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++]);
      i++;
      out += fence[2] === 'diff' ? `<div class="block"><div class="diff">${body.map(x => `<div class="ln ${x[0] === '+' ? 'add' : x[0] === '-' ? 'del' : ''}"><code>${esc(x) || ' '}</code></div>`).join('')}</div></div>` : codeBlock(body.join('\n'), fence[2]);
      continue;
    }
    const head = l.match(/^(#{1,6})\s+(.*)$/);
    if (head) { flush(); const n = Math.min(head[1].length + 1, 5); out += `<h${n}>${inline(head[2])}</h${n}>`; i++; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { flush(); out += '<hr>'; i++; continue; }
    if (/^\s*>/.test(l)) { flush(); const q = []; while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, '')); out += `<blockquote>${markdown(q.join('\n'))}</blockquote>`; continue; }
    if (l.includes('|') && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1] || '') && lines[i + 1].includes('-')) {
      flush();
      const cells = x => x.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'));
      out += `<div class="table"><table><thead><tr>${cells(l).map(c => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>`; i += 2;
      while (i < lines.length && lines[i].includes('|')) out += `<tr>${cells(lines[i++]).map(c => `<td>${inline(c)}</td>`).join('')}</tr>`;
      out += '</tbody></table></div>'; continue;
    }
    if (listAt(i)) { flush(); out += list(listAt(i)[1].length); continue; }
    if (!l.trim()) flush(); else para.push(l);
    i++;
  }
  flush();
  return out;
}
/** Markdown as an element, with any local image the text points to shown below it. */
export function prose(text, machine) {
  const el = h('div.prose', { html: markdown(text) });
  const seen = new Set();
  for (const m of text.matchAll(/(?:^|[\s(`"'])((?:~|\/)[^\s`"')]+\.(?:png|jpe?g|webp|gif))\b/gi)) {
    if (seen.size >= 6 || seen.has(m[1])) continue;
    seen.add(m[1]); el.append(picture('/api/image?' + new URLSearchParams({ path: m[1], ...(machine ? { machine } : {}) })));
  }
  return el;
}
document.addEventListener('click', e => {
  const b = e.target.closest?.('.copy');
  if (b) navigator.clipboard.writeText(b.nextElementSibling.textContent).then(() => { b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy'; }, 1200); });
});
