#!/usr/bin/env node
// Speaks enough of Claude Code's stream protocol to test loom without an account.
import fs from 'node:fs'; import path from 'node:path'; import readline from 'node:readline';
const arg = n => { const i = process.argv.indexOf(n); return i < 0 ? null : process.argv[i + 1]; };
if (process.argv[2] === 'auth') {
  const home = process.env.CLAUDE_CONFIG_DIR, file = path.join(home, '.claude.json'), who = () => { try { return JSON.parse(fs.readFileSync(file)).oauthAccount.accountUuid; } catch { return null; } };
  if (process.argv[3] === 'status') { console.log(JSON.stringify({ loggedIn: !!who(), email: who() && who() + '@example.com', subscriptionType: 'pro' })); process.exit(who() ? 0 : 1); }
  // Like the real one: the browser comes back to a port of ours when somebody has signed in.
  const http = await import('node:http'), { spawn } = await import('node:child_process');
  await new Promise(done => { const s = http.createServer((q, r) => { fs.writeFileSync(file, JSON.stringify({ oauthAccount: { accountUuid: new URL(q.url, 'http://x').searchParams.get('code'), organizationUuid: 'o' } })); r.end('ok', done); }).listen(0, '127.0.0.1', () => spawn(process.env.BROWSER, [`https://claude.com/cai/oauth/authorize?redirect_uri=${encodeURIComponent(`http://127.0.0.1:${s.address().port}/callback`)}`])); });
  process.exit(0);
}
const session = arg('--resume') || arg('--session-id'), out = o => process.stdout.write(JSON.stringify({ session_id: session, ...o }) + '\n');
const dir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
const wait = ms => new Promise(r => setTimeout(r, ms)), replies = new Map(); let ask = 0, stop = false;
const say = (content, agent = null) => out({ type: 'assistant', parent_tool_use_id: agent, message: { role: 'assistant', content: [content], usage: { input_tokens: 900, output_tokens: 100 } } });
const got = (id, text, agent = null, extra = {}) => out({ type: 'user', parent_tool_use_id: agent, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] }, ...extra });
const permit = (tool_name, input) => new Promise(r => { const id = `ask${++ask}`; replies.set(id, r); out({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name, input, tool_use_id: 't' + ask } }); });
async function stream(text) { out({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } } }); for (const w of text.match(/\S+\s*/g)) { out({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: w } } }); await wait(5); } say({ type: 'text', text }); }
async function turn(m) {
  const text = m.message.content.filter(b => b.type === 'text').map(b => b.text).join(' '), images = m.message.content.filter(b => b.type === 'image').length;
  fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, `${session}.jsonl`), JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), cwd: process.cwd(), message: m.message }) + '\n');
  out({ type: 'system', subtype: 'init', model: 'fake', permissionMode: arg('--permission-mode') });
  if (text.includes('limit')) { out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1900000000, rateLimitType: 'five_hour' } }); say({ type: 'text', text: 'limit' }); return out({ type: 'result', subtype: 'success', is_error: true, result: 'limit', duration_ms: 1 }); }
  await stream(`Got ${images} images on ${path.basename(process.env.CLAUDE_CONFIG_DIR)}: ${text}`);
  if (text.includes('edit')) { const file = path.join(process.cwd(), 'a.txt'), input = { file_path: file, content: 'one\ntwo\n' }; say({ type: 'tool_use', id: 'w1', name: 'Write', input }); const r = await permit('Write', input); if (r.behavior === 'allow') fs.writeFileSync(file, input.content); got('w1', r.behavior === 'allow' ? 'ok' : r.message); }
  if (text.includes('agents')) {
    for (const n of ['A', 'B']) { say({ type: 'tool_use', id: 'g' + n, name: 'Agent', input: { description: 'Agent ' + n, prompt: 'go' } }); out({ type: 'system', subtype: 'task_started', task_id: 'task' + n, tool_use_id: 'g' + n, description: 'Agent ' + n, task_type: 'local_agent' }); got('g' + n, 'Async agent launched'); }
    for (let i = 0; i < 3; i++) for (const n of ['A', 'B']) { say({ type: 'text', text: `${n} step ${i}` }, 'g' + n); await wait(text.includes('slow') ? 400 : 5); }
    for (const n of ['A', 'B']) out({ type: 'system', subtype: 'task_notification', task_id: 'task' + n, tool_use_id: 'g' + n, status: 'completed', usage: { total_tokens: 5, tool_uses: 1, duration_ms: 9 } });
  }
  out({ type: 'result', subtype: 'success', result: 'ok', duration_ms: 12, total_cost_usd: 0.01, modelUsage: { fake: { contextWindow: 1000000 } } });
}
let queue = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', l => {
  const m = JSON.parse(l);
  if (m.type === 'control_request') out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: m.request.subtype === 'get_usage' ? { subscription_type: 'max', rate_limits: { five_hour: { utilization: 12, resets_at: '2030-01-01T00:00:00Z' } } } : { commands: [{ name: 'compact', description: 'x' }] } } });
  else if (m.type === 'control_response') replies.get(m.response.request_id)?.(m.response.response);
  else if (m.type === 'user') queue = queue.then(() => turn(m));
});
rl.on('close', () => queue.then(() => process.exit()));
