// Adds a Claude account: runs `claude auth login` in a config dir of its own and keeps the dir once the sign-in worked.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { claudeEnv, dirs, loadConfig, readJson, writeJson } from './config.mjs';

const home = os.homedir(), helper = path.join(path.dirname(new URL(import.meta.url).pathname), '../bin/login-link');
const LIMIT = 15 * 60000;
let current = null; // { id, link, child, staging }

/** Every account name in use here: the listed ones, and folders that are not listed (any more). */
export function takenNames(accounts) {
  const folders = fs.readdirSync(home).map(n => n.match(/^\.claude-(\d+)$/)).filter(Boolean).map(m => `claude${m[1]}`);
  return [...new Set([...accounts.map(a => a.id), ...folders])];
}
/** The next free name in the row ~/.claude, ~/.claude-2, ~/.claude-3... `elsewhere` are the names your other machines use. */
export function nextAccount(accounts, elsewhere = []) {
  const taken = new Set([...takenNames(accounts), ...elsewhere]);
  for (let n = 2; ; n++) {
    const id = `claude${n}`, dir = path.join(home, `.claude-${n}`);
    if (!taken.has(id) && !accounts.some(a => a.dir === dir)) return { id, label: id, dir };
  }
}
const status = (cfg, account) => new Promise(res => execFile(cfg.claude, ['auth', 'status'], { env: claudeEnv(account), timeout: 20000 }, (e, out) => {
  try { res(JSON.parse(out)); } catch { res(null); }
}));
const identity = dir => {
  const a = readJson(dir === path.join(home, '.claude') ? path.join(home, '.claude.json') : path.join(dir, '.claude.json'))?.oauthAccount;
  return a?.accountUuid ? `${a.accountUuid}/${a.organizationUuid}` : null;
};
/** The account that is already signed in as the same person and organisation, if any. */
async function twin(cfg, staging) {
  const me = identity(staging);
  if (me) for (const a of cfg.accounts) if (identity(a.dir) === me && (await status(cfg, a))?.loggedIn) return a;
  return null;
}
// Accounts listed in config.json need the new one there too; otherwise it is found by its folder.
function remember({ id, dir }) {
  let file = path.join(dirs.config, 'config.json');
  const user = readJson(file);
  if (!user?.accounts) return;
  try { file = fs.realpathSync(file); } catch {}
  user.accounts.push({ id, dir: dir.replace(home, '~') });
  writeJson(file, user);
}
function discard(s) {
  clearTimeout(s.timer); s.child.kill();
  fs.rmSync(s.staging, { recursive: true, force: true }); fs.rmSync(s.file, { force: true });
}
export function cancelSignin(id) {
  if (!current || (id && current.id !== id) || current.finishing) return;
  const s = current; current = null; discard(s);
}

/** Resolves with the name and the link; tell() gets { state: 'finishing' | 'done' | 'failed' } later. */
export async function startSignin(cfg, tell, elsewhere) {
  if (current?.finishing) throw new Error('an account is just being added; wait a moment');
  cancelSignin();
  const account = nextAccount(cfg.accounts, elsewhere), staging = `${account.dir}.signing-in`, file = path.join(dirs.run, 'login-link');
  fs.rmSync(staging, { recursive: true, force: true }); fs.rmSync(file, { force: true });
  fs.mkdirSync(staging, { mode: 0o700 });
  // stdin stays open: at its end Claude Code would stop waiting for the browser.
  const child = spawn(cfg.claude, ['auth', 'login', '--claudeai'], { cwd: os.tmpdir(), env: { ...claudeEnv({ dir: staging }), BROWSER: helper, LOOM_LINK: file }, stdio: ['pipe', 'ignore', 'ignore'] });
  const s = current = { id: account.id, link: '', child, staging, file };
  const failed = error => { if (current !== s) return; current = null; discard(s); tell({ state: 'failed', id: s.id, error }); };
  s.timer = setTimeout(() => failed('Nobody signed in for 15 minutes, so it was called off.'), LIMIT);
  child.stdin.on('error', () => {});
  child.on('error', e => failed(`Claude Code did not start: ${e.message}`));
  child.on('exit', async () => {
    if (current !== s) return;
    s.finishing = true; clearTimeout(s.timer);
    try {
      const who = await status(cfg, { dir: staging });
      if (!who?.loggedIn) return failed('The sign-in did not go through. Try again.');
      const same = await twin(cfg, staging);
      if (same) return failed(`That is ${same.label} again (${who.email}). Use a private window to sign in to the new account.`);
      tell({ state: 'finishing', id: s.id });
      fs.renameSync(staging, account.dir); fs.rmSync(file, { force: true });
      remember(account);
      const fresh = loadConfig();
      cfg.accounts = fresh.accounts;
      const warning = await hook(fresh.onAccountAdded, account);
      current = null;
      tell({ state: 'done', id: s.id, email: who.email || '', plan: who.subscriptionType || '', warning });
    } catch (e) { failed(e.message); }
  });
  for (let i = 0; i < 400 && current === s; i++) {
    try { s.link = fs.readFileSync(file, 'utf8'); break; } catch {}
    await new Promise(r => setTimeout(r, 50));
  }
  if (!/^https:\/\/(claude\.ai|claude\.com|[\w-]+\.claude\.com)\//.test(s.link)) { cancelSignin(s.id); throw new Error('Claude Code gave no sign-in link; try `claude auth login` in a terminal to see why'); }
  return { id: s.id, link: s.link };
}
// Your own command after an account was added, for example to share settings between accounts.
const hook = (cmd, a) => !cmd?.length ? null : new Promise(res => execFile(cmd[0], cmd.slice(1), { timeout: 90000, env: { ...process.env, ACCOUNT_ID: a.id, ACCOUNT_DIR: a.dir } },
  e => res(e ? `onAccountAdded failed: ${e.message.split('\n')[0]}` : null)));

// ---- opening the link ----
const run = (cmd, args) => new Promise(res => execFile(cmd, args, { timeout: 5000 }, (e, out) => res(e ? '' : out.trim())));
async function defaultBrowser() {
  const id = await run('xdg-settings', ['get', 'default-web-browser']);
  if (!/^[\w.-]+\.desktop$/.test(id)) return null;
  const roots = [process.env.XDG_DATA_HOME || path.join(home, '.local/share'), ...(process.env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':')];
  for (const r of roots) try {
    const exec = fs.readFileSync(path.join(r, 'applications', id), 'utf8').match(/^Exec=(?:"([^"]+)"|(\S+))/m);
    if (exec) return exec[1] || exec[2];
  } catch {}
  return null;
}
export async function openLink(id, secret) {
  if (!current || current.id !== id) throw new Error('that sign-in is over; start again');
  let bin = 'xdg-open', args = [current.link];
  if (secret) {
    bin = await defaultBrowser();
    const flag = /firefox|librewolf|zen|waterfox/i.test(bin) ? '--private-window' : /edge/i.test(bin) ? '--inprivate' : /chrom|brave|vivaldi|opera/i.test(bin) ? '--incognito' : null;
    if (!bin || !flag) throw new Error('loom does not know how to open a private window in your browser. Copy the link into one instead.');
    args = [flag, ...args];
  }
  await new Promise((res, rej) => { const p = spawn(bin, args, { detached: true, stdio: 'ignore' }); p.on('error', e => rej(new Error(`the browser did not start: ${e.message}`))); p.on('spawn', res); p.unref(); });
}
