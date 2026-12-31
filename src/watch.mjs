// Follows a session that runs somewhere else (a terminal, a script) by reading its transcript files.
// Read-only: loom never writes to them.
import fs from 'node:fs';
import path from 'node:path';
import { convert } from './convert.mjs';
import { holdBlob } from './blobs.mjs';
import { isFinal, readTail } from './sessions.mjs';

const MAIN_TAIL = 3 << 20, AGENT_TAIL = 512 << 10, AGENT_FRESH = 20 * 60000, MAX_AGENTS = 24, KEEP = 3000, MAX_READ = 8 << 20;

class Tail {
  constructor(file, bytes, onRecord) {
    this.file = file; this.onRecord = onRecord; this.rest = '';
    const t = readTail(file, bytes);
    this.pos = t.size;
    this.feed(t.text);
  }
  feed(text) {
    const lines = (this.rest + text).split('\n');
    this.rest = lines.pop();
    for (const l of lines) {
      // Transcripts carry large bookkeeping records; only messages are worth parsing.
      if (!/"type":\s?"(user|assistant|attachment)"/.test(l)) continue;
      let m; try { m = JSON.parse(l); } catch { continue; }
      this.onRecord(m);
    }
  }
  poll() {
    let st; try { st = fs.statSync(this.file); } catch { return; }
    if (st.size <= this.pos) return;
    const fd = fs.openSync(this.file, 'r');
    try {
      // Stop at the last complete line so a character split across two reads can't be mangled.
      const buf = Buffer.alloc(Math.min(st.size - this.pos, MAX_READ));
      const n = fs.readSync(fd, buf, 0, buf.length, this.pos);
      const end = buf.lastIndexOf(10, n - 1) + 1;
      // No line end yet: wait for the rest, unless a single record is larger than we are willing to hold.
      if (!end) { if (n === MAX_READ) this.pos += n; return; }
      this.pos += end;
      this.feed(buf.toString('utf8', 0, end));
    } finally { fs.closeSync(fd); }
  }
}

export class Watcher {
  constructor(file, onEvent) {
    this.file = file; this.onEvent = null; this.events = []; this.seq = 0; this.agents = new Map();
    this.main = new Tail(file, MAIN_TAIL, m => this.record(m, null));
    this.scan();
    // The files are read one after the other, so put the backlog in the order it happened.
    this.events.sort((a, b) => a.t - b.t).forEach((e, i) => { e.i = i + 1; });
    this.seq = this.events.length;
    this.onEvent = onEvent;
    this.timer = setInterval(() => { try { this.poll(); } catch (e) { console.error('watch:', e.message); } }, 700);
  }
  push(e, t) {
    const ev = { i: ++this.seq, t, ...e };
    this.events.push(ev);
    if (this.events.length > KEEP * 1.2) this.events.splice(0, this.events.length - KEEP);
    this.onEvent?.(ev);
  }
  record(m, agent) {
    if (!agent && m.isSidechain) return;
    const t = Date.parse(m.timestamp) || Date.now();
    if (!agent) this.finished(m, t);
    for (const e of convert(m, { agent, blob: holdBlob, prompts: true })) this.push(e, t);
  }
  // A background agent's end shows up in the main transcript as a <task-notification> prompt.
  finished(m, t) {
    const c = m.type === 'attachment' ? m.attachment?.prompt : m.type === 'user' ? m.message?.content : null;
    const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter(b => b.type === 'text').map(b => b.text).join('\n') : '';
    if (text.includes('<task-notification>')) {
      const id = text.match(/<task-id>([^<]+)/)?.[1], key = text.match(/<tool-use-id>([^<]+)/)?.[1];
      const status = text.match(/<status>([^<]+)/)?.[1] || 'completed';
      // Background commands report the same way; only agents have a metadata file.
      const meta = key && /^[\w-]+$/.test(id || '') && this.metaOf(id);
      if (meta) { this.push({ k: 'task', key, task: id, status, desc: meta.description, type: meta.agentType }, t); }
    }
    if (m.type === 'user' && Array.isArray(c)) for (const b of c) {
      const r = m.toolUseResult;
      if (b.type === 'tool_result' && r?.agentId && r.status === 'completed') {
        this.push({ k: 'task', key: b.tool_use_id, task: r.agentId, status: 'completed', tokens: r.totalTokens, tools: r.totalToolUseCount, ms: r.totalDurationMs }, t);
      }
    }
  }
  metaOf(id) {
    try { return JSON.parse(fs.readFileSync(path.join(this.file.slice(0, -6), 'subagents', `agent-${id}.meta.json`), 'utf8')); } catch { return null; }
  }
  scan() {
    const dir = path.join(this.file.slice(0, -6), 'subagents');
    let names = []; try { names = fs.readdirSync(dir).filter(n => n.endsWith('.jsonl')); } catch { return; }
    const fresh = [];
    for (const n of names) {
      if (this.agents.has(n)) continue;
      try { const st = fs.statSync(path.join(dir, n)); if (Date.now() - st.mtimeMs < AGENT_FRESH) fresh.push([st, n]); } catch {}
    }
    fresh.sort((a, b) => b[0].mtimeMs - a[0].mtimeMs);
    for (const [st, n] of fresh.slice(0, MAX_AGENTS)) {
      const task = n.slice(6, -6), file = path.join(dir, n);
      const meta = this.metaOf(task) || {};
      const key = meta.toolUseId || task;
      this.push({ k: 'task', key, task, status: 'running', desc: meta.description || 'Sub agent', type: meta.agentType, worktree: meta.worktreePath }, st.birthtimeMs || st.mtimeMs);
      // A final answer ends an agent; anything after it means it was woken again.
      let over = false;
      this.agents.set(n, new Tail(file, AGENT_TAIL, m => {
        this.record(m, key);
        if (isFinal(m) === over) return;
        over = !over;
        this.push({ k: 'task', key, task, status: over ? 'completed' : 'running' }, Date.parse(m.timestamp) || Date.now());
      }));
    }
  }
  poll() {
    this.main.poll();
    for (const t of this.agents.values()) t.poll();
    if ((this.ticks = (this.ticks || 0) + 1) % 4 === 0) this.scan();
  }
  close() { clearInterval(this.timer); }
}

/** The end of a transcript as loom events, for a session that is being taken over. */
export function importTail(file, blob) {
  const events = [];
  new Tail(file, MAIN_TAIL, m => {
    if (m.isSidechain) return;
    const t = Date.parse(m.timestamp) || 0;
    for (const e of convert(m, { blob, prompts: true })) events.push({ t, ...e });
  });
  return events.slice(-1500).map((e, i) => ({ i: i + 1, ...e }));
}
