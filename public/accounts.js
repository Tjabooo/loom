// "Add an account": loom prepares a new account, you sign in to it in the browser, and it is there.
import { h, api, attempt, toast } from './util.js';
import { on } from './store.js';

let open = null; // { el, id, draw }
export async function addAccount() {
  if (open) return;
  const body = h('div', { style: 'display:contents' });
  const el = h('dialog.signin', { 'aria-label': 'Add an account', onclose: () => { if (me.id && !me.done) api('signin', { cancel: me.id }).catch(() => {}); if (open === me) open = null; el.remove(); } }, h('h2', null, 'Add an account'), body);
  const me = open = { el, id: null, done: false };
  const button = (label, run, main) => h(main ? 'button.go' : 'button', { type: 'button', onclick: run }, label);
  const close = () => button('Cancel', () => el.close());
  me.fail = error => { me.id = null; me.done = false; body.replaceChildren(h('p.bad', { role: 'alert' }, error), h('div.btns', null, button('Try again', begin, true), close())); };
  me.finishing = () => { me.done = true; body.replaceChildren(h('p', { role: 'status' }, `Signed in. Setting up ${me.id}…`)); };
  async function begin() {
    body.replaceChildren(h('p', { role: 'status' }, 'Getting a sign-in link…'), h('div.btns', null, close()));
    let s; try { s = await api('signin', {}); } catch (e) { return me.fail(e.message); }
    if (!el.isConnected) return void api('signin', { cancel: s.id }).catch(() => {});
    me.id = s.id;
    const note = h('p', { role: 'status' }, 'Is your browser signed in to another Claude account? Then use a private window.');
    const go = secret => attempt(api('signin', { open: s.id, private: secret }).then(() => { note.textContent = 'Approve it in the browser. This closes by itself when you’re done.'; }));
    const first = button('Open browser', () => go(false), true);
    body.replaceChildren(h('p', null, `Sign in to the account that should become ${s.id}.`), note,
      h('div.btns', null, first, button('Private window', () => go(true)), button('Copy link', () => attempt(navigator.clipboard.writeText(s.link).then(() => toast('Copied. Open it in any browser on this computer.')))), close()));
    first.focus();
  }
  document.body.append(el); el.showModal(); begin();
}
on('signin', o => {
  const mine = open?.id === o.id ? open : null;
  if (o.state === 'failed') return mine?.fail(o.error);
  if (o.state === 'finishing') return mine?.finishing();
  if (mine) { mine.done = true; mine.el.close(); }
  toast(`${o.id} is ready${o.email ? `: ${o.email}` : ''}${o.plan ? ` (${o.plan})` : ''}`);
  if (o.warning) toast(o.warning, true);
});
