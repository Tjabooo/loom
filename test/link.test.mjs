// Two looms that know each other, as on two machines.
import test, { after, before } from 'node:test'; import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn } from 'node:child_process';
const here = path.dirname(new URL(import.meta.url).pathname), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-l-'));
const until = async (f, what) => { for (let i = 0; i < 600; i++) { const r = await f(); if (r) return r; await new Promise(x => setTimeout(x, 25)); } throw new Error('timed out: ' + what); };
class Loom {
  constructor(name, other, port) {
    Object.assign(this, { name, port, url: `http://127.0.0.1:${port}`, dir: path.join(tmp, name), seen: [] }); this.work = path.join(this.dir, 'work');
    fs.mkdirSync(path.join(this.dir, 'c'), { recursive: true }); fs.mkdirSync(this.work);
    fs.writeFileSync(path.join(this.dir, 'c/config.json'), JSON.stringify({ name, notify: false, palette: '/none', accounts: [{ id: name + '-account', dir: path.join(this.dir, 'acc') }], machines: [{ id: other, ssh: path.join(tmp, other) }] }));
  }
  async start() {
    const d = this.dir; this.server = spawn(process.execPath, [path.join(here, '../bin/loom'), 'serve'], { env: { ...process.env, HOME: d, LOOM_PORT: this.port, LOOM_CONFIG_DIR: d + '/c', LOOM_DATA_DIR: d + '/d', LOOM_RUN_DIR: d + '/r', LOOM_CLAUDE: path.join(here, 'fake-claude.mjs'), LOOM_SSH: path.join(here, 'fake-ssh.mjs') }, stdio: ['ignore', 'ignore', 'ignore'] });
    await until(() => fetch(this.url).then(() => true, () => false), this.name); fs.writeFileSync(d + '/port', String(this.port)); this.cookie = `loom=${fs.readFileSync(d + '/d/token', 'utf8')}`;
  }
  async stop() { fs.rmSync(this.dir + '/port', { force: true }); this.server.kill(); await new Promise(r => this.server.once('exit', r)); }
  async window() {
    const r = await this.call('/api/stream?window=w'), d = new TextDecoder(); let b = '';
    (async () => { try { for await (const v of r.body) { b += d.decode(v, { stream: true }); let i; while ((i = b.indexOf('\n\n')) >= 0) { const l = b.slice(0, i); b = b.slice(i + 2); if (l.startsWith('data: ')) this.seen.push(JSON.parse(l.slice(6))); } } } catch {} })();
  }
  call(p, body) { return fetch(this.url + p, { method: body ? 'POST' : 'GET', headers: { cookie: this.cookie, ...(body ? { origin: this.url, 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) }); }
  async api(p, b) { const r = await this.call('/api/' + p, b), d = await r.json(); if (!r.ok) throw new Error(d.error); return d; }
  events(id) { return this.api('events?id=' + id).then(r => r.events); }
  idle(id) { return until(async () => (await this.api('state')).threads.find(t => t.id === id)?.state === 'idle' && (await this.events(id)).some(e => e.k === 'turn'), 'idle'); }
}
const at = 41000 + process.pid % 9000, desk = new Loom('desk', 'lap', at), lap = new Loom('lap', 'desk', at + 1); let thread;
before(async () => { await desk.start(); await lap.start(); });
after(async () => { for (const l of [desk, lap]) { for (const t of (await l.api('state?own=1')).threads) await l.api('archive', { id: t.id, archived: true }); await l.stop(); } fs.rmSync(tmp, { recursive: true, force: true }); });

test('a thread from the desk shows up on the laptop and goes on from there', async () => {
  thread = await desk.api('threads', { cwd: desk.work, text: 'at the desk' }); await desk.idle(thread.id);
  await desk.window(); await lap.window(); await until(() => lap.seen.some(x => x.k === 'sync' && x.on), 'the link');
  const s = await lap.api('state'), t = s.threads.find(x => x.id === thread.id); assert.equal(t.machine, 'desk'); assert.deepEqual(s.machines.map(m => [m.id, m.on, m.accounts[0].id]), [['desk', true, 'desk-account']]);
  const { name } = await lap.api('image', { type: 'image/png', data: Buffer.from('from bed').toString('base64') });
  await lap.api('command', { id: thread.id, command: { c: 'send', text: 'in bed', images: [name] } });
  await until(async () => (await desk.events(thread.id)).some(e => e.k === 'text' && e.text === 'Got 1 images on acc: in bed'), 'the answer'); await lap.idle(thread.id);
  assert.deepEqual(await lap.events(thread.id), await desk.events(thread.id)); assert.ok(lap.seen.some(x => x.k === 'delta' && x.id === thread.id), 'word by word');
  assert.equal((await desk.call('/blob/' + name)).status, 200); assert.ok(!fs.existsSync(path.join(lap.dir, 'd/threads', thread.id)), 'not copied');
});
test('each side lists a thread once, and reading it anywhere counts everywhere', async () => {
  for (const l of [desk, lap]) assert.equal((await l.api('state')).threads.filter(t => t.id === thread.id).length, 1);
  assert.ok((await desk.api('state?own=1')).threads.every(t => !t.machine));
  await lap.api('seen', { id: thread.id }); await until(() => desk.seen.some(x => x.k === 'seen' && x.id === thread.id), 'seen at the desk');
});
test('a new thread can be started on the other machine', async () => {
  const t = await lap.api('threads', { machine: 'desk', cwd: desk.work, text: 'agents' }); assert.deepEqual([t.machine, t.account], ['desk', 'desk-account']);
  await lap.idle(t.id); assert.equal((await lap.events(t.id)).filter(e => e.agent).length, 6); assert.ok(fs.existsSync(path.join(desk.dir, 'd/threads', t.id)));
  const own = await lap.api('threads', { cwd: lap.work, text: 'here' }); assert.equal(own.machine, undefined); await until(async () => (await desk.api('state')).threads.find(x => x.id === own.id)?.machine === 'lap', 'the other way');
  await assert.rejects(lap.api('threads', { machine: 'nowhere', cwd: '/' }), /no such machine/);
});
test('a new account gets a name that is free on both machines, also while the other one is away', async () => {
  const next = async () => { const s = await lap.api('signin', {}); await lap.api('signin', { cancel: s.id }); return s.id; };
  assert.equal(await next(), 'claude2');
  for (const n of [2, 3]) fs.mkdirSync(path.join(desk.dir, `.claude-${n}`)); lap.seen.length = 0;
  await desk.stop(); await until(() => lap.seen.some(x => x.k === 'sync' && !x.on), 'noticing'); await desk.start(); await until(() => lap.seen.some(x => x.k === 'sync' && x.on), 'coming back');
  assert.equal(await next(), 'claude4'); lap.seen.length = 0;
  await desk.stop(); await until(() => lap.seen.some(x => x.k === 'sync' && !x.on), 'noticing'); await lap.stop(); await lap.start(); await lap.window(); assert.equal(await next(), 'claude4');
  lap.seen.length = 0; await desk.start(); await until(() => lap.seen.some(x => x.k === 'sync' && x.on), 'coming back');
});
test('the other machine goes away and comes back', async () => {
  const mirror = path.join(lap.dir, 'acc/projects/x'), from = path.join(desk.dir, 'acc/projects', desk.work.replace(/[^a-zA-Z0-9]/g, '-'), thread.id + '.jsonl'); fs.mkdirSync(mirror, { recursive: true }); fs.copyFileSync(from, path.join(mirror, thread.id + '.jsonl'));
  const offered = async () => (await lap.api('recent')).some(s => s.session === thread.id); fs.appendFileSync(path.join(mirror, thread.id + '.jsonl'), JSON.stringify({ type: 'last-prompt', lastPrompt: 'in bed' }) + '\n'); assert.equal(await offered(), false, 'it is in the thread list');
  await desk.stop(); await until(() => lap.seen.some(x => x.k === 'sync' && !x.on), 'noticing'); await assert.rejects(lap.api('command', { id: thread.id, command: { c: 'send', text: 'x' } }), /desk is not connected/); assert.equal(await offered(), true, 'the mirrored copy can be picked up here');
  assert.ok((await lap.api('state')).threads.some(t => t.id === thread.id)); lap.seen.length = 0;
  await desk.start(); await until(() => lap.seen.some(x => x.k === 'sync' && x.on), 'coming back'); assert.ok((await lap.events(thread.id)).length);
});
