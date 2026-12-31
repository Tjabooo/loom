// Turns Claude Code messages into loom events. The same code reads the live stream (runner)
// and transcript files on disk (watcher), because both carry the same message shape.
const MAX_OUT = 20000, MAX_FIELD = 60000;

const clip = (s, max) => s.length <= max ? s
  : `${s.slice(0, Math.floor(max * .7))}\n\n… ${(s.length - max).toLocaleString('en')} characters left out …\n\n${s.slice(-Math.floor(max * .3))}`;

export function clipInput(v) {
  if (typeof v === 'string') return clip(v, MAX_FIELD);
  if (Array.isArray(v)) return v.map(clipInput);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clipInput(x)]));
  return v;
}

function patchOf(result) {
  const p = result && typeof result === 'object' && result.structuredPatch;
  if (!Array.isArray(p) || !p.length) return undefined;
  let n = 0;
  for (const h of p) n += h.lines?.length || 0;
  return n > 1200 ? undefined : p.map(h => ({ o: h.oldStart, n: h.newStart, lines: h.lines }));
}

// Text the harness adds around prompts: useful to the model, noise to a reader.
export function cleanPrompt(s) {
  if (/^\s*<(task-notification|local-command-caveat|local-command-stdout|bash-stdout)/.test(s)) return '';
  const cmd = s.match(/<command-name>([^<]*)<\/command-name>/);
  if (cmd) return `${cmd[1]} ${(s.match(/<command-args>([^]*?)<\/command-args>/) || [])[1] || ''}`.trim();
  return s.replace(/<system-reminder>[^]*?<\/system-reminder>/g, '').trim();
}

/** @returns {object[]} events; `blob(base64, mediaType)` stores an image and returns its reference. */
export function convert(msg, { agent = null, blob, prompts = false }) {
  const out = [];
  const content = msg.message?.content;
  if (msg.type === 'attachment' && prompts && msg.attachment?.type === 'queued_command' && msg.attachment.commandMode !== 'task-notification') {
    const p = msg.attachment.prompt;
    const text = cleanPrompt(typeof p === 'string' ? p : (p || []).filter(b => b.type === 'text').map(b => b.text).join('\n'));
    if (text) out.push({ k: 'user', agent, text });
    return out;
  }
  if (msg.type === 'assistant') {
    for (const b of Array.isArray(content) ? content : []) {
      if (b.type === 'text' && b.text.trim()) out.push({ k: 'text', agent, text: b.text, ...(msg.error ? { err: msg.error } : {}) });
      else if (b.type === 'thinking' && b.thinking?.trim()) out.push({ k: 'think', agent, text: b.thinking });
      else if (b.type === 'tool_use' || b.type === 'server_tool_use') out.push({ k: 'tool', agent, id: b.id, name: b.name, input: clipInput(b.input || {}) });
    }
    return out;
  }
  if (msg.type !== 'user') return out;
  if (typeof content === 'string') {
    const text = !msg.isMeta && prompts && cleanPrompt(content);
    if (text) out.push({ k: 'user', agent, text });
    return out;
  }
  const texts = [], images = [];
  for (const b of content || []) {
    if (b.type === 'tool_result') {
      const parts = typeof b.content === 'string' ? [{ type: 'text', text: b.content }] : b.content || [];
      const pics = [];
      for (const p of parts) if (p.type === 'image' && p.source?.data) pics.push(blob(p.source.data, p.source.media_type));
      const e = { k: 'out', agent, id: b.tool_use_id, text: clip(parts.filter(p => p.type === 'text').map(p => p.text).join('\n'), MAX_OUT) };
      if (pics.length) e.images = pics;
      if (b.is_error) e.err = true;
      const patch = patchOf(msg.tool_use_result || msg.toolUseResult);
      if (patch) e.patch = patch;
      out.push(e);
    } else if (b.type === 'text') texts.push(b.text);
    else if (b.type === 'image' && b.source?.data) images.push(blob(b.source.data, b.source.media_type));
  }
  if (prompts && !msg.isMeta && (texts.length || images.length)) {
    const text = cleanPrompt(texts.join('\n'));
    if (text || images.length) out.push({ k: 'user', agent, text, ...(images.length ? { images } : {}) });
  }
  return out;
}
