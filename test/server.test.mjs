import test, { after, before } from 'node:test'; import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn, execFileSync } from 'node:child_process';
const here = path.dirname(new URL(import.meta.url).pathname), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-t-')), port = 20000 + process.pid % 20000, url = `http://127.0.0.1:${port}`;
const repo = path.join(tmp, 'repo'), env = { ...process.env, HOME: tmp, LOOM_PORT: port, LOOM_CONFIG_DIR: path.join(tmp, 'c'), LOOM_DATA_DIR: path.join(tmp, 'd'), LOOM_RUN_DIR: path.join(tmp, 'r'), LOOM_CLAUDE: path.join(here, 'fake-claude.mjs') };
let server, cookie, stream; const seen = [];
const until = async (f, what) => { for (let i = 0; i < 400; i++) { const r = await f(); if (r) return r; await new Promise(x => setTimeout(x, 25)); } throw new Error('timed out: ' + what); };
const call = (p, body, headers = {}) => fetch(url + p, { method: body ? 'POST' : 'GET', headers: { cookie, ...(body ? { origin: url, 'content-type': 'application/json' } : {}), ...headers }, body: body && JSON.stringify(body) });
const api = async (p, b) => { const r = await call('/api/' + p, b), d = await r.json(); if (!r.ok) throw new Error(d.error); return d; };
async function boot() {
  server = spawn(process.execPath, [path.join(here, '../bin/loom'), 'serve'], { env, stdio: ['ignore', 'ignore', 'inherit'] });
  await until(() => fetch(url).then(() => true, () => false), 'server');
  cookie = `loom=${fs.readFileSync(path.join(tmp, 'd/token'), 'utf8')}`;
  const r = await call('/api/stream?window=w1'); stream = r.body.getReader();
  (async () => { let b = ''; const d = new TextDecoder(); try { for (;;) { const { value, done } = await stream.read(); if (done) return; b += d.decode(value, { stream: true }); let i; while ((i = b.indexOf('\n\n')) >= 0) { const l = b.slice(0, i); b = b.slice(i + 2); if (l.startsWith('data: ')) seen.push(JSON.parse(l.slice(6))); } } } catch {} })();
}
const events = id => api(`events?id=${id}`).then(r => r.events), idle = id => until(async () => (await api('state')).threads.find(t => t.id === id)?.state === 'idle' && (await events(id)).some(e => e.k === 'turn'), 'idle');
before(async () => {
  fs.mkdirSync(path.join(tmp, 'c'), { recursive: true }); fs.mkdirSync(repo);
  fs.writeFileSync(path.join(tmp, 'c/config.json'), JSON.stringify({ notify: false, palette: path.join(tmp, 'palette.json'), accounts: [{ id: 'one', dir: path.join(tmp, 'one') }, { id: 'two', dir: path.join(tmp, 'two') }] }));
  execFileSync('git', ['init', '-q', repo]); execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'x']); await boot();
});
after(async () => { for (const t of (await api('state')).threads) await api('archive', { id: t.id, archived: true }); server.kill(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('nobody else gets in', async () => {
  assert.equal((await fetch(url + '/api/state')).status, 401);
  assert.equal((await fetch(url + '/enter?token=nope')).status, 403);
  fs.writeFileSync(path.join(tmp, 'r/ticket-' + 'a'.repeat(24)), ''); const enter = () => fetch(url + '/enter?ticket=' + 'a'.repeat(24));
  assert.equal((await enter()).status, 200); assert.equal((await enter()).status, 403, 'a ticket works once');
  assert.equal((await call('/api/threads', { cwd: repo }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await call('/api/threads', { cwd: repo }, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await call('/../src/server.mjs')).status, 404); assert.equal((await call('/%2e%2e/package.json')).status, 404);
  assert.equal((await call('/api/image?path=/etc/passwd')).status, 415);
});
test('an image and a prompt reach the agent, and the answer streams back', async () => {
  const { name } = await api('image', { type: 'image/png', data: Buffer.from('png').toString('base64') });
  const t = await api('threads', { cwd: repo, text: 'hello', images: [name] }); await idle(t.id);
  const ev = await events(t.id); assert.deepEqual(ev[0].images, [name]); assert.equal(ev.find(e => e.k === 'text').text, 'Got 1 images on one: hello');
  assert.ok(seen.some(x => x.k === 'delta' && x.id === t.id && x.d.type === 'add')); assert.equal((await call('/blob/' + name)).status, 200);
  assert.deepEqual(ev.map(e => e.i), ev.map((_, i) => i + 1));
});
test('two sub agents keep their own lanes', async () => {
  const t = await api('threads', { cwd: repo, text: 'agents' }); await idle(t.id); const ev = await events(t.id);
  assert.deepEqual(ev.filter(e => e.agent === 'gB').map(e => e.text), ['B step 0', 'B step 1', 'B step 2']); assert.deepEqual(ev.filter(e => e.k === 'task').map(e => e.status), ['running', 'running', 'completed', 'completed']);
});
test('a permission request waits, is answered, and the change shows up', async () => {
  const t = await api('threads', { cwd: repo, text: 'edit' }); const ask = await until(async () => (await events(t.id)).find(e => e.k === 'ask'), 'ask');
  assert.equal((await api('state')).threads.find(x => x.id === t.id).state, 'waiting'); assert.equal(fs.existsSync(path.join(repo, 'a.txt')), false);
  await api('command', { id: t.id, command: { c: 'answer', id: ask.id, allow: true } }); await idle(t.id);
  const c = await api(`changes?id=${t.id}`); assert.deepEqual(c.files.map(f => [f.path, f.add]), [['a.txt', 2]]); assert.deepEqual(await api(`changes?id=${t.id}&etag=${c.etag}`), { same: true });
});
test('out of usage: the same conversation goes on with the other account', async () => {
  const t = await api('threads', { cwd: repo, text: 'limit', account: 'one' }); await idle(t.id); assert.equal((await events(t.id)).find(e => e.k === 'turn').limit.account, 'one');
  await api('command', { id: t.id, command: { c: 'account', account: 'two', go: true } });
  await until(async () => (await events(t.id)).some(e => e.k === 'text' && e.text.includes('on two: Continue')), 'the second account'); await idle(t.id);
});
test('a server restart does not touch running agents', async () => {
  const t = await api('threads', { cwd: repo, text: 'slow agents' }); await until(async () => (await events(t.id)).some(e => e.k === 'task'), 'agents');
  server.kill('SIGKILL'); await new Promise(r => server.once('exit', r)); await boot(); await idle(t.id);
  const ev = await events(t.id); assert.equal(ev.filter(e => e.agent).length, 6); assert.equal(ev.some(e => e.k === 'note'), false);
});
test('a terminal session moves here: same conversation, terminal ended, unused copy put away', async () => {
  const session = 'cafe0001-0000-4000-8000-000000000001', acc = path.join(tmp, 'one'), proj = path.join(acc, 'projects/x'); fs.mkdirSync(proj, { recursive: true }); fs.mkdirSync(path.join(acc, 'sessions'), { recursive: true });
  const line = o => JSON.stringify({ timestamp: new Date().toISOString(), cwd: repo, ...o }) + '\n';
  fs.writeFileSync(path.join(proj, session + '.jsonl'), line({ type: 'user', message: { role: 'user', content: 'from the terminal' } }) + line({ type: 'assistant', message: { model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'hi' }] } }) + line({ type: 'permission-mode', permissionMode: 'plan' }));
  const term = spawn('sleep', ['30']), over = new Promise(r => term.once('exit', (c, sig) => r(sig))), reg = busy => fs.writeFileSync(path.join(acc, 'sessions/1.json'), JSON.stringify({ pid: term.pid, sessionId: session, cwd: repo, entrypoint: 'cli', status: busy ? 'busy' : 'idle', startedAt: 1 }));
  reg(true); await until(async () => (await api('state')).live.some(s => s.session === session), 'the terminal session');
  const copy = await api('threads', { resume: session, cwd: repo }); assert.equal(copy.fork, true);
  await api('move', { session, wait: true }); await new Promise(r => setTimeout(r, 2500)); assert.equal(term.exitCode ?? term.signalCode, null, 'still working, so left alone');
  reg(false); assert.equal(await over, 'SIGTERM');
  const { meta } = await until(() => seen.find(x => x.k === 'moved' && x.session === session), 'the move');
  assert.deepEqual([meta.session, meta.fork, meta.model, meta.mode], [session, undefined, 'haiku', 'plan']); assert.equal((await api('state')).threads.find(t => t.id === copy.id).archived, true);
  await api('command', { id: meta.id, command: { c: 'send', text: 'go on' } }); await idle(meta.id); const ev = await events(meta.id);
  assert.equal(ev[0].text, 'from the terminal'); assert.ok(ev.some(e => e.k === 'text' && e.text.includes('go on')));
});
test('a new account: sign in, use it at once, and never the same one twice', async () => {
  const signIn = async code => { const s = await api('signin', {}); seen.length = 0; await fetch(new URL(s.link).searchParams.get('redirect_uri') + '?code=' + code); return { ...s, end: await until(() => seen.find(x => x.k === 'signin' && x.state !== 'finishing'), 'the sign-in') }; };
  const t = await api('threads', { cwd: repo, text: 'before' }); await idle(t.id);
  const a = await signIn('anna'); assert.deepEqual([a.id, a.end.state, a.end.email], ['claude2', 'done', 'anna@example.com']);
  assert.deepEqual((await api('state')).accounts.map(x => x.id), ['one', 'two', 'claude2']);
  const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'c/config.json'))); assert.deepEqual(saved.accounts.at(-1), { id: 'claude2', dir: '~/.claude-2' }); assert.equal(saved.notify, false);
  await api('command', { id: t.id, command: { c: 'account', account: 'claude2', go: true } }); await until(async () => (await events(t.id)).some(e => e.k === 'text' && e.text.includes('on .claude-2: Continue')), 'a running thread on the new account');
  const b = await signIn('anna'); assert.equal(b.end.state, 'failed'); assert.match(b.end.error, /claude2 again/);
  const c = await api('signin', {}); assert.equal(c.id, 'claude3'); await api('signin', { cancel: c.id });
  assert.deepEqual(fs.readdirSync(tmp).filter(n => n.startsWith('.claude')), ['.claude-2']); assert.equal((await api('state')).accounts.length, 3);
});
test('a palette change reaches the window', async () => {
  fs.writeFileSync(path.join(tmp, 'palette.json'), JSON.stringify({ id: 'x', name: 'X', colors: { accent: '#123456' } })); await until(() => seen.find(x => x.k === 'palette' && x.palette.colors.accent === '#123456'), 'palette');
});
