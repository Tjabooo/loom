// Asks Claude Code itself how much of each account's limits is used. Costs no tokens.
import { spawn } from 'node:child_process';
import os from 'node:os';
import { claudeEnv, lineReader } from './config.mjs';

export function readUsage(cfg, account) {
  return new Promise(res => {
    const p = spawn(cfg.claude, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--setting-sources', ''],
      { cwd: os.tmpdir(), env: claudeEnv(account), stdio: ['pipe', 'pipe', 'ignore'] });
    const end = v => { clearTimeout(t); res(v); p.kill(); };
    const t = setTimeout(() => end(null), 20000);
    p.on('error', () => end(null)); p.on('exit', () => end(null)); p.stdin.on('error', () => {});
    p.stdout.on('data', lineReader(l => {
      let m; try { m = JSON.parse(l); } catch { return; }
      if (m.response?.request_id !== 'usage') return;
      const r = m.response.response || {}, x = r.rate_limits;
      const win = w => (w && w.utilization != null ? { used: w.utilization, resets: Date.parse(w.resets_at) || null } : null);
      end({ plan: r.subscription_type || null, five: win(x?.five_hour), week: win(x?.seven_day), at: Date.now() });
    }));
    for (const [request_id, request] of [['init', { subtype: 'initialize' }], ['usage', { subtype: 'get_usage', skip_behaviors: true }]])
      p.stdin.write(JSON.stringify({ type: 'control_request', request_id, request }) + '\n');
  });
}
