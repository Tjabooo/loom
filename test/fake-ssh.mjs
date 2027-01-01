#!/usr/bin/env node
// Stands in for ssh: the "other machine" is another loom on this one. The host name is the folder it lives in.
import fs from 'node:fs'; import net from 'node:net'; import path from 'node:path';
const args = process.argv.slice(2), [host, cmd] = args.slice(args.indexOf('--') + 1), l = args[args.indexOf('-L') + 1];
const port = () => fs.readFileSync(path.join(host, 'port'), 'utf8');
if (!fs.existsSync(path.join(host, 'port'))) { console.error('No route to host'); process.exit(255); }
if (cmd.endsWith(' url')) console.log(`http://127.0.0.1:${port()}/enter?token=${fs.readFileSync(path.join(host, 'd/token'), 'utf8')}`);
else {
  net.createServer(a => { const b = net.createConnection(+port(), '127.0.0.1'); a.pipe(b).pipe(a); a.on('error', () => b.destroy()); b.on('error', () => a.destroy()); }).listen(l.slice(0, l.indexOf(':')));
  process.stdin.resume().on('end', () => process.exit());
}
