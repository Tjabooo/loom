// A link to loom on another of your machines, over SSH. Its threads keep running there; this side only shows and steers them.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { dirs, lineReader, readJson, writeJson } from './config.mjs';

const SSH = process.env.LOOM_SSH || 'ssh';
// No shared connection: closing it would take this link down with it.
const OPTIONS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2', '-o', 'ControlPath=none'];
const down = m => Object.assign(new Error(m), { status: 503 });

export class Link {
  /** `event(link, o)` gets what happens there, `changed(link)` is called when the link comes up or goes down. */
  constructor({ id, label, ssh, loom }, { event, changed }) {
    Object.assign(this, { id, label, ssh, loom, event, changed });
    this.on = false; this.wanted = false; this.window = crypto.randomUUID(); this.look = {};
    this.threads = new Map(); this.live = []; this.sessions = new Set(); this.facts = {}; this.seen = {};
    // Account names in use there, kept on disk so that they also count while that machine is away.
    this.namesFile = path.join(dirs.data, `names-${id}.json`); this.names = readJson(this.namesFile, []);
    setInterval(() => this.tell(), 30000).unref();
  }
  want(yes) {
    this.wanted = yes;
    if (!yes) this.stop?.(); else if (!this.running) this.run();
  }
  async run() {
    this.running = true;
    for (let pause = 2000; this.wanted;) {
      const from = Date.now();
      try { await this.session(); } catch (e) { if (this.error !== e.message) console.error(`${this.id}: ${this.error = e.message}`); }
      this.stop = null;
      if (this.on) { this.on = false; this.changed(this); }
      if (Date.now() - from > 30000) pause = 2000;
      if (this.wanted) await new Promise(r => { const t = setTimeout(r, pause); this.stop = () => { clearTimeout(t); r(); }; });
      pause = Math.min(pause * 2, 30000);
    }
    this.running = false;
  }
  /** One connection, from start to end. */
  async session() {
    const said = await new Promise((res, rej) => execFile(SSH, [...OPTIONS, '--', this.ssh, `${this.loom} url`], { timeout: 20000 }, (e, out, err) => (e ? rej(down(err.trim().split('\n').pop() || e.message)) : res(out))));
    const [, port, token] = said.match(/127\.0\.0\.1:(\d+)\/enter\?token=([\w-]+)/) || [];
    if (!token) throw down('loom did not answer there');
    if (!this.wanted) return;
    const sock = path.join(dirs.run, `link-${this.id}.sock`);
    fs.rmSync(sock, { force: true });
    // `cat` ends when our end of its input closes, so the tunnel cannot outlive this process, however it ends.
    const tunnel = spawn(SSH, [...OPTIONS, '-o', 'ExitOnForwardFailure=yes', '-L', `${sock}:127.0.0.1:${port}`, '--', this.ssh, 'cat'], { stdio: ['pipe', 'ignore', 'ignore'] });
    tunnel.stdin.on('error', () => {});
    let over = false; const ended = new Promise(r => { const f = () => { over = true; r(); }; tunnel.on('exit', f); tunnel.on('error', f); });
    this.stop = () => tunnel.kill();
    this.at = { socketPath: sock, headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, cookie: `loom=${token}` } };
    try {
      for (let i = 0; i < 200 && !over && !fs.existsSync(sock); i++) await new Promise(r => setTimeout(r, 50));
      if (over || !fs.existsSync(sock)) throw down('the SSH tunnel did not open');
      await Promise.race([ended, this.listen()]);
    } finally { this.at = null; tunnel.kill(); fs.rmSync(sock, { force: true }); }
  }
  listen() {
    return new Promise((res, rej) => {
      const req = http.get({ ...this.at, path: `/api/stream?own=1&window=${this.window}` }, r => {
        if (r.statusCode !== 200) { r.resume(); return rej(down(`loom there answered ${r.statusCode}`)); }
        // One after the other, so nothing overtakes the first full reading.
        let turn = Promise.resolve();
        r.on('data', lineReader(l => { if (l.startsWith('data: ')) turn = turn.then(() => this.take(JSON.parse(l.slice(6)))).catch(e => { rej(e); req.destroy(); }); }));
        r.on('close', res); r.on('error', res);
      });
      req.on('error', rej);
    });
  }
  async take(o) {
    if (o.k === 'hello') {
      const { threads, live, palette, font, machines, seen, ...facts } = await this.call('GET', '/api/state?own=1');
      this.threads = new Map(threads.map(t => [t.id, t])); this.facts = facts; this.seen = seen || {}; this.setLive(live); this.keepNames(facts);
      this.on = true; this.error = null; this.tell();
      return this.changed(this);
    }
    if (o.k === 'thread') this.threads.set(o.meta.id, o.meta);
    else if (o.k === 'live') this.setLive(o.live);
    else if (o.k === 'usage') this.facts.usage = o.usage;
    else if (o.k === 'accounts') { this.facts.accounts = o.accounts; this.keepNames(o); }
    else if (o.k === 'seen') this.seen[o.id] = o.at;
    this.event(this, o);
  }
  // A machine with an older loom only tells its listed accounts.
  keepNames({ names, accounts = [] }) { writeJson(this.namesFile, this.names = names || accounts.map(a => a.id)); }
  setLive(list) { this.live = list; for (const s of list) this.sessions.add(s.session); }
  has(id) { return id.startsWith('w:') ? this.sessions.has(id.slice(2)) : this.threads.has(id); }
  /** What our own windows look at, so that side keeps reading it and does not notify about it. */
  tell(look = this.look) {
    this.look = look;
    if (this.on) this.call('POST', '/api/window', { ...look, window: this.window }).catch(() => {});
  }
  async call(method, p, body) {
    const r = await this.fetch(method, p, body);
    let d = {}; try { d = JSON.parse(r.data); } catch {}
    if (r.status >= 400) throw Object.assign(new Error(d.error || `Error ${r.status} on ${this.label}`), { status: r.status });
    return d;
  }
  fetch(method, p, body) {
    return new Promise((res, rej) => {
      if (!this.at) return rej(down(`${this.label} is not connected`));
      const data = body && Buffer.from(JSON.stringify(body)), lost = () => rej(down(`Lost the connection to ${this.label}`));
      const req = http.request({ ...this.at, method, path: p, headers: { ...this.at.headers, ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) } }, r => {
        const parts = []; r.on('data', d => parts.push(d)); r.on('error', lost);
        r.on('end', () => res({ status: r.statusCode, type: r.headers['content-type'], data: Buffer.concat(parts) }));
      });
      req.setTimeout(60000, () => req.destroy()); req.on('error', lost); req.end(data);
    });
  }
}
