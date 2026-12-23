import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HeisenbenchError, pr } from '../src/index.ts';
import type { HeisenbenchErrorCode, PrEvent, PrOutput } from '../src/index.ts';
import { CONFIG_FILE } from '../src/config.ts';
import { pick_install } from '../src/pr/tree.ts';
import { temp_dir, write_files } from './helpers.ts';

/*
 * `pr` from the package root and `heisenbench pr`: README "`pr`", on real git repositories and
 * real processes. How the pool starts, stops and ends is formal/PrPool.tla (model 4).
 */

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
/** This package: each test repository links it as `node_modules/heisenbench`, a committed link. */
const PACKAGE = fileURLToPath(new URL('../', import.meta.url));
/** Imported by name, so `affected` sees it as a package (a path outside the repository is blind). */
const BENCH_API = `'heisenbench/bench'`;
/** The package.json of a test repository: it names heisenbench, as `affected` needs. */
const MANIFEST = (more = ''): string =>
	`{ "type": "module",${more} "devDependencies": { "heisenbench": "*" } }\n`;

const lib = (times: number): string => `export function sum(xs: number[]): number {
	let s = 0;
	for (let k = 0; k < ${times}; k++) for (const x of xs) s += x;
	return s;
}
`;

const bench = (name: string): string => `import { bench } from ${BENCH_API};
import { sum } from './src/lib.ts';
bench('${name}', ({ xs }) => sum(xs), { setup: () => ({ xs: [1, 2, 3, 4] }) });
`;

/** Blocks its thread forever once loaded, after writing its pid. */
const HANG = (pids: string): string =>
	`import { writeFileSync } from 'node:fs';\nimport { bench } from ${BENCH_API};\n` +
	`writeFileSync(${JSON.stringify(pids)}, JSON.stringify([process.pid]));\n` +
	`bench('hang', () => 1);\n` +
	`Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);\n`;

const git = (cwd: string, ...args: string[]): string =>
	execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const commit = (dir: string, m: string): void => {
	git(dir, 'add', '-A');
	git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', m);
};

/**
 * A repository with `main` (lib, a, b and d benches) and `feature` checked out on top of it (lib
 * twice as slow, c added, d removed, and `head` files).
 */
function project(head: Record<string, string> = {}, base: Record<string, string> = {}): string {
	const dir = temp_dir('heisenbench-pr-api-');
	write_files(dir, {
		'package.json': MANIFEST(),
		'.gitignore': 'heisenbench-pr/\n',
		[CONFIG_FILE]: `export default { benches: ['*.bench.ts'] };\n`,
		'src/lib.ts': lib(1),
		'a.bench.ts': bench('a sum'),
		'b.bench.ts': bench('b sum'),
		'd.bench.ts': bench('d sum'),
		...base
	});
	mkdirSync(join(dir, 'node_modules'), { recursive: true });
	symlinkSync(PACKAGE, join(dir, 'node_modules', 'heisenbench'), 'dir');
	git(dir, 'init', '-q', '-b', 'main');
	commit(dir, 'base');
	git(dir, 'checkout', '-q', '-b', 'feature');
	git(dir, 'rm', '-q', 'd.bench.ts');
	write_files(dir, { 'src/lib.ts': lib(2), 'c.bench.ts': bench('c sum'), ...head });
	commit(dir, 'head');
	return dir;
}

async function rejects(p: Promise<unknown>, code: HeisenbenchErrorCode): Promise<HeisenbenchError> {
	try {
		await p;
	} catch (e) {
		assert.ok(e instanceof HeisenbenchError, `a HeisenbenchError, got ${String(e)}`);
		assert.equal(e.code, code, e.message);
		return e;
	}
	assert.fail(`expected ${code}, it resolved`);
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	const stat = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], {
		encoding: 'utf8'
	}).stdout.trim();
	return stat !== '' && !stat.startsWith('Z');
}

async function appears(file: string): Promise<void> {
	for (let i = 0; i < 600 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 100));
	assert.ok(existsSync(file), `${file} never appeared`);
	await new Promise((r) => setTimeout(r, 300));
}

/** The temp folders pr writes trees in: none must be left once a call settles. */
const scratch_dirs = (): string[] =>
	readdirSync(tmpdir()).filter(
		(f) => f.startsWith('heisenbench-pr-') && !f.startsWith('heisenbench-pr-api-')
	);

const statuses = (r: PrOutput): string[] => r.files.map((f) => `${f.side} ${f.file} ${f.status}`);

function cli(args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) {
	const r = spawnSync(process.execPath, [CLI, ...args], {
		cwd,
		env,
		encoding: 'utf8',
		timeout: 600_000
	});
	return { code: r.status, out: r.stdout, err: r.stderr };
}

test('pr: counts both sides of a change, a file per side once with its status, and writes the out folder', async () => {
	const dir = project();
	const before = scratch_dirs();
	const steps: string[] = [];
	const r = await pr({
		root: dir,
		base: 'main',
		jobs: 2,
		out: 'heisenbench-pr',
		onEvent: (e: PrEvent) => {
			if (e.type === 'step') steps.push(`${e.step} ${e.status}`);
		}
	});
	assert.equal(r.schema, 'heisenbench-pr/1');
	assert.equal(r.diff?.schema, 'heisenbench-diff/1');
	const main = git(dir, 'rev-parse', 'main').trim();
	assert.deepEqual(
		[r.base.ref, r.base.sha, r.base.merge_base, r.base.tree],
		['main', main, main, 'written']
	);
	assert.deepEqual(r.base.install, { command: null, status: 'skipped', exit_code: null });
	assert.deepEqual(
		[r.head.ref, r.head.sha, r.head.tree, r.head.dirty],
		['HEAD', git(dir, 'rev-parse', 'HEAD').trim(), 'working', false]
	);
	assert.deepEqual(statuses(r), [
		'base a.bench.ts ok',
		'head a.bench.ts ok',
		'base b.bench.ts ok',
		'head b.bench.ts ok',
		'base c.bench.ts missing',
		'head c.bench.ts ok',
		'base d.bench.ts ok',
		'head d.bench.ts missing'
	]);
	assert.deepEqual(r.layers, [{ layer: 'counts', status: 'done' }]);
	assert.deepEqual(
		[r.selection.mode, r.selection.complete, r.selection.run, r.selection.skipped],
		['affected', true, ['a.bench.ts', 'b.bench.ts', 'c.bench.ts', 'd.bench.ts'], []]
	);
	assert.deepEqual(steps, [
		'affected start',
		'affected done',
		'base-tree start',
		'base-tree done',
		'counts start',
		'counts done',
		'merge start',
		'merge done'
	]);
	assert.ok(r.diff !== null);
	assert.ok(
		r.diff.changes.some((c) => c.function === 'sum' && c.delta.self_steps > 0),
		'sum does twice the work on the head'
	);
	assert.deepEqual(r.diff.missing, {
		base: [{ file: 'c.bench.ts', name: 'c sum' }],
		pr: [{ file: 'd.bench.ts', name: 'd sum' }]
	});
	assert.ok(
		r.markdown.startsWith('<!-- heisenbench:section -->\n### Heisenbench: steps per function')
	);
	assert.ok(r.markdown.includes(`Base \`${main.slice(0, 7)}\` (\`main\`)`), r.markdown);
	assert.ok(!r.markdown.includes('Not counted'));
	const out = join(dir, 'heisenbench-pr');
	const result = JSON.parse(readFileSync(join(out, 'result.json'), 'utf8'));
	const { markdown, ...rest } = r;
	assert.deepEqual(result, JSON.parse(JSON.stringify(rest)));
	assert.equal(readFileSync(join(out, 'section.md'), 'utf8'), markdown + '\n');
	for (const side of ['base', 'head']) {
		const report = JSON.parse(readFileSync(join(out, `${side}.json`), 'utf8'));
		assert.equal(report.schema, 'heisenbench-report/1');
	}
	assert.equal(
		JSON.parse(readFileSync(join(out, 'base.json'), 'utf8')).git.sha,
		main,
		"the base report is of the merge base's commit"
	);
	assert.deepEqual(scratch_dirs(), before, 'a tree pr wrote was left behind');
	assert.equal(git(dir, 'worktree', 'list').trim().split('\n').length, 1, 'pr added a worktree');
	assert.equal(git(dir, 'status', '--porcelain'), '', 'pr changed the repository');
});

/** A bench that imports nothing the change touches. */
const ALONE = `import { bench } from ${BENCH_API};
bench('alone', () => [1, 2, 3].length);
`;

test('pr: runs only the bench files the change reaches, and lists the others as unaffected', async () => {
	const dir = project({}, { 'e.bench.ts': ALONE });
	const r = await pr({ root: dir, base: 'main' });
	assert.equal(r.selection.mode, 'affected', r.selection.why);
	assert.deepEqual(r.selection.run, ['a.bench.ts', 'b.bench.ts', 'c.bench.ts', 'd.bench.ts']);
	assert.deepEqual(r.selection.skipped, [
		{
			file: 'e.bench.ts',
			state: 'unaffected',
			reason: 'no change reaches it, and its whole graph was seen'
		}
	]);
	assert.ok(!r.files.some((f) => f.file === 'e.bench.ts'), statuses(r).join('\n'));
	assert.ok(r.markdown.includes('Ran 4 of 5 bench files'), r.markdown);
});

test('pr: a change that reaches no bench file writes no tree, installs nothing, and says so', async () => {
	const marker = join(temp_dir('heisenbench-pr-marker-'), 'installed');
	// the package's entry imports other.ts, and no bench does: affected sees the whole change, and
	// it reaches no bench
	const dir = project(
		{},
		{
			'package.json': MANIFEST(' "name": "p", "exports": "./src/entry.ts",'),
			'src/entry.ts': "export { o } from './other.ts';\n",
			'src/other.ts': 'export const o = 1;\n'
		}
	);
	git(dir, 'checkout', '-q', '-b', 'other-only');
	write_files(dir, { 'src/other.ts': 'export const o = 2;\n' });
	commit(dir, 'other');
	const steps: string[] = [];
	const r = await pr({
		root: dir,
		base: 'feature',
		out: join(temp_dir('heisenbench-pr-outs-'), 'out'),
		pr: { install: `node -e "require('fs').writeFileSync('${marker}', '')"` },
		onEvent: (e) => {
			if (e.type === 'step') steps.push(`${e.step} ${e.status}`);
		}
	});
	assert.deepEqual(
		[r.selection.mode, r.selection.why],
		['affected', 'the others are unaffected: no change reaches it, and its whole graph was seen']
	);
	assert.deepEqual(steps, [
		'affected start',
		'affected done',
		'counts start',
		'counts done',
		'merge start',
		'merge done'
	]);
	assert.equal(r.base.tree, 'none');
	assert.deepEqual(r.base.install, { command: null, status: 'skipped', exit_code: null });
	assert.equal(existsSync(marker), false, 'the install ran');
	assert.deepEqual([r.selection.mode, r.selection.run], ['affected', []]);
	assert.deepEqual(
		r.selection.skipped.map((f) => f.file),
		['a.bench.ts', 'b.bench.ts', 'c.bench.ts']
	);
	assert.deepEqual(r.files, []);
	assert.equal(r.diff, null);
	assert.ok(r.markdown.includes('the change reaches no bench file'), r.markdown);
	assert.ok(r.markdown.includes('Ran 0 of 3 bench files'), r.markdown);
});

test('pr: a head with changes not committed runs every bench file, since affected reads only commits', async () => {
	const dir = project({}, { 'e.bench.ts': ALONE });
	write_files(dir, { 'e.bench.ts': ALONE + '// edited\n' });
	const steps: string[] = [];
	const r = await pr({
		root: dir,
		base: 'main',
		onEvent: (e) => {
			if (e.type === 'step') steps.push(e.step);
		}
	});
	assert.equal(r.head.dirty, true);
	assert.ok(!steps.includes('affected'), steps.join(' '));
	assert.deepEqual(
		[r.selection.mode, r.selection.why],
		['all', 'the working tree has changes not committed, and affected reads only commits']
	);
	assert.ok(r.selection.run.includes('e.bench.ts'));
});

test('pr: when affected fails, every bench file runs, and the result says why', async () => {
	const dir = project({}, { 'e.bench.ts': ALONE });
	const r = await pr({ root: dir, base: 'main', limits: { affected: { timeoutMs: 1 } } });
	assert.equal(r.selection.mode, 'all');
	assert.match(
		r.selection.why,
		/^affected failed: heisenbench affected: stopped at the limit of 1 ms/
	);
	assert.deepEqual(r.selection.run, [
		'a.bench.ts',
		'b.bench.ts',
		'c.bench.ts',
		'd.bench.ts',
		'e.bench.ts'
	]);
	assert.ok(r.files.some((f) => f.file === 'e.bench.ts' && f.status === 'ok'));
});

test('pr: --all runs every bench file without asking affected', async () => {
	const dir = project({}, { 'e.bench.ts': ALONE });
	const steps: string[] = [];
	const r = await pr({
		root: dir,
		base: 'main',
		all: true,
		onEvent: (e) => {
			if (e.type === 'step') steps.push(e.step);
		}
	});
	assert.ok(!steps.includes('affected'), steps.join(' '));
	assert.deepEqual([r.selection.mode, r.selection.why], ['all', 'asked for every one (--all)']);
	assert.equal(r.selection.run.length, 5);
});

test('pr: its own out folder inside the repository does not make the next run dirty', async () => {
	const dir = project();
	// not ignored: only pr's own rule leaves it out of `git status`
	const first = await pr({ root: dir, base: 'main', out: 'pr-out' });
	assert.equal(first.head.dirty, false);
	assert.ok(existsSync(join(dir, 'pr-out', 'result.json')));
	const second = await pr({ root: dir, base: 'main', out: 'pr-out' });
	assert.equal(second.head.dirty, false);
	assert.equal(second.selection.mode, 'affected', second.selection.why);
});

test('heisenbench pr: no git hook runs in a tree it writes, even one set in the global config', () => {
	const dir = project();
	const hooks = temp_dir('heisenbench-pr-hooks-');
	const marker = join(hooks, 'ran');
	writeFileSync(join(hooks, 'post-checkout'), `#!/bin/sh\ntouch '${marker}'\n`);
	chmodSync(join(hooks, 'post-checkout'), 0o755);
	const global = join(hooks, 'gitconfig');
	writeFileSync(global, `[core]\n\thooksPath = ${hooks}\n`);
	const env = { ...process.env, GIT_CONFIG_GLOBAL: global };
	// the hook is live: a checkout outside pr runs it
	execFileSync('git', ['checkout', '-q', 'main'], { cwd: dir, env });
	assert.ok(existsSync(marker), 'the planted hook did not run on a plain checkout');
	execFileSync('git', ['checkout', '-q', 'feature'], { cwd: dir });
	rmSync(marker);
	const r = cli(['pr', '--base', 'main', '--out', join(hooks, 'out')], dir, env);
	assert.equal(r.code, 0, r.err);
	assert.equal(existsSync(marker), false, 'a hook ran in a tree pr wrote');
});

test('heisenbench pr: GIT_DIR and GIT_INDEX_FILE set, as in a git hook, change nothing in the repository or the counts', () => {
	const dir = project();
	const outs = temp_dir('heisenbench-pr-outs-');
	const plain = cli(['pr', '--base', 'main', '--out', join(outs, 'plain')], dir);
	assert.equal(plain.code, 0, plain.err);
	const env = {
		...process.env,
		GIT_DIR: join(dir, '.git'),
		GIT_INDEX_FILE: join(dir, '.git', 'index')
	};
	const hooked = cli(['pr', '--base', 'main', '--out', join(outs, 'hooked')], dir, env);
	assert.equal(hooked.code, 0, hooked.err);
	assert.equal(git(dir, 'symbolic-ref', 'HEAD').trim(), 'refs/heads/feature');
	assert.equal(git(dir, 'status', '--porcelain'), '', 'pr changed the repository');
	for (const f of ['result.json', 'base.json', 'head.json'])
		assert.equal(
			readFileSync(join(outs, 'hooked', f), 'utf8'),
			readFileSync(join(outs, 'plain', f), 'utf8'),
			f
		);
	assert.equal(
		JSON.parse(readFileSync(join(outs, 'hooked', 'base.json'), 'utf8')).git.sha,
		git(dir, 'rev-parse', 'main').trim()
	);
});

test('heisenbench pr: SIGTERM while a file counts leaves no temp folder', async () => {
	const pids = join(temp_dir('heisenbench-pr-pids-'), 'pids.json');
	const dir = project({ 'h.bench.ts': HANG(pids) });
	// a temp folder of its own, so no other run's folders are counted
	const tmp = temp_dir('heisenbench-pr-tmp-');
	const child = spawn(process.execPath, [CLI, 'pr', '--base', 'main', '--out', join(tmp, 'out')], {
		cwd: dir,
		env: { ...process.env, TMPDIR: tmp },
		stdio: 'ignore'
	});
	const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
	await appears(pids);
	assert.ok(
		readdirSync(tmp).some((f) => f.startsWith('heisenbench-pr-')),
		'pr wrote no temp folder'
	);
	child.kill('SIGTERM');
	assert.equal(await exited, 128 + 15);
	assert.deepEqual(
		readdirSync(tmp).filter((f) => f.startsWith('heisenbench-pr-')),
		[]
	);
	for (const pid of JSON.parse(readFileSync(pids, 'utf8')) as number[])
		assert.equal(alive(pid), false);
});

test('pr: without out it writes nothing, even with outDir in the config', async () => {
	const dir = project({
		[CONFIG_FILE]: `export default { benches: ['*.bench.ts'], outDir: 'reports' };\n`
	});
	const r = await pr({ root: dir, base: 'main' });
	assert.equal(r.layers[0]!.status, 'done');
	assert.equal(existsSync(join(dir, 'reports')), false, 'pr wrote into outDir');
	assert.equal(existsSync(join(dir, 'heisenbench-pr')), false);
});

test('heisenbench pr: its default out folder is in the outDir of the config at --root, or in the root, never the current folder', () => {
	const dir = project({
		[CONFIG_FILE]: `export default { benches: ['*.bench.ts'], outDir: 'reports' };\n`
	});
	const elsewhere = temp_dir('heisenbench-pr-cwd-');
	const r = cli(['pr', '--base', 'main', '--root', dir], elsewhere);
	assert.equal(r.code, 0, r.err);
	assert.ok(existsSync(join(dir, 'reports', 'heisenbench-pr', 'result.json')));
	assert.deepEqual(readdirSync(elsewhere), []);

	const plain = project();
	const r2 = cli(['pr', '--base', 'main', '--root', plain], elsewhere);
	assert.equal(r2.code, 0, r2.err);
	assert.ok(existsSync(join(plain, 'heisenbench-pr', 'result.json')));
	assert.deepEqual(readdirSync(elsewhere), []);
});

test('pr: two bench files with a case of the same name are two cases; the one that got slower is the change', async () => {
	const work = (
		name: string,
		times: number
	): string => `export function ${name}(xs: number[]): number {
	let s = 0;
	for (let k = 0; k < ${times}; k++) for (const x of xs) s += x;
	return s;
}
`;
	const small = (fn: string): string => `import { bench } from ${BENCH_API};
import { ${fn} } from './src/${fn}.ts';
bench('small', ({ xs }) => ${fn}(xs), { setup: () => ({ xs: [1, 2, 3, 4] }) });
`;
	const dir = project(
		{ 'src/slow.ts': work('slow', 50) },
		{
			'src/slow.ts': work('slow', 1),
			'src/fast.ts': work('fast', 1),
			'x.bench.ts': small('slow'),
			'y.bench.ts': small('fast')
		}
	);
	const out = join(temp_dir('heisenbench-pr-outs-'), 'out');
	// every file, so both cases called small run on both sides (affected would skip y)
	const r = await pr({ root: dir, base: 'main', out, all: true });
	assert.deepEqual(r.layers, [{ layer: 'counts', status: 'done' }]);
	for (const side of ['base', 'head']) {
		const report = JSON.parse(readFileSync(join(out, `${side}.json`), 'utf8'));
		const smalls = report.cases
			.filter((c: { name: string }) => c.name === 'small')
			.map((c: { file: string }) => c.file)
			.sort();
		assert.deepEqual(smalls, ['x.bench.ts', 'y.bench.ts'], `${side}: both cases called small`);
	}
	assert.ok(r.diff !== null);
	const slow = r.diff.changes.filter((c) => c.function === 'slow');
	assert.ok(
		slow.length > 0 &&
			slow.every((c) => c.case === 'small' && c.file === 'x.bench.ts' && c.delta.self_steps > 0),
		JSON.stringify(
			r.diff.changes.map((c) => [c.file, c.case, c.module, c.function, c.delta.self_steps])
		)
	);
	// the case of the same name in the other file did not change
	assert.ok(!r.diff.changes.some((c) => c.file === 'y.bench.ts'), 'y.bench.ts did not change');
	assert.ok(!r.diff.changes.some((c) => c.function === 'fast'), 'fast did not change');
	assert.ok(r.markdown.includes('slow'), r.markdown);
});

test('heisenbench pr: the same out folder and stdout for jobs 1 and jobs 4, in fresh processes', () => {
	const dir = project();
	// outside the repository: an out folder inside it would make the next run's tree dirty
	const outs = temp_dir('heisenbench-pr-outs-');
	const one = cli(['pr', '--base', 'main', '--jobs', '1', '--out', join(outs, 'one')], dir);
	assert.equal(one.code, 0, one.err);
	const four = cli(['pr', '--base', 'main', '--jobs', '4', '--out', join(outs, 'four')], dir);
	assert.equal(four.code, 0, four.err);
	assert.equal(one.out, four.out);
	for (const f of ['result.json', 'section.md', 'base.json', 'head.json'])
		assert.equal(
			readFileSync(join(outs, 'one', f), 'utf8'),
			readFileSync(join(outs, 'four', f), 'utf8'),
			`${f} differs`
		);
	assert.ok(one.out.includes('heisenbench pr: counting the bench files on both sides'));
	assert.ok(one.out.includes('<!-- heisenbench:section -->'));
});

test('heisenbench pr: a file that does not load on the head is failed there, the rest are counted, and it exits 1', () => {
	const dir = project({ 'b.bench.ts': 'this is not javascript (\n' });
	const r = cli(['pr', '--base', 'main', '--out', 'heisenbench-pr'], dir);
	assert.equal(r.code, 1, r.err);
	const result = JSON.parse(readFileSync(join(dir, 'heisenbench-pr', 'result.json'), 'utf8'));
	const b = result.files.find(
		(f: { side: string; file: string }) => f.side === 'head' && f.file === 'b.bench.ts'
	);
	assert.equal(b.status, 'failed');
	assert.ok(b.error.length > 0);
	assert.ok(!b.error.includes(tmpdir()), `a temp path in the result: ${b.error}`);
	assert.deepEqual(
		result.files.filter((f: { status: string }) => f.status === 'ok').length,
		5,
		'the base a, b and d and the head a and c are counted'
	);
	assert.deepEqual(result.layers, [
		{ layer: 'counts', status: 'partial', reason: 'some bench file was not counted on some side' }
	]);
	assert.ok(r.out.includes('**Not counted** (1 file; the comparison leaves them out):'), r.out);
	assert.ok(r.out.includes('- head `b.bench.ts`: failed'), r.out);
});

test('pr: a file past its own limit is stopped and its process is gone; the other files are counted', async () => {
	const pids = join(temp_dir('heisenbench-pr-pids-'), 'pids.json');
	const dir = project({ 'h.bench.ts': HANG(pids) });
	const r = await pr({ root: dir, base: 'main', jobs: 2, limits: { run: { timeoutMs: 15_000 } } });
	const h = r.files.find((f) => f.file === 'h.bench.ts' && f.side === 'head')!;
	assert.deepEqual(
		[h.status, h.error],
		['stopped', 'stopped at the limit of 15000 ms (limits.run.timeoutMs)']
	);
	assert.equal(r.files.filter((f) => f.status === 'ok').length, 6);
	for (const pid of JSON.parse(readFileSync(pids, 'utf8')) as number[])
		assert.equal(alive(pid), false);
});

test('pr: when the budget runs out, files not started are budget and running ones stopped; it still resolves', async () => {
	const dir = project();
	const r = await pr({ root: dir, base: 'main', jobs: 1, budgetMs: 1 });
	const counted = r.files.filter((f) => f.status !== 'missing');
	assert.ok(
		counted.every((f) => f.status === 'stopped' || f.status === 'budget'),
		statuses(r).join('\n')
	);
	assert.ok(counted.some((f) => f.status === 'budget'));
	assert.equal(r.layers[0]!.status, 'partial');
	assert.ok(r.markdown.includes('budget, not started: the budget ran out first'), r.markdown);
});

test('pr: an abort while a file counts kills its process, rejects with ABORTED, and leaves no tree', async () => {
	const pids = join(temp_dir('heisenbench-pr-pids-'), 'pids.json');
	const dir = project({ 'h.bench.ts': HANG(pids) });
	const before = scratch_dirs();
	const stop = new AbortController();
	const call = pr({ root: dir, base: 'main', signal: stop.signal });
	await appears(pids);
	stop.abort(new Error('enough'));
	const e = await rejects(call, 'ABORTED');
	assert.equal((e.cause as Error).message, 'enough');
	for (const pid of JSON.parse(readFileSync(pids, 'utf8')) as number[])
		assert.equal(alive(pid), false);
	assert.deepEqual(scratch_dirs(), before);
});

test('pr: an abort while the base tree installs kills the install, rejects with ABORTED, and leaves no tree', async () => {
	const pids = join(temp_dir('heisenbench-pr-pids-'), 'pids.json');
	const install =
		`node -e "require('fs').writeFileSync('${pids}', ` +
		`JSON.stringify([process.pid])); setInterval(() => {}, 1000)"`;
	const dir = project();
	const before = scratch_dirs();
	const stop = new AbortController();
	const steps: string[] = [];
	const call = pr({
		root: dir,
		base: 'main',
		pr: { install },
		signal: stop.signal,
		onEvent: (ev) => {
			if (ev.type === 'step') steps.push(`${ev.step} ${ev.status}`);
		}
	});
	await appears(pids);
	stop.abort(new Error('enough'));
	await rejects(call, 'ABORTED');
	for (const pid of JSON.parse(readFileSync(pids, 'utf8')) as number[])
		assert.equal(alive(pid), false);
	assert.deepEqual(scratch_dirs(), before);
	assert.ok(!steps.some((s) => s.startsWith('counts')), steps.join('\n'));
});

test('pr: past limits.pr.timeoutMs it rejects with LIMIT_EXCEEDED, every process gone', async () => {
	const pids = join(temp_dir('heisenbench-pr-pids-'), 'pids.json');
	const dir = project({ 'h.bench.ts': HANG(pids) });
	const e = await rejects(
		pr({ root: dir, base: 'main', limits: { pr: { timeoutMs: 8_000 } } }),
		'LIMIT_EXCEEDED'
	);
	assert.match(
		e.message,
		/stopped at the limit of 8000 ms \(limits\.pr\.timeoutMs in pr options\)/
	);
	if (existsSync(pids))
		for (const pid of JSON.parse(readFileSync(pids, 'utf8')) as number[])
			assert.equal(alive(pid), false);
});

test('pr: a throw from onEvent when the counts start rejects with ABORTED, and no bench file loads', async () => {
	const marker = join(temp_dir('heisenbench-pr-marker-'), 'loaded');
	const dir = project({
		'm.bench.ts':
			`import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, '');\n` +
			bench('m sum')
	});
	const e = await rejects(
		pr({
			root: dir,
			base: 'main',
			onEvent: (ev) => {
				if (ev.type === 'step' && ev.step === 'counts') throw new Error('no');
			}
		}),
		'ABORTED'
	);
	assert.equal((e.cause as Error).message, 'no');
	assert.equal(existsSync(marker), false, 'a bench file loaded after the throw');
});

test('pr: a head that is not the working tree is written from git, and counts as the working tree does', async () => {
	const dir = project();
	const working = await pr({ root: dir, base: 'main', out: 'w' });
	git(dir, 'checkout', '-q', 'main');
	const written = await pr({ root: dir, base: 'main', head: 'feature', out: 'x' });
	assert.equal(written.head.tree, 'written');
	assert.equal(written.head.sha, working.head.sha);
	assert.deepEqual(statuses(written), statuses(working));
	assert.equal(
		readFileSync(join(dir, 'x', 'head.json'), 'utf8'),
		readFileSync(join(dir, 'w', 'head.json'), 'utf8')
	);
	assert.equal(
		readFileSync(join(dir, 'x', 'base.json'), 'utf8'),
		readFileSync(join(dir, 'w', 'base.json'), 'utf8')
	);
});

test('pr: pr.install runs in each tree written from git; a failed install fails that side’s files, never counts them', async () => {
	// the base bench imports a file only the install writes
	const dep = `import './made.js';\n`;
	const install = `node -e "require('fs').writeFileSync('made.js', 'export {};')"`;
	const dir = project({}, { 'a.bench.ts': dep + bench('a sum') });
	const ok = await pr({ root: dir, base: 'main', pr: { install } });
	assert.deepEqual(ok.base.install, { command: install, status: 'done', exit_code: 0 });
	assert.equal(ok.files.find((f) => f.side === 'base' && f.file === 'a.bench.ts')!.status, 'ok');

	const bad = await pr({ root: dir, base: 'main', pr: { install: 'exit 3' } });
	assert.deepEqual(bad.base.install, { command: 'exit 3', status: 'failed', exit_code: 3 });
	const base_files = bad.files.filter((f) => f.side === 'base' && f.status !== 'missing');
	assert.ok(base_files.length > 0);
	for (const f of base_files)
		assert.deepEqual(
			[f.status, f.error],
			['failed', "not run: the base tree's install failed (exit 3, exit 3)"]
		);
});

test('pr: the install is picked by the nearest lockfile, or pr.install, or there is none', () => {
	const dir = temp_dir('heisenbench-pr-lock-');
	write_files(dir, {
		'pnpm-lock.yaml': '',
		'packages/app/package-lock.json': '{}',
		'packages/lib/x.ts': ''
	});
	const app = join(dir, 'packages', 'app');
	assert.deepEqual(pick_install(dir, app, undefined), {
		command: 'npm ci',
		cwd: app,
		where: 'packages/app'
	});
	assert.deepEqual(pick_install(dir, join(dir, 'packages', 'lib'), undefined), {
		command: 'pnpm install --frozen-lockfile --prefer-offline',
		cwd: dir,
		where: ''
	});
	assert.deepEqual(pick_install(dir, app, 'make deps'), {
		command: 'make deps',
		cwd: app,
		where: 'packages/app'
	});
	const bare = temp_dir('heisenbench-pr-lock-');
	assert.equal(pick_install(bare, bare, undefined), null);
});

test('pr: yarn 1 installs with --frozen-lockfile, yarn 2 and later with --immutable, bun with --frozen-lockfile', () => {
	const command = (files: Record<string, string>): string | undefined => {
		const dir = temp_dir('heisenbench-pr-lock-');
		write_files(dir, files);
		return pick_install(dir, dir, undefined)?.command;
	};
	assert.equal(
		command({
			'yarn.lock':
				'# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.\n# yarn lockfile v1\n\n\nleft-pad@^1.3.0:\n  version "1.3.0"\n'
		}),
		'yarn install --frozen-lockfile'
	);
	assert.equal(command({ 'yarn.lock': '' }), 'yarn install --frozen-lockfile');
	assert.equal(
		command({
			'yarn.lock':
				'# This file is generated by running "yarn install"\n\n__metadata:\n  version: 8\n  cacheKey: 10c0\n'
		}),
		'yarn install --immutable'
	);
	assert.equal(command({ 'bun.lock': '{}' }), 'bun install --frozen-lockfile');
	assert.equal(command({ 'bun.lockb': '' }), 'bun install --frozen-lockfile');
});

test('pr: refusals are HeisenbenchErrors with their code', async () => {
	const dir = project();
	await rejects(pr({ root: dir } as never), 'INVALID_OPTIONS');
	await rejects(pr({ root: dir, base: 'nope' }), 'INVALID_OPTIONS');
	await rejects(pr({ root: dir, base: 'main', layers: ['time' as 'counts'] }), 'INVALID_OPTIONS');
	await rejects(pr({ root: dir, base: 'main', maxChars: 100 }), 'INVALID_OPTIONS');
	await rejects(pr({ root: dir, base: 'main', jobs: 0 }), 'INVALID_OPTIONS');
	await rejects(pr({ root: dir, base: 'main', nope: 1 } as never), 'INVALID_OPTIONS');
	await rejects(pr({ root: dir, base: 'main', pr: { install: '' } }), 'INVALID_OPTIONS');
	const e = await rejects(pr({ root: dir, base: 'main', baseDir: dir }), 'INVALID_OPTIONS');
	assert.match(e.message, /--base-dir .* is at [0-9a-f]{12}; the base to count is the merge base/);
	const outside = temp_dir('heisenbench-pr-nogit-');
	await rejects(pr({ root: outside, base: 'main' }), 'INVALID_OPTIONS');
	const bare = project({ [CONFIG_FILE]: 'export default {};\n' });
	const m = await rejects(pr({ root: bare, base: 'main' }), 'INVALID_OPTIONS');
	assert.match(m.message, /which bench files\?/);
	const r = cli(['pr'], dir);
	assert.equal(r.code, 2);
	assert.match(r.err, /pr needs --base/);
});
