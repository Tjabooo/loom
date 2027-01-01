// Paths and settings. Everything has a default; ~/.config/loom/config.json overrides.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const home = os.homedir();
export const expand = p => (p && p.startsWith('~') ? path.join(home, p.slice(1)) : p);

const xdg = (name, fallback) => process.env[name] || path.join(home, fallback);
export const dirs = {
  config: process.env.LOOM_CONFIG_DIR || path.join(xdg('XDG_CONFIG_HOME', '.config'), 'loom'),
  data: process.env.LOOM_DATA_DIR || path.join(xdg('XDG_DATA_HOME', '.local/share'), 'loom'),
  run: process.env.LOOM_RUN_DIR || path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), 'loom'),
};
dirs.threads = path.join(dirs.data, 'threads');
dirs.blobs = path.join(dirs.data, 'blobs');
dirs.worktrees = path.join(dirs.data, 'worktrees');

export function ensureDirs() {
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
}

// Claude Code keeps one login per config dir: ~/.claude, ~/.claude-2, ~/.claude-work...
function detectAccounts() {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(home).filter(n => /^\.claude(-[\w-]+)?$/.test(n)).sort(); } catch {}
  for (const n of names) {
    if (fs.existsSync(path.join(home, n, '.credentials.json'))) out.push({ id: n.slice(1).replace('-', ''), dir: path.join(home, n) });
  }
  return out.length ? out : [{ id: 'claude', dir: path.join(home, '.claude') }];
}

function findClaude() {
  for (const d of [path.join(home, '.local/bin'), ...(process.env.PATH || '').split(':')]) {
    const p = path.join(d, 'claude');
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  return 'claude';
}

export function loadConfig() {
  let user = {};
  const file = path.join(dirs.config, 'config.json');
  try { user = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') console.error(`loom: ${file}: ${e.message}`);
  }
  const accounts = (user.accounts || detectAccounts()).map(a => ({ id: a.id, label: a.label || a.id, dir: expand(a.dir) }));
  return {
    port: +process.env.LOOM_PORT || user.port || 4747,
    claude: process.env.LOOM_CLAUDE || expand(user.claude) || findClaude(),
    palette: expand(user.palette) || path.join(xdg('XDG_CONFIG_HOME', '.config'), 'pattern/current/palette.json'),
    font: user.font || '',
    accounts,
    defaults: { account: accounts[0].id, model: 'opus', effort: 'high', mode: 'auto', ...user.defaults },
    idleMinutes: user.idleMinutes ?? 45,
    notify: user.notify ?? true,
    browser: user.browser || '',
    name: String(user.name || os.hostname()),
    // Other machines that run loom: { id, ssh }, where ssh is a host you can reach with a key.
    machines: (Array.isArray(user.machines) ? user.machines : []).filter(m => /^[\w-]+$/.test(m?.id || '') && m.ssh)
      .map(m => ({ id: m.id, label: m.label || m.id, ssh: String(m.ssh), loom: m.loom || '~/.local/bin/loom' })),
    onAccountAdded: Array.isArray(user.onAccountAdded) ? user.onAccountAdded.map(x => expand(String(x))) : null,
  };
}

export function token() {
  const file = path.join(dirs.data, 'token');
  try { return fs.readFileSync(file, 'utf8').trim(); } catch {}
  const t = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(file, t, { mode: 0o600 });
  return t;
}

// A clean environment for a claude child: none of the parent session's own variables.
export function claudeEnv(account) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CLAUDECODE|CLAUDE_CODE_|LOOM_)/.test(k)) delete env[k];
  env.CLAUDE_CONFIG_DIR = account.dir;
  // The default dir must stay unset, or claude looks for ~/.claude/.claude.json.
  if (account.dir === path.join(home, '.claude')) delete env.CLAUDE_CONFIG_DIR;
  return env;
}

export function writeJson(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

// Splits a byte stream into lines without breaking multi-byte characters.
export function lineReader(onLine) {
  let parts = [];
  return chunk => {
    let from = 0, i;
    while ((i = chunk.indexOf(10, from)) >= 0) {
      parts.push(chunk.subarray(from, i));
      const line = parts.length === 1 ? parts[0] : Buffer.concat(parts);
      parts = []; from = i + 1;
      if (line.length) onLine(line.toString('utf8'));
    }
    if (from < chunk.length) parts.push(chunk.subarray(from));
  };
}
