import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

/*
 * proc.ts kill_process_tree, on its own process (the watch thread's call, and a child of `run`
 * ending itself): the `ps` it runs to read the process table is never part of the tree.
 */

const PROC = pathToFileURL(fileURLToPath(new URL('../src/proc.ts', import.meta.url))).href;

test(
	'kill_process_tree on its own process with nothing below it signals only that process, never its own ps (issue #81)',
	{ skip: process.platform === 'win32' },
	() => {
		// every signal recorded and none sent, so the process lives to say what it would have killed
		const script =
			`const { kill_process_tree } = await import(${JSON.stringify(PROC)});\n` +
			`const sent = [];\n` +
			`process.kill = (pid, sig) => { sent.push([pid, sig]); return true; };\n` +
			`const t = performance.now();\n` +
			`kill_process_tree(process.pid);\n` +
			`console.log(JSON.stringify({ me: process.pid, sent, ms: performance.now() - t }));\n`;
		const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
			encoding: 'utf8',
			timeout: 120_000
		});
		assert.equal(r.status, 0, r.stderr);
		const { me, sent } = JSON.parse(r.stdout) as { me: number; sent: Array<[number, string]> };
		const others = sent.filter(([pid]) => pid !== me && pid !== -me);
		assert.deepEqual(others, [], 'no pid outside the tree is signalled');
	}
);
