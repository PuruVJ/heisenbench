// Adds or removes a Heisenbench worktree in the ogygia VS Code workspace file (~/Projects/ogygia.code-workspace), touching only entries
// whose name starts with "heisenbench: ". Other projects' entries are never added, moved or removed.
//   node .agents/ws.mjs add <abs path> <label>
//   node .agents/ws.mjs remove <abs path>
//   node .agents/ws.mjs list
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { relative, resolve, dirname } from 'node:path';
import { homedir } from 'node:os';

const FILE = resolve(homedir(), 'Projects/ogygia.code-workspace');
const PREFIX = 'heisenbench: ';
const [cmd, path, ...label] = process.argv.slice(2);
const ws = JSON.parse(readFileSync(FILE, 'utf8'));
const rel = (p) => relative(dirname(FILE), resolve(p));
const ours = (f) => typeof f.name === 'string' && f.name.startsWith(PREFIX);

if (cmd === 'list') {
	for (const f of ws.folders.filter(ours)) console.log(`${f.path}\t${f.name}`);
	process.exit(0);
}
if (!path || (cmd !== 'add' && cmd !== 'remove')) {
	console.error('usage: ws.mjs add <path> <label> | remove <path> | list');
	process.exit(2);
}
const p = rel(path);
const before = ws.folders.length;
ws.folders = ws.folders.filter((f) => !(ours(f) && f.path === p));
if (cmd === 'add') ws.folders.push({ name: PREFIX + (label.join(' ') || p), path: p });
const tmp = FILE + '.tmp-heisenbench';
writeFileSync(tmp, JSON.stringify(ws, null, 2) + '\n');
renameSync(tmp, FILE);
console.log(`${cmd} ${p} (${before} -> ${ws.folders.length} folders)`);
