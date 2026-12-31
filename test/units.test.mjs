import test from 'node:test'; import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { execFileSync, spawn } from 'node:child_process';
globalThis.document = { addEventListener() {} };
const { markdown, partial, diffHtml, hunksOf, colour } = await import('../public/code.js');
import { convert, cleanPrompt } from '../src/convert.mjs';
import { lineReader } from '../src/config.mjs';
import { changes } from '../src/git.mjs';
import { sanitize } from '../src/palette.mjs';

test('partial JSON gives the code written so far', () => {
  assert.deepEqual(partial('{"file_path":"/a.js","content":"let a = \\"x'), { file_path: '/a.js', content: 'let a = "x' });
  assert.deepEqual(partial('{"a":"1\\n2\\'), { a: '1\n2' });
  assert.deepEqual(partial('{"a":"\\u00e'), { a: '' });
  assert.deepEqual(partial('{"replace_all":false,"new_string":"y"}'), { new_string: 'y' });
  assert.deepEqual(partial(''), {});
});
test('markdown escapes markup and refuses script links', () => {
  assert.ok(!markdown('<img src=x onerror=alert(1)>').includes('<img'));
  assert.ok(!markdown('[x](javascript:alert(1))').includes('<a'));
  assert.ok(!markdown('`<b>`').includes('<b>'));
  assert.match(markdown("[x](https://a.b/\"onclick=\"y)"), /href="https:\/\/a\.b\/&quot;onclick=&quot;y"/);
  assert.match(markdown('- a\n  - b\n- c'), /<ul><li>a<ul><li>b<\/li><\/ul><\/li><li>c<\/li><\/ul>/);
  assert.match(markdown('|a|b|\n|-|-|\n|1|2|'), /<td>2<\/td>/);
  assert.match(markdown('```js\nconst a = 1\n```'), /<i class="k">const<\/i>/);
  assert.match(markdown('**bold** and `co*de*`'), /<strong>bold<\/strong> and <code>co\*de\*<\/code>/);
});
test('unfinished markdown never hangs or throws', () => { const s = '# a\n- b\n  1. c\n```js\nx\n| a |\n> q\n**b `c'; for (let i = 0; i <= s.length; i++) markdown(s.slice(0, i)); });
test('diffs count, limit and escape', () => {
  const x = hunksOf('Edit', { old_string: 'a\nb\nc', new_string: 'a\n<B>\nc' });
  assert.deepEqual(x[0].lines, [' a', '-b', '+<B>', ' c']);
  assert.deepEqual(hunksOf('Edit', { old_string: 'a\nb\nc\nd', new_string: 'x\nb\nc\ny' })[0].lines, ['-a', '+x', ' b', ' c', '-d', '+y']);
  const d = diffHtml(x, 'js', { limit: 2 }); assert.equal(d.hidden, 2); assert.ok(!diffHtml(x, 'js').html.includes('<B>'));
  assert.ok(!colour('"<script>"', 'js').includes('<script>'));
});
test('lines survive being split inside a character', () => {
  const got = [], r = lineReader(l => got.push(l)), b = Buffer.from('{"a":"å"}\n{"b":1}\n'); for (const x of b) r(Buffer.from([x])); assert.deepEqual(got, ['{"a":"å"}', '{"b":1}']);
});
test('messages become events', () => {
  const blob = () => 'img';
  assert.deepEqual(convert({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: [{ type: 'image', source: { data: 'aa', media_type: 'image/png' } }, { type: 'text', text: 'hi' }] }] } }, { blob }), [{ k: 'out', agent: null, id: 'x', text: 'hi', images: ['img'] }]);
  assert.equal(cleanPrompt('<system-reminder>x</system-reminder>hello'), 'hello');
  assert.equal(cleanPrompt('<command-name>/fix</command-name><command-args>it</command-args>'), '/fix it');
  assert.equal(convert({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: 'z'.repeat(90000) }] } }, { blob })[0].text.length < 21000, true);
});
test('changes cover commits, edits and new files since the base', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-git-')), g = (...a) => execFileSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a]).toString().trim();
  g('init', '-q'); fs.writeFileSync(path.join(d, 'a.txt'), 'one\n'); g('add', '.'); g('commit', '-qm', 'a'); const base = g('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(d, 'a.txt'), 'two\n'); g('commit', '-qam', 'b'); fs.writeFileSync(path.join(d, 'ny å.txt'), 'x\ny\n'); fs.writeFileSync(path.join(d, 'bin'), Buffer.from([0, 1]));
  const c = await changes(d, base), by = Object.fromEntries(c.files.map(f => [f.path, f]));
  assert.deepEqual([by['a.txt'].add, by['a.txt'].del, by['ny å.txt'].add, by.bin.binary], [1, 1, 2, true]);
  assert.equal((await changes(d, null)).files.some(f => f.path === 'a.txt'), false);
  assert.equal((await changes(os.tmpdir(), null)).repo, null);
  fs.rmSync(d, { recursive: true });
});
test('a terminal session is followed, with its agents and without its background commands', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-watch-')), main = path.join(d, 's.jsonl'), sub = path.join(d, 's/subagents'); fs.mkdirSync(sub, { recursive: true });
  const rec = (type, content, extra = {}) => JSON.stringify({ type, timestamp: new Date().toISOString(), message: { role: type, content }, ...extra }) + '\n';
  const done = (task, tool) => rec('user', `<task-notification>\n<task-id>${task}</task-id>\n<tool-use-id>${tool}</tool-use-id>\n<status>completed</status>\n</task-notification>`);
  fs.writeFileSync(main, rec('user', 'hi') + rec('assistant', [{ type: 'tool_use', id: 'T1', name: 'Agent', input: { description: 'Look' } }]));
  fs.writeFileSync(path.join(sub, 'agent-a1.meta.json'), JSON.stringify({ description: 'Look', toolUseId: 'T1' })); fs.writeFileSync(path.join(sub, 'agent-a1.jsonl'), rec('assistant', [{ type: 'text', text: 'looking' }], { isSidechain: true }));
  const { Watcher } = await import('../src/watch.mjs'), got = [], w = new Watcher(main, e => got.push(e));
  try {
    assert.deepEqual(w.events.map(e => e.k).sort(), ['task', 'text', 'tool', 'user']); assert.equal(w.events.find(e => e.k === 'text').agent, 'T1');
    const late = rec('assistant', [{ type: 'text', text: 'klar å' }]); fs.appendFileSync(main, late.slice(0, 40)); w.poll(); assert.equal(got.length, 0);
    fs.appendFileSync(main, late.slice(40) + done('b77', 'T9') + done('a1', 'T1')); w.poll();
    assert.deepEqual(got.map(e => [e.k, e.text || e.status]), [['text', 'klar å'], ['task', 'completed']]);
  } finally { w.close(); fs.rmSync(d, { recursive: true }); }
});
test('sessions know who started them: by process, and by worktree when the process tree is cut', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-tree-')), acc = path.join(d, 'acc'), repo = path.join(d, 'repo'), wt = path.join(d, 'agents/fix'); fs.mkdirSync(path.join(acc, 'sessions'), { recursive: true });
  const g = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a]); fs.mkdirSync(repo); g('init', '-q'); g('commit', '-q', '--allow-empty', '-m', 'x'); g('worktree', 'add', '-q', wt);
  const kid = spawn('sleep', ['20']), sleepers = [kid];
  // A process whose parent is not one of the sessions, like one started through systemd.
  const cut = +execFileSync('sh', ['-c', 'setsid sleep 20 >/dev/null 2>&1 & echo $!']).toString(); 
  const add = (id, pid, cwd, entrypoint, startedAt) => { fs.mkdirSync(path.join(acc, 'projects/p'), { recursive: true }); fs.writeFileSync(path.join(acc, 'projects/p', id + '.jsonl'), JSON.stringify({ type: 'user', cwd, message: {} }) + '\n'); fs.writeFileSync(path.join(acc, 'sessions', id + '.json'), JSON.stringify({ pid, sessionId: id, cwd, entrypoint, startedAt, status: 'busy', name: path.basename(cwd) + '-3f' })); };
  add('old', 1, repo, 'cli', 1); add('lead', process.pid, repo, 'cli', 5); add('byproc', kid.pid, d, 'sdk-cli', 6); const start = Date.now() + 60000; add('bytree', cut, wt, 'sdk-cli', start);
  const says = (id, at, command, type = 'tool_use') => fs.appendFileSync(path.join(acc, 'projects/p', id + '.jsonl'), JSON.stringify({ type: 'assistant', timestamp: new Date(at).toISOString(), message: { content: [{ type, input: { command }, text: command }] } }) + '\n');
  const sub = path.join(acc, 'projects/p/lead/subagents'); fs.mkdirSync(sub, { recursive: true });
  for (const [n, stop] of [['a1', 'tool_use'], ['a2', 'end_turn']]) { fs.writeFileSync(path.join(sub, `agent-${n}.jsonl`), JSON.stringify({ type: 'assistant', message: { content: [], stop_reason: stop } }) + '\n'); fs.writeFileSync(path.join(sub, `agent-${n}.meta.json`), JSON.stringify({ description: n, toolUseId: 't' + n })); }
  const { liveSessions } = await import('../src/sessions.mjs');
  try {
    const by = Object.fromEntries(liveSessions([{ id: 'x', dir: acc }]).map(s => [s.session, s]));
    assert.deepEqual([by.lead.parent, by.old.parent, by.byproc.parent, by.bytree.parent, by.bytree.title], [null, null, 'lead', 'lead', 'fix']); assert.deepEqual(by.lead.tasks, [{ key: 'ta1', desc: 'a1' }]);
    // What was run decides over who is newest; talk, longer names and anything after the start do not count.
    const parent = (n, resting) => { add('bytree', cut, wt, 'sdk-cli', start + n); return liveSessions([{ id: 'x', dir: acc }], new Set(), resting).find(s => s.session === 'bytree').parent; };
    says('old', start - 9000, 'agent.sh fix "go"'); says('lead', start - 5000, 'agent.sh fix-more'); says('lead', start - 4000, 'fix', 'text'); says('lead', start + 9000, 'ls agents/fix');
    assert.equal(parent(1), 'old');
    // A thread that is not running keeps its agents too.
    fs.rmSync(path.join(acc, 'sessions/old.json')); assert.equal(parent(2, [{ session: 'old', cwd: repo, at: 1 }]), 'old');
    // With nothing to go on, a conversation younger than the agent is never its starter.
    add('bytree', cut, wt, 'sdk-cli', 7); assert.equal(liveSessions([{ id: 'x', dir: acc }]).find(s => s.session === 'bytree').parent, null);
  } finally { sleepers.forEach(p => p.kill()); process.kill(cut); fs.rmSync(d, { recursive: true }); }
});
test('a palette can only set colours', () => { const p = sanitize({ colors: { bg: 'url(x)', accent: '#ff0000' }, term: ['#111111', 'x'] }); assert.equal(p.colors.accent, '#ff0000'); assert.match(p.colors.bg, /^#/); assert.equal(p.term.length, 16); });

test('usage: exact percentages, time left, and an empty window once it has reset', async () => {
  const { left, percent, windowNow } = await import('../public/util.js');
  const min = 60000, at = Date.now();
  assert.equal(left(at + 125 * min), '2h 05m');
  assert.equal(left(at + 34 * min), '34m');
  assert.equal(left(at + (6 * 24 + 15) * 60 * min), '6d 15h');
  assert.equal(percent(0.42 * 100), '42%'); assert.equal(percent(99.62), '99.6%');
  assert.deepEqual(windowNow({ used: 80, resets: at - 1 }), { used: 0, resets: null });
  assert.equal(windowNow(null), null);
});
