import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	lstatSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HeisenbenchError, diff, run } from '../src/index.ts';
import type { HeisenbenchErrorCode, Report, RunEvent } from '../src/index.ts';
import { CONFIG_FILE } from '../src/config.ts';
import { CHANNEL_ENV, CHANNEL_FD, CONFIG_ENV } from '../src/api/channel.ts';
import { start_child } from '../src/api/launch.ts';
import { temp_dir, with_growing_limit, write_files } from './helpers.ts';

/*
 * The programmatic API, `run` and `diff` from the package root: each promise of README "From
 * code", one test each. How the processes end is formal/ProcessShutdown.tla; the tests below are
 * its steps on real processes.
 */

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const INDEX = pathToFileURL(fileURLToPath(new URL('../src/index.ts', import.meta.url))).href;
const BENCH_API = JSON.stringify(
	pathToFileURL(fileURLToPath(new URL('../src/bench.ts', import.meta.url))).href
);
const POSIX = process.platform !== 'win32';

function config(body: string): string {
	return `import { defineConfig } from 'heisenbench/config';\nexport default defineConfig(${body});\n`;
}

const SUM =
	'export function sum(xs: number[]): number { let s = 0; for (const x of xs) s += x; return s; }\n';

/** A bench file with one case per name, each summing `n` numbers. */
function bench_file(names: Record<string, number | string>, from = './sum.ts'): string {
	return (
		`import { bench } from ${BENCH_API};\nimport { sum } from ${JSON.stringify(from)};\n` +
		Object.entries(names)
			.map(
				([name, n]) =>
					`bench(${JSON.stringify(name)}, ({ xs }) => sum(xs), { setup: () => ({ xs: Array.from({ length: ${n} }, (_, i) => i) }) });\n`
			)
			.join('')
	);
}

function cli(args: string[], cwd: string) {
	const r = spawnSync(process.execPath, [CLI, ...args], {
		cwd,
		encoding: 'utf8',
		timeout: 120_000
	});
	return { code: r.status, out: r.stdout, err: r.stderr };
}

/** The error `p` rejects with; fails when it resolves or rejects with something else. */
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

/** Whether a process is still there (a zombie counts as gone: it runs nothing). */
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

/** The pids still alive a moment after (a SIGKILLed process is reaped a moment later). */
async function gone(pids: number[]): Promise<number[]> {
	for (let i = 0; i < 30; i++) {
		const left = pids.filter(alive);
		if (left.length === 0) return [];
		await new Promise((r) => setTimeout(r, 100));
	}
	return pids.filter(alive);
}

/** Wait until `file` exists, or fail. */
async function appears(file: string): Promise<void> {
	for (let i = 0; i < 600 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 100));
	assert.ok(existsSync(file), `${file} never appeared`);
	// written whole: the bench writes it with one writeFileSync
	await new Promise((r) => setTimeout(r, 300));
}

/**
 * A bench file that starts two processes (one in a process group of its own), writes their pids
 * and its own (whole, by a rename), then blocks its thread forever (`block`), or ends.
 */
const STARTS = (pids: string, block: boolean): string =>
	`import { spawn } from 'node:child_process';\nimport { renameSync, writeFileSync } from 'node:fs';\nimport { bench } from ${BENCH_API};\n` +
	`const keep = ['-e', 'setInterval(() => {}, 1000)'];\n` +
	`const a = spawn(process.execPath, keep, { stdio: 'ignore' });\n` +
	`const b = spawn(process.execPath, keep, { stdio: 'ignore', detached: true });\n` +
	`a.unref(); b.unref();\n` +
	// whole or not at all: a limit may kill it at any point
	`writeFileSync(${JSON.stringify(pids + '.part')}, JSON.stringify([process.pid, a.pid, b.pid]));\n` +
	`renameSync(${JSON.stringify(pids + '.part')}, ${JSON.stringify(pids)});\n` +
	`bench('starts two', () => 1);\n` +
	(block ? `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);\n` : '');

test('run: the report is the one the CLI writes, byte for byte, and the object is that file', async () => {
	const dir = temp_dir('heisenbench-api-same-');
	write_files(dir, { 'sum.ts': SUM, 'a.bench.ts': bench_file({ small: 3, big: 40 }) });
	const r = cli(['run', 'a.bench.ts', '--sha', 'fixed', '--out', 'cli.json'], dir);
	assert.equal(r.code, 0, r.err);
	const report = await run({
		root: dir,
		files: [join(dir, 'a.bench.ts')],
		sha: 'fixed',
		out: join(dir, 'api.json')
	});
	const api_text = readFileSync(join(dir, 'api.json'), 'utf8');
	assert.equal(api_text, readFileSync(join(dir, 'cli.json'), 'utf8'));
	assert.deepEqual(report, JSON.parse(api_text));
	assert.deepEqual(
		report.cases.map((c) => [c.name, c.totals.steps > 0]),
		[
			['small', true],
			['big', true]
		]
	);
});

test('run: the caller is never instrumented; the cases count in another process', async () => {
	const dir = temp_dir('heisenbench-api-isolation-');
	const where = join(dir, 'pid.json');
	write_files(dir, {
		'sum.ts': SUM,
		'a.bench.ts':
			`import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(where)}, String(process.pid));\n` +
			bench_file({ a: 5 })
	});
	const before = {
		push: Array.prototype.push,
		random: Math.random,
		now: Date.now,
		set_timeout: globalThis.setTimeout,
		globals: Object.getOwnPropertyNames(globalThis).sort(),
		symbols: Object.getOwnPropertySymbols(globalThis).map(String).sort(),
		env: { ...process.env },
		exec_argv: [...process.execArgv],
		exit_listeners: process.listenerCount('exit')
	};
	const report = await run({ root: dir, files: [join(dir, 'a.bench.ts')], sha: 'f' });
	assert.equal(report.cases.length, 1);
	assert.notEqual(Number(readFileSync(where, 'utf8')), process.pid, 'counted in a child');
	assert.equal(Array.prototype.push, before.push);
	assert.equal(Math.random, before.random);
	assert.equal(Date.now, before.now);
	assert.equal(globalThis.setTimeout, before.set_timeout);
	assert.deepEqual(Object.getOwnPropertyNames(globalThis).sort(), before.globals);
	assert.deepEqual(Object.getOwnPropertySymbols(globalThis).map(String).sort(), before.symbols);
	assert.deepEqual({ ...process.env }, before.env);
	assert.deepEqual(process.execArgv, before.exec_argv);
	assert.equal(process.listenerCount('exit'), before.exit_listeners, 'no listener left behind');
});

test('run: the config is read from root, an inline key replaces its key, and inline paths are from root', async () => {
	const dir = temp_dir('heisenbench-api-config-');
	const at = (n: string): string =>
		`import { bench } from ${BENCH_API};\nimport { sum } from '../sum.ts';\n` +
		`bench(${JSON.stringify(n)}, ({ xs }) => sum(xs), { setup: () => ({ xs: Array.from({ length: __N__ }, (_, i) => i) }) });\n`;
	write_files(dir, {
		'sum.ts': SUM,
		'x/x.bench.ts': at('x'),
		'y/y.bench.ts': at('y'),
		[CONFIG_FILE]: config(`{ benches: ['x/*.bench.ts'], define: { __N__: 4 } }`)
	});
	// from another directory: the config is the root's, not the current directory's
	const from_config = await run({ root: dir, sha: 'f' });
	assert.deepEqual(
		from_config.cases.map((c) => c.name),
		['x']
	);
	const inline = await run({
		root: dir,
		sha: 'f',
		benches: ['y/*.bench.ts'],
		define: { __N__: 40 }
	});
	assert.deepEqual(
		inline.cases.map((c) => c.name),
		['y']
	);
	// define replaced, not merged: 40 numbers summed cost more than 4
	const four = await run({ root: dir, sha: 'f', benches: ['y/*.bench.ts'] });
	assert.ok(inline.cases[0]!.totals.steps > four.cases[0]!.totals.steps);
	// outDir from the options, relative to root
	await run({ root: dir, sha: 'f', outDir: 'reports' });
	assert.ok(existsSync(join(dir, 'reports', 'heisenbench-report.json')));
});

test('run: progress comes as start, file and case events, and output as it was written', async () => {
	const dir = temp_dir('heisenbench-api-events-');
	write_files(dir, {
		'sum.ts': SUM,
		'a.bench.ts': `console.log('hello from a');\n` + bench_file({ one: 3, two: 4 }),
		'b.bench.ts': `import { bench } from ${BENCH_API};\nbench('bad', () => { throw new Error('boom'); });\n`,
		'c.bench.ts': `import './missing.ts';\n`
	});
	const events: RunEvent[] = [];
	const report = await run({
		root: dir,
		files: ['a.bench.ts', 'b.bench.ts', 'c.bench.ts'].map((f) => join(dir, f)),
		sha: 'f',
		onEvent: (e) => events.push(e)
	});
	const kinds = events.filter((e) => e.type !== 'output');
	assert.equal(kinds[0]!.type, 'start');
	assert.deepEqual(
		kinds
			.slice(1)
			.map((e) =>
				e.type === 'file'
					? `file ${e.file} ${e.status}`
					: e.type === 'case'
						? `case ${e.name} ${e.status}`
						: ''
			),
		[
			'file a.bench.ts loaded',
			'file b.bench.ts loaded',
			'file c.bench.ts failed',
			'case one ok',
			'case two ok',
			'case bad failed'
		]
	);
	const one = kinds.find((e) => e.type === 'case' && e.name === 'one');
	assert.equal(one?.type === 'case' && one.steps, report.cases[0]!.totals.steps);
	const out = events
		.filter((e) => e.type === 'output' && e.stream === 'stdout')
		.map((e) => (e.type === 'output' ? e.text : ''))
		.join('');
	assert.match(out, /hello from a/);
	assert.match(out, /ok {7}one/);
});

test(
	'run: abort kills the whole process tree, in every process group, before it rejects with ABORTED',
	{ skip: !POSIX },
	async () => {
		const dir = temp_dir('heisenbench-api-abort-');
		const pids = join(dir, 'pids.json');
		write_files(dir, { 'hang.bench.ts': STARTS(pids, true) });
		const ctl = new AbortController();
		const p = run({ root: dir, files: [join(dir, 'hang.bench.ts')], signal: ctl.signal });
		await appears(pids);
		const started = JSON.parse(readFileSync(pids, 'utf8')) as number[];
		assert.equal(started.length, 3);
		ctl.abort(new Error('enough'));
		const e = await rejects(p, 'ABORTED');
		assert.equal((e.cause as Error).message, 'enough');
		assert.deepEqual(await gone(started), [], 'no process of the call is left');
	}
);

test('run: a signal aborted before the call starts nothing and rejects with ABORTED', async () => {
	const dir = temp_dir('heisenbench-api-preabort-');
	const where = join(dir, 'ran');
	write_files(dir, {
		'a.bench.ts': `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(where)}, '1');\n`
	});
	const events: RunEvent[] = [];
	await rejects(
		run({
			root: dir,
			files: [join(dir, 'a.bench.ts')],
			signal: AbortSignal.abort(),
			onEvent: (e) => events.push(e)
		}),
		'ABORTED'
	);
	assert.equal(existsSync(where), false);
	assert.deepEqual(events, []);
});

test(
	'run: past limits.run.timeoutMs the tree is killed and the call rejects with LIMIT_EXCEEDED',
	{ skip: !POSIX, timeout: 600_000 },
	async () => {
		const dir = temp_dir('heisenbench-api-limit-');
		const pids = join(dir, 'pids.json');
		write_files(dir, { 'hang.bench.ts': STARTS(pids, true) });
		await with_growing_limit(3000, async (ms) => {
			const e = await rejects(
				run({
					root: dir,
					files: [join(dir, 'hang.bench.ts')],
					limits: { run: { timeoutMs: ms } }
				}),
				'LIMIT_EXCEEDED'
			);
			assert.equal(
				e.message,
				`heisenbench run: stopped at the limit of ${ms} ms (limits.run.timeoutMs in run options), with every process it started`
			);
			// stopped before the bench started: nothing of it to look for
			if (!existsSync(pids)) return false;
			assert.deepEqual(await gone(JSON.parse(readFileSync(pids, 'utf8')) as number[]), []);
			return true;
		});
	}
);

test(
	'run: a child that ends normally takes every process it started with it, detached ones too',
	{ skip: !POSIX },
	async () => {
		const dir = temp_dir('heisenbench-api-close-');
		const pids = join(dir, 'pids.json');
		write_files(dir, { 'starts.bench.ts': STARTS(pids, false) });
		const report = await run({ root: dir, files: [join(dir, 'starts.bench.ts')], sha: 'f' });
		assert.deepEqual(
			report.cases.map((c) => c.name),
			['starts two']
		);
		assert.deepEqual(await gone(JSON.parse(readFileSync(pids, 'utf8')) as number[]), []);
	}
);

test(
	'run: a child killed from outside rejects with PROCESS_EXITED, never a report, and its group goes',
	{ skip: !POSIX },
	async () => {
		const dir = temp_dir('heisenbench-api-crash-');
		const pids = join(dir, 'pids.json');
		write_files(dir, {
			'dies.bench.ts':
				`import { spawn } from 'node:child_process';\nimport { writeFileSync } from 'node:fs';\n` +
				`const a = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });\n` +
				`writeFileSync(${JSON.stringify(pids)}, JSON.stringify([a.pid]));\n` +
				`process.kill(process.pid, 'SIGKILL');\n`
		});
		const e = await rejects(
			run({ root: dir, files: [join(dir, 'dies.bench.ts')], out: join(dir, 'r.json') }),
			'PROCESS_EXITED'
		);
		assert.match(e.message, /was killed \(SIGKILL\) before it sent its result/);
		assert.equal(existsSync(join(dir, 'r.json')), false);
		assert.deepEqual(await gone(JSON.parse(readFileSync(pids, 'utf8')) as number[]), []);
	}
);

/** Start a caller script that runs `hang.bench.ts` in `dir` through `run`; it writes `ready` once started. */
function caller(dir: string, after: string) {
	const script = join(dir, 'caller.mjs');
	writeFileSync(
		script,
		`import { run } from ${JSON.stringify(INDEX)};\n` +
			`import { existsSync, readFileSync } from 'node:fs';\n` +
			`run({ root: ${JSON.stringify(dir)}, files: [${JSON.stringify(join(dir, 'hang.bench.ts'))}] }).catch(() => {});\n` +
			`const t = setInterval(() => { if (existsSync(${JSON.stringify(join(dir, 'pids.json'))})) { clearInterval(t); ${after} } }, 100);\n`
	);
	const child = spawn(process.execPath, [script], { stdio: 'ignore' });
	const done = new Promise<void>((r) => child.once('exit', () => r()));
	return { child, done };
}

test("run: when the caller exits, the call's processes go with it", { skip: !POSIX }, async () => {
	const dir = temp_dir('heisenbench-api-caller-exit-');
	const pids = join(dir, 'pids.json');
	write_files(dir, { 'hang.bench.ts': STARTS(pids, true) });
	const { done } = caller(dir, 'setTimeout(() => process.exit(0), 300);');
	await done;
	assert.deepEqual(await gone(JSON.parse(readFileSync(pids, 'utf8')) as number[]), []);
});

test(
	"run: when the caller is killed with no handler run, the call's processes go with it",
	{ skip: !POSIX },
	async () => {
		const dir = temp_dir('heisenbench-api-caller-kill-');
		const pids = join(dir, 'pids.json');
		write_files(dir, { 'hang.bench.ts': STARTS(pids, true) });
		const { child, done } = caller(dir, '');
		await appears(pids);
		child.kill('SIGKILL');
		await done;
		assert.deepEqual(await gone(JSON.parse(readFileSync(pids, 'utf8')) as number[]), []);
	}
);

test('run: an onEvent that throws stops the run, and the call rejects with ABORTED and that error', async () => {
	const dir = temp_dir('heisenbench-api-throws-');
	write_files(dir, { 'sum.ts': SUM, 'a.bench.ts': bench_file({ a: 3 }) });
	const thrown = new Error('my handler broke');
	const e = await rejects(
		run({
			root: dir,
			files: [join(dir, 'a.bench.ts')],
			onEvent: (ev) => {
				if (ev.type === 'start') throw thrown;
			}
		}),
		'ABORTED'
	);
	assert.equal(e.cause, thrown);
});

test('run: every refusal is a HeisenbenchError with its code', async () => {
	const dir = temp_dir('heisenbench-api-errors-');
	write_files(dir, { 'sum.ts': SUM, 'a.bench.ts': bench_file({ a: 3 }) });
	const a = join(dir, 'a.bench.ts');
	await rejects(run({ root: dir, files: [a], nope: 1 } as never), 'INVALID_OPTIONS');
	await rejects(run({ root: dir, files: [join(dir, 'missing.bench.ts')] }), 'INVALID_OPTIONS');
	await rejects(run({ root: dir }), 'INVALID_OPTIONS');
	await rejects(run({ root: dir, files: [a], state: 'old' as never }), 'INVALID_OPTIONS');
	await rejects(
		run({ root: dir, files: [a], limits: { run: { timeoutMs: -1 } } }),
		'INVALID_OPTIONS'
	);
	// an option the child refuses comes back with the CLI's words
	const e = await rejects(run({ root: dir, files: [a], cacheVerify: 2 }), 'INVALID_OPTIONS');
	assert.match(e.message, /^heisenbench run: --cache-verify needs --cache <dir>/);
	// append onto a file that is not a report
	writeFileSync(join(dir, 'not.json'), '{}');
	await rejects(
		run({ root: dir, files: [a], out: join(dir, 'not.json'), append: true }),
		'INVALID_REPORT'
	);
	// a Heisenbench error that is not about the options
	await rejects(run({ root: dir, files: [a], cache: '.cache', sourceFrom: 'HEAD' }), 'FAILED');
	const bad = temp_dir('heisenbench-api-badconfig-');
	write_files(bad, {
		[CONFIG_FILE]: config(`{ nope: 1 }`),
		'sum.ts': SUM,
		'a.bench.ts': bench_file({ a: 3 })
	});
	await rejects(run({ root: bad, files: [join(bad, 'a.bench.ts')] }), 'INVALID_CONFIG');
});

test(
	"run with isolate: each file in a process of its own; a file past its limit is a load error and a 'stopped' event",
	{ skip: !POSIX, timeout: 600_000 },
	async () => {
		const dir = temp_dir('heisenbench-api-isolate-');
		const pids = join(dir, 'pids.json');
		write_files(dir, {
			'sum.ts': SUM,
			'a.bench.ts': bench_file({ a: 3 }),
			'b.bench.ts': STARTS(pids, true),
			'c.bench.ts': bench_file({ c: 4 })
		});
		await with_growing_limit(3000, async (ms) => {
			const stopped = `stopped at the limit of ${ms} ms (limits.run.timeoutMs)`;
			const events: RunEvent[] = [];
			const call = run({
				root: dir,
				benches: ['*.bench.ts'],
				isolate: 'file',
				limits: { run: { timeoutMs: ms } },
				sha: 'f',
				onEvent: (e) => events.push(e)
			});
			// every file ran past the limit (each has it from its own start): none wrote a report
			const report = await call.catch((e: unknown) => {
				assert.ok(e instanceof HeisenbenchError && e.code === 'LIMIT_EXCEEDED', String(e));
				return null;
			});
			assert.deepEqual(
				events.filter((e) => e.type === 'file' && e.file === 'b.bench.ts'),
				[{ type: 'file', file: 'b.bench.ts', status: 'stopped', error: stopped }]
			);
			assert.deepEqual(
				readdirSync(dir).filter((f) => f.startsWith('.heisenbench-isolate-')),
				[]
			);
			const started = existsSync(pids);
			if (started) {
				assert.deepEqual(await gone(JSON.parse(readFileSync(pids, 'utf8')) as number[]), []);
				rmSync(pids);
			}
			// a and c stopped too, or b before it started: the next limit is longer
			if (report === null || report.load_errors!.length !== 1 || !started) return false;
			assert.deepEqual(
				report.cases.map((c) => c.name),
				['a', 'c']
			);
			assert.deepEqual(report.load_errors, [{ file: 'b.bench.ts', error: stopped }]);
			return true;
		});
	}
);

test('diff: the findings, every section and the markdown are what the CLI writes', async () => {
	const dir = temp_dir('heisenbench-api-diff-');
	write_files(dir, { 'sum.ts': SUM, 'a.bench.ts': bench_file({ small: 3, grows: 10 }) });
	assert.equal(cli(['run', 'a.bench.ts', '--sha', 'base', '--out', 'base.json'], dir).code, 0);
	write_files(dir, { 'a.bench.ts': bench_file({ small: 3, grows: 400 }) });
	assert.equal(cli(['run', 'a.bench.ts', '--sha', 'pr', '--out', 'pr.json'], dir).code, 0);
	const r = cli(['diff', 'base.json', 'pr.json', '--out', 's.md', '--json', 'd.json'], dir);
	assert.equal(r.code, 0, r.err);
	const read = (f: string): Report => JSON.parse(readFileSync(join(dir, f), 'utf8')) as Report;
	const d = await diff(read('base.json'), read('pr.json'));
	assert.ok(d.findings.length > 0, 'the growth is a finding');
	assert.equal(d.markdown + '\n', readFileSync(join(dir, 's.md'), 'utf8'));
	const { markdown: _, ...rest } = d;
	assert.equal(JSON.stringify(rest, null, '\t') + '\n', readFileSync(join(dir, 'd.json'), 'utf8'));
	// and it printed nothing of its own: the CLI's section only on stdout when no --out is given
	assert.equal(cli(['diff', 'base.json', 'pr.json'], dir).out, d.markdown + '\n');
});

test('diff: a report that is not one is INVALID_REPORT, and the caller object is left as it was', async () => {
	const dir = temp_dir('heisenbench-api-diff-bad-');
	write_files(dir, { 'sum.ts': SUM, 'a.bench.ts': bench_file({ a: 3 }) });
	const good = await run({ root: dir, files: [join(dir, 'a.bench.ts')], sha: 'f' });
	const copy = JSON.stringify(good);
	await rejects(diff(good, {} as Report), 'INVALID_REPORT');
	await rejects(diff(good, good, { nope: 1 } as never), 'INVALID_OPTIONS');
	await rejects(diff(good, good, { signal: AbortSignal.abort() }), 'ABORTED');
	assert.equal(JSON.stringify(good), copy);
});

test('run: a bench that exits before its report is written rejects with PROCESS_EXITED, never with the report already at out', async () => {
	const dir = temp_dir('heisenbench-api-early-exit-');
	write_files(dir, {
		'sum.ts': SUM,
		'a.bench.ts': bench_file({ a: 3 }),
		'exit.bench.ts': `import { bench } from ${BENCH_API};\nbench('never counted', () => 1);\nprocess.exit(0);\n`
	});
	const out = join(dir, 'r.json');
	await run({ root: dir, files: [join(dir, 'a.bench.ts')], sha: 'OLD', out });
	const before = readFileSync(out, 'utf8');
	const e = await rejects(
		run({ root: dir, files: [join(dir, 'exit.bench.ts')], sha: 'NEW', out }),
		'PROCESS_EXITED'
	);
	assert.match(e.message, /exited with 0 before it sent its result/);
	assert.equal(readFileSync(out, 'utf8'), before, 'the old report is left as it was');
	// with no out: the same error, never FAILED
	await rejects(
		run({ root: dir, files: [join(dir, 'exit.bench.ts')], sha: 'NEW' }),
		'PROCESS_EXITED'
	);
});

test(
	'run: a process a bench starts from an exit listener of its own is killed before the call settles',
	{ skip: !POSIX },
	async () => {
		const dir = temp_dir('heisenbench-api-late-exit-');
		const pids = join(dir, 'pids.json');
		write_files(dir, {
			'late.bench.ts':
				`import { spawn } from 'node:child_process';\nimport { writeFileSync } from 'node:fs';\nimport { bench } from ${BENCH_API};\n` +
				`process.on('exit', () => {\n` +
				`\tconst c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });\n` +
				`\twriteFileSync(${JSON.stringify(pids)}, JSON.stringify([c.pid]));\n` +
				`});\n` +
				`bench('one', () => 1);\n`
		});
		const report = await run({ root: dir, files: [join(dir, 'late.bench.ts')], sha: 'f' });
		assert.deepEqual(
			report.cases.map((c) => c.name),
			['one']
		);
		const started = JSON.parse(readFileSync(pids, 'utf8')) as number[];
		const left = started.filter(alive);
		for (const p of left) process.kill(p, 'SIGKILL');
		assert.deepEqual(left, [], 'the process the exit listener started is gone when run settles');
	}
);

test(
	'run with isolate: an onEvent that throws on the last events rejects with ABORTED and that error',
	{ skip: !POSIX },
	async () => {
		const dir = temp_dir('heisenbench-api-isolate-throws-');
		write_files(dir, {
			'sum.ts': SUM,
			'a.bench.ts': bench_file({ a: 3 }),
			'z.bench.ts': `process.kill(process.pid, 'SIGKILL');\n`
		});
		const files = [join(dir, 'a.bench.ts'), join(dir, 'z.bench.ts')];
		// the `stopped` event of the last file: no report is written after it
		const stopped = new Error('stopped broke');
		const e1 = await rejects(
			run({
				root: dir,
				files,
				isolate: 'file',
				sha: 'f',
				out: join(dir, 'stopped.json'),
				onEvent: (e) => {
					if (e.type === 'file' && e.status === 'stopped') throw stopped;
				}
			}),
			'ABORTED'
		);
		assert.equal(e1.cause, stopped);
		assert.equal(existsSync(join(dir, 'stopped.json')), false, 'nothing written after the abort');
		// the `wrote ...` line, the last event of all
		const wrote = new Error('wrote broke');
		const e2 = await rejects(
			run({
				root: dir,
				files: [files[0]!],
				isolate: 'file',
				sha: 'f',
				out: join(dir, 'r.json'),
				onEvent: (e) => {
					if (e.type === 'output' && e.text.startsWith('wrote ')) throw wrote;
				}
			}),
			'ABORTED'
		);
		assert.equal(e2.cause, wrote);
	}
);

test('run: a line on the channel that is not a message rejects with FAILED; the caller never throws', async () => {
	const dir = temp_dir('heisenbench-api-bad-line-');
	write_files(dir, {
		'sum.ts': SUM,
		'a.bench.ts':
			`import { writeSync } from 'node:fs';\nwriteSync(${CHANNEL_FD}, 'not a message\\n');\n` +
			bench_file({ a: 3 })
	});
	const e = await rejects(run({ root: dir, files: [join(dir, 'a.bench.ts')], sha: 'f' }), 'FAILED');
	assert.match(e.message, /not a message on its channel/);
});

/** A bench file that writes a line on fd 3, as a bench of its own may; no case. */
const FD3 = `import { writeSync } from 'node:fs';\nwriteSync(3, 'junk\\n');\n`;

test('heisenbench run: a bench that writes on fd 3 writes on the channel: told as FAILED, exit 1, with and without isolate', async () => {
	for (const isolate of [false, true]) {
		const dir = temp_dir('heisenbench-cli-fd3-');
		write_files(dir, {
			'sum.ts': SUM,
			'a.bench.ts': bench_file({ a: 3 }),
			'fd3.bench.ts': FD3,
			...(isolate && { [CONFIG_FILE]: config(`{ isolate: 'file' }`) })
		});
		const r = cli(['run', 'a.bench.ts', 'fd3.bench.ts', '--sha', 'f', '--out', 'r.json'], dir);
		assert.equal(r.code, 1, `isolate ${isolate}: ${r.err}`);
		assert.match(
			r.err,
			/heisenbench run: its process wrote something that is not a message on its channel \(fd 3\): "junk"/,
			`isolate ${isolate}`
		);
	}
});

test('run: a bench that writes on fd 3 writes on the channel and rejects with FAILED, with and without isolate', async () => {
	for (const isolate of [false, true]) {
		const dir = temp_dir('heisenbench-api-fd3-');
		write_files(dir, { 'sum.ts': SUM, 'a.bench.ts': bench_file({ a: 3 }), 'fd3.bench.ts': FD3 });
		const e = await rejects(
			run({
				root: dir,
				files: ['a.bench.ts', 'fd3.bench.ts'],
				sha: 'f',
				...(isolate && { isolate: 'file' as const })
			}),
			'FAILED'
		);
		assert.match(
			e.message,
			/heisenbench run: its process wrote something that is not a message on its channel \(fd 3\): "junk"/,
			`isolate ${isolate}`
		);
	}
});

/** A bench file with one case, `c`, that writes a line on fd 3 when it loads. */
const FD3_CASE = FD3 + bench_file({ c: 3 });

/** The report at `file`: its case names and its load errors. */
function on_disk(file: string): { cases: string[]; load_errors: Report['load_errors'] } {
	const r = JSON.parse(readFileSync(file, 'utf8')) as Report;
	return { cases: r.cases.map((c) => c.name), load_errors: r.load_errors };
}

const FD3_LOAD_ERROR = {
	file: 'fd3.bench.ts',
	error: `its process wrote something that is not a message on its channel (fd ${CHANNEL_FD}): "junk"`
};

test('heisenbench run without isolate: after a line on fd 3, out is left as it was before the run, never a report that looks clean', async () => {
	const dir = temp_dir('heisenbench-cli-fd3-whole-disk-');
	write_files(dir, { 'sum.ts': SUM, 'a.bench.ts': bench_file({ a: 3 }), 'fd3.bench.ts': FD3_CASE });
	// no report there before: none after
	const r1 = cli(['run', 'a.bench.ts', 'fd3.bench.ts', '--sha', 'f', '--out', 'r.json'], dir);
	assert.equal(r1.code, 1, r1.err);
	assert.match(r1.err, /heisenbench run: its process wrote something that is not a message/);
	assert.match(r1.err, /heisenbench run: r\.json is left as it was before this run/);
	assert.equal(existsSync(join(dir, 'r.json')), false);
	// a report there before, appended to: the same bytes after
	assert.equal(cli(['run', 'a.bench.ts', '--sha', 'f', '--out', 'r.json'], dir).code, 0);
	const before = readFileSync(join(dir, 'r.json'), 'utf8');
	const r2 = cli(['run', 'fd3.bench.ts', '--sha', 'f', '--out', 'r.json', '--append'], dir);
	assert.equal(r2.code, 1, r2.err);
	assert.match(r2.err, /heisenbench run: r\.json is left as it was before this run/);
	assert.equal(readFileSync(join(dir, 'r.json'), 'utf8'), before);
});

test(
	'heisenbench run without isolate: after a line on fd 3, an out that is not a regular file is left as it was, and the channel error is what is told',
	{ skip: !POSIX },
	async () => {
		const dir = temp_dir('heisenbench-cli-fd3-odd-out-');
		write_files(dir, {
			'sum.ts': SUM,
			'a.bench.ts': bench_file({ a: 3 }),
			'fd3.bench.ts': FD3_CASE
		});
		symlinkSync('missing.json', join(dir, 'dangling.json'));
		const outs = ['dangling.json'];
		// as root, the code this guards against would unlink /dev/null
		symlinkSync('/dev/null', join(dir, 'null-link.json'));
		if (process.getuid?.() !== 0) outs.push('/dev/null', 'null-link.json');
		for (const out of outs) {
			const r = cli(['run', 'a.bench.ts', 'fd3.bench.ts', '--sha', 'f', '--out', out], dir);
			assert.equal(r.code, 1, `${out}: ${r.err}`);
			assert.match(
				r.err,
				/heisenbench run: its process wrote something that is not a message/,
				out
			);
			assert.doesNotMatch(r.err, /EACCES|EISDIR|ERR_FS|EPERM/, out);
		}
		assert.ok(lstatSync(join(dir, 'dangling.json')).isSymbolicLink(), 'the link is still a link');
		assert.equal(readlinkSync(join(dir, 'dangling.json')), 'missing.json');
		assert.equal(existsSync(join(dir, 'missing.json')), false, 'nothing made where it points');
		assert.ok(statSync('/dev/null').isCharacterDevice(), '/dev/null is still there');
		assert.equal(readlinkSync(join(dir, 'null-link.json')), '/dev/null');
		// a link to a report, appended to: the link stays, and the report it names is as it was
		assert.equal(cli(['run', 'a.bench.ts', '--sha', 'f', '--out', 'real.json'], dir).code, 0);
		symlinkSync('real.json', join(dir, 'link.json'));
		const before = readFileSync(join(dir, 'real.json'), 'utf8');
		const r = cli(['run', 'fd3.bench.ts', '--sha', 'f', '--out', 'link.json', '--append'], dir);
		assert.equal(r.code, 1, r.err);
		assert.ok(lstatSync(join(dir, 'link.json')).isSymbolicLink());
		assert.equal(readFileSync(join(dir, 'real.json'), 'utf8'), before);
	}
);

/** No read access to a file in a folder it can write: POSIX, and not root, who can read it anyway. */
const UNREADABLE = POSIX && process.getuid?.() !== 0;

test(
	'run without isolate: an out it cannot read is written over by a clean run, as before out was kept',
	{ skip: !UNREADABLE },
	async () => {
		const dir = temp_dir('heisenbench-unreadable-out-');
		write_files(dir, { 'sum.ts': SUM, 'a.bench.ts': bench_file({ a: 3 }) });
		writeFileSync(join(dir, 'locked.json'), 'old\n');
		chmodSync(join(dir, 'locked.json'), 0o000);
		const r = cli(['run', 'a.bench.ts', '--sha', 'f', '--out', 'locked.json'], dir);
		assert.equal(r.code, 0, r.err);
		assert.doesNotMatch(r.err, /EACCES|could not be kept/);
		assert.deepEqual(on_disk(join(dir, 'locked.json')).cases, ['a']);
		writeFileSync(join(dir, 'api.json'), 'old\n');
		chmodSync(join(dir, 'api.json'), 0o000);
		const report = await run({ root: dir, files: ['a.bench.ts'], sha: 'f', out: 'api.json' });
		assert.deepEqual(
			report.cases.map((c) => c.name),
			['a']
		);
		assert.deepEqual(on_disk(join(dir, 'api.json')).cases, ['a']);
	}
);

test(
	'heisenbench run without isolate: after a line on fd 3, an out it could not keep is never left as a report that looks clean, and nothing it did not write is removed',
	{ skip: !UNREADABLE },
	async () => {
		const dir = temp_dir('heisenbench-unreadable-out-fd3-');
		write_files(dir, {
			'sum.ts': SUM,
			'a.bench.ts': bench_file({ a: 3 }),
			'fd3.bench.ts': FD3_CASE,
			// writes on the channel, then dies before any report is written
			'fd3-dies.bench.ts': FD3 + `process.kill(process.pid, 'SIGKILL');\n`
		});
		const locked = join(dir, 'locked.json');
		// takes out away, writes on the channel, then dies before any report is written
		writeFileSync(
			join(dir, 'fd3-takes.bench.ts'),
			`import { unlinkSync } from 'node:fs';\nunlinkSync(${JSON.stringify(locked)});\n` +
				FD3 +
				`process.kill(process.pid, 'SIGKILL');\n`
		);
		writeFileSync(locked, 'old\n');
		chmodSync(locked, 0o000);
		// the child wrote its report over out: that report is taken away, and stderr says why
		const r1 = cli(
			['run', 'a.bench.ts', 'fd3.bench.ts', '--sha', 'f', '--out', 'locked.json'],
			dir
		);
		assert.equal(r1.code, 1, r1.err);
		assert.match(r1.err, /heisenbench run: its process wrote something that is not a message/);
		assert.match(r1.err, /heisenbench run: locked\.json could not be kept before this run/);
		assert.doesNotMatch(r1.err, /EACCES|is left as it was/);
		assert.equal(existsSync(locked), false, 'no report that looks clean at out');
		// with --measure the child writes out twice, and the second file can get the inode the
		// first rename freed (ext4, XFS): a report that looks clean is still never left
		for (const layer of ['bytes', 'leaks', 'bytes', 'leaks']) {
			writeFileSync(locked, 'old\n');
			chmodSync(locked, 0o000);
			const r = cli(
				[
					'run',
					'a.bench.ts',
					'fd3.bench.ts',
					'--sha',
					'f',
					'--measure',
					layer,
					'--out',
					'locked.json'
				],
				dir
			);
			assert.equal(r.code, 1, `${layer}: ${r.err}`);
			assert.match(r.err, /heisenbench run: locked\.json could not be kept before this run/, layer);
			assert.equal(existsSync(locked), false, `${layer}: no report that looks clean at out`);
		}
		// out is gone when the run looks: nothing is said to be removed, nor left as it was
		writeFileSync(locked, 'old\n');
		chmodSync(locked, 0o000);
		const r4 = cli(['run', 'fd3-takes.bench.ts', '--sha', 'f', '--out', 'locked.json'], dir);
		assert.notEqual(r4.code, 0, r4.err);
		assert.match(r4.err, /heisenbench run: locked\.json could not be kept before this run/);
		assert.doesNotMatch(r4.err, /is removed|is left as it was/);
		assert.equal(existsSync(locked), false);
		// the child wrote nothing: out is the same file it was, never removed
		writeFileSync(locked, 'old\n');
		chmodSync(locked, 0o000);
		const ino = statSync(locked).ino;
		const r2 = cli(['run', 'fd3-dies.bench.ts', '--sha', 'f', '--out', 'locked.json'], dir);
		assert.notEqual(r2.code, 0, r2.err);
		assert.match(r2.err, /heisenbench run: its process wrote something that is not a message/);
		assert.doesNotMatch(r2.err, /EACCES/);
		assert.equal(statSync(locked).ino, ino, 'out is the file it was');
		assert.equal(statSync(locked).mode & 0o777, 0);
		// the same through a link to it: the file it names is the file it was
		symlinkSync('locked.json', join(dir, 'link.json'));
		const r3 = cli(['run', 'fd3-dies.bench.ts', '--sha', 'f', '--out', 'link.json'], dir);
		assert.notEqual(r3.code, 0, r3.err);
		assert.doesNotMatch(r3.err, /EACCES/);
		assert.ok(lstatSync(join(dir, 'link.json')).isSymbolicLink());
		assert.equal(statSync(locked).ino, ino, 'the file the link names is the file it was');
		// the API: FAILED, and the report the child wrote is not left at out
		rmSync(locked);
		writeFileSync(locked, 'old\n');
		chmodSync(locked, 0o000);
		await rejects(
			run({ root: dir, files: ['a.bench.ts', 'fd3.bench.ts'], sha: 'f', out: 'locked.json' }),
			'FAILED'
		);
		assert.equal(existsSync(locked), false, 'no report that looks clean at out');
	}
);

test('run without isolate: after a line on fd 3 it rejects with FAILED and out is left as it was before the call', async () => {
	const dir = temp_dir('heisenbench-api-fd3-whole-disk-');
	write_files(dir, {
		'sum.ts': SUM,
		'a.bench.ts': bench_file({ a: 3 }),
		'fd3.bench.ts': FD3_CASE,
		'old.json': 'not touched\n'
	});
	await rejects(
		run({ root: dir, files: ['a.bench.ts', 'fd3.bench.ts'], sha: 'f', out: 'r.json' }),
		'FAILED'
	);
	assert.equal(existsSync(join(dir, 'r.json')), false);
	// out held something before (not a report): the same bytes after
	await rejects(
		run({ root: dir, files: ['a.bench.ts', 'fd3.bench.ts'], sha: 'f', out: 'old.json' }),
		'FAILED'
	);
	assert.equal(readFileSync(join(dir, 'old.json'), 'utf8'), 'not touched\n');
});

test('heisenbench run with isolate: a file that writes on fd 3 is a load error, and the files before and after it are kept', async () => {
	const dir = temp_dir('heisenbench-cli-fd3-isolate-disk-');
	write_files(dir, {
		'sum.ts': SUM,
		'a.bench.ts': bench_file({ a: 3 }),
		'fd3.bench.ts': FD3_CASE,
		'b.bench.ts': bench_file({ b: 3 }),
		[CONFIG_FILE]: config(`{ isolate: 'file' }`)
	});
	// first: nothing written before it; in the middle: the report before it is put back, whatever
	// out is called (the copy kept of it must never be the report itself)
	const first = ['fd3.bench.ts', 'a.bench.ts', 'b.bench.ts'];
	const middle = ['a.bench.ts', 'fd3.bench.ts', 'b.bench.ts'];
	for (const [order, out] of [
		[first, 'r.json'],
		[middle, 'r.json'],
		[middle, 'before.json'],
		[middle, 'after.json'],
		[middle, 'report.json']
	] as const) {
		const r = cli(['run', ...order, '--sha', 'f', '--out', out], dir);
		assert.equal(r.code, 1, r.err);
		assert.match(r.err, /heisenbench run: its process wrote something that is not a message/);
		assert.deepEqual(
			on_disk(join(dir, out)),
			{ cases: ['a', 'b'], load_errors: [FD3_LOAD_ERROR] },
			`${order.join(' ')} --out ${out}`
		);
	}
});

test('run with isolate: a file that writes on fd 3 rejects with FAILED, its out keeps the other files and names it as a load error', async () => {
	const dir = temp_dir('heisenbench-api-fd3-isolate-disk-');
	write_files(dir, {
		'sum.ts': SUM,
		'a.bench.ts': bench_file({ a: 3 }),
		'fd3.bench.ts': FD3_CASE,
		'b.bench.ts': bench_file({ b: 3 })
	});
	const files: string[] = [];
	const e = await rejects(
		run({
			root: dir,
			files: ['a.bench.ts', 'fd3.bench.ts', 'b.bench.ts'],
			sha: 'f',
			isolate: 'file',
			out: 'r.json',
			onEvent: (ev) => {
				if (ev.type === 'file') files.push(`${ev.file} ${ev.status}`);
			}
		}),
		'FAILED'
	);
	assert.match(e.message, /not a message on its channel \(fd 3\): "junk"/);
	assert.deepEqual(files, ['a.bench.ts loaded', 'fd3.bench.ts stopped', 'b.bench.ts loaded']);
	assert.deepEqual(on_disk(join(dir, 'r.json')), {
		cases: ['a', 'b'],
		load_errors: [FD3_LOAD_ERROR]
	});
	// the only file: no report at all, and still FAILED
	const only = await rejects(
		run({ root: dir, files: ['fd3.bench.ts'], sha: 'f', isolate: 'file', out: 'only.json' }),
		'FAILED'
	);
	assert.match(only.message, /not a message on its channel \(fd 3\): "junk"/);
	assert.equal(existsSync(join(dir, 'only.json')), false);
});

test('heisenbench run: a line on the channel that is not a message is told and fails the command, with and without isolate', async () => {
	for (const isolate of [false, true]) {
		const dir = temp_dir('heisenbench-cli-bad-line-');
		write_files(dir, {
			'sum.ts': SUM,
			'a.bench.ts':
				`import { writeSync } from 'node:fs';\nwriteSync(${CHANNEL_FD}, 'not a message\\n');\n` +
				bench_file({ a: 3 }),
			...(isolate && { [CONFIG_FILE]: config(`{ isolate: 'file' }`) })
		});
		const r = cli(['run', 'a.bench.ts', '--sha', 'f', '--out', 'r.json'], dir);
		assert.equal(r.code, 1, `isolate ${isolate}: ${r.err}`);
		assert.match(r.err, /not a message on its channel/, `isolate ${isolate}`);
	}
});

test(
	'run: a bench that emits exit by hand is not ended by it, and a process it starts after still goes when the call settles',
	{ skip: !POSIX },
	async () => {
		const dir = temp_dir('heisenbench-api-hand-exit-');
		const pids = join(dir, 'pids.json');
		write_files(dir, {
			'hand.bench.ts':
				`import { spawn } from 'node:child_process';\nimport { writeFileSync } from 'node:fs';\nimport { bench } from ${BENCH_API};\n` +
				`process.emit('exit', 0);\n` +
				`const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });\n` +
				`c.unref();\n` +
				`writeFileSync(${JSON.stringify(pids)}, JSON.stringify([c.pid]));\n` +
				`bench('one', () => 1);\n`
		});
		let report: Report | undefined;
		let error: unknown;
		try {
			report = await run({ root: dir, files: [join(dir, 'hand.bench.ts')], sha: 'f' });
		} catch (e) {
			error = e;
		}
		const started = JSON.parse(readFileSync(pids, 'utf8')) as number[];
		const left = started.filter(alive);
		for (const p of left) process.kill(p, 'SIGKILL');
		assert.equal(error, undefined, `the run worked: ${String(error)}`);
		assert.deepEqual(
			report!.cases.map((c) => c.name),
			['one']
		);
		assert.deepEqual(left, [], 'the process started after the hand-made exit is gone');
	}
);

test(
	'run: a bench that emits exit by hand inside a real exit listener does not end the child before the listeners after it',
	{ skip: !POSIX },
	async () => {
		const dir = temp_dir('heisenbench-api-nested-exit-');
		const pids = join(dir, 'pids.json');
		write_files(dir, {
			'nested.bench.ts':
				`import { spawn } from 'node:child_process';\nimport { writeFileSync } from 'node:fs';\nimport { bench } from ${BENCH_API};\n` +
				`let inside = false;\n` +
				`process.on('exit', () => {\n\tif (inside) return;\n\tinside = true;\n\tprocess.emit('exit', 0);\n});\n` +
				// called twice: by the hand-made emit, then by the real one after it returned
				`let calls = 0;\n` +
				`process.on('exit', () => {\n` +
				`\tif (++calls < 2) return;\n` +
				`\tconst c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });\n` +
				`\twriteFileSync(${JSON.stringify(pids)}, JSON.stringify([c.pid]));\n` +
				`});\n` +
				`bench('one', () => 1);\n`
		});
		const report = await run({ root: dir, files: [join(dir, 'nested.bench.ts')], sha: 'f' });
		assert.deepEqual(
			report.cases.map((c) => c.name),
			['one']
		);
		const started = JSON.parse(readFileSync(pids, 'utf8')) as number[];
		const left = started.filter(alive);
		for (const p of left) process.kill(p, 'SIGKILL');
		assert.deepEqual(left, [], 'the process the later exit listener started is gone');
	}
);

test('heisenbench diff: a line on the channel that is not a message is told and fails the command', async () => {
	const dir = temp_dir('heisenbench-cli-diff-bad-line-');
	write_files(dir, { 'sum.ts': SUM, 'a.bench.ts': bench_file({ a: 3 }) });
	assert.equal(cli(['run', 'a.bench.ts', '--sha', 'base', '--out', 'base.json'], dir).code, 0);
	assert.equal(cli(['run', 'a.bench.ts', '--sha', 'pr', '--out', 'pr.json'], dir).code, 0);
	// preloaded in the command and in its child: only the child has the channel open
	write_files(dir, {
		'junk.mjs': `import { writeSync } from 'node:fs';\ntry { writeSync(${CHANNEL_FD}, 'not a message\\n'); } catch {}\n`
	});
	const r = spawnSync(process.execPath, [CLI, 'diff', 'base.json', 'pr.json'], {
		cwd: dir,
		encoding: 'utf8',
		timeout: 120_000,
		env: { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(join(dir, 'junk.mjs')).href}` }
	});
	assert.equal(r.status, 1, r.stderr);
	assert.match(r.stderr, /heisenbench diff: .*not a message on its channel/);
});

test(
	'run: an exit listener that starts a process and then calls process.exit takes that process with it',
	{ skip: !POSIX },
	async () => {
		const dir = temp_dir('heisenbench-api-exit-in-exit-');
		const pids = join(dir, 'pids.json');
		write_files(dir, {
			'again.bench.ts':
				`import { spawn } from 'node:child_process';\nimport { writeFileSync } from 'node:fs';\nimport { bench } from ${BENCH_API};\n` +
				`process.on('exit', () => {\n` +
				`\tconst c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });\n` +
				`\twriteFileSync(${JSON.stringify(pids)}, JSON.stringify([c.pid]));\n` +
				`\tprocess.exit(0);\n` +
				`});\n` +
				`bench('one', () => 1);\n`
		});
		const report = await run({ root: dir, files: [join(dir, 'again.bench.ts')], sha: 'f' });
		assert.deepEqual(
			report.cases.map((c) => c.name),
			['one']
		);
		const started = JSON.parse(readFileSync(pids, 'utf8')) as number[];
		const left = started.filter(alive);
		for (const p of left) process.kill(p, 'SIGKILL');
		assert.deepEqual(left, [], 'the process the exit listener started is gone when run settles');
	}
);

test('run: files and out are relative to root, not to the current directory', async () => {
	const dir = temp_dir('heisenbench-api-paths-');
	write_files(dir, { 'sum.ts': SUM, 'a.bench.ts': bench_file({ a: 3 }) });
	assert.notEqual(process.cwd(), dir);
	const report = await run({ root: dir, files: ['a.bench.ts'], out: 'r.json', sha: 'f' });
	assert.deepEqual(
		report.cases.map((c) => c.name),
		['a']
	);
	assert.deepEqual(JSON.parse(readFileSync(join(dir, 'r.json'), 'utf8')), report);
});

test('heisenbench run: bench code reads the stdin the command was given, as before', async () => {
	const dir = temp_dir('heisenbench-cli-stdin-');
	const got = join(dir, 'got.txt');
	write_files(dir, {
		'a.bench.ts':
			`import { appendFileSync, readFileSync } from 'node:fs';\nimport { bench } from ${BENCH_API};\n` +
			// imported again for each fresh run: the first import reads it all, later ones read ''
			`appendFileSync(${JSON.stringify(got)}, readFileSync(0, 'utf8'));\n` +
			`bench('one', () => 1);\n`
	});
	const r = spawnSync(process.execPath, [CLI, 'run', 'a.bench.ts', '--sha', 'f'], {
		cwd: dir,
		input: 'from stdin',
		encoding: 'utf8',
		timeout: 120_000
	});
	assert.equal(r.status, 0, r.stderr);
	assert.equal(readFileSync(got, 'utf8'), 'from stdin');
});

test(
	'heisenbench run: a bench killed by a signal ends the command with that signal, as before',
	{ skip: !POSIX },
	async () => {
		const dir = temp_dir('heisenbench-cli-signal-');
		write_files(dir, { 'a.bench.ts': `process.kill(process.pid, 'SIGKILL');\n` });
		const r = spawnSync(process.execPath, [CLI, 'run', 'a.bench.ts'], {
			cwd: dir,
			encoding: 'utf8',
			timeout: 120_000
		});
		assert.equal(r.signal, 'SIGKILL', `status ${r.status}: ${r.stderr}`);
	}
);

test(
	"run: the caller's own exit kills the call's tree, with the child's watch thread unable to",
	{ skip: !POSIX },
	async () => {
		const dir = temp_dir('heisenbench-api-caller-exit-alone-');
		const pids = join(dir, 'pids.json');
		write_files(dir, { 'hang.bench.ts': STARTS(pids, true) });
		// the child stopped (its watch thread with it): only the caller's exit listener can kill
		const { done } = caller(
			dir,
			`const go = () => { let c; try { [c] = JSON.parse(readFileSync(${JSON.stringify(pids)}, 'utf8')); } catch { setTimeout(go, 50); return; } process.kill(c, 'SIGSTOP'); process.exit(0); }; go();`
		);
		await done;
		const started = JSON.parse(readFileSync(pids, 'utf8')) as number[];
		const left = await gone(started);
		for (const p of left) process.kill(p, 'SIGKILL');
		assert.deepEqual(left, [], 'no process of the call is left');
	}
);

test(
	'run: an abort after the child sent its result, before the promise settles, still rejects with ABORTED',
	{ skip: !POSIX },
	async () => {
		const dir = temp_dir('heisenbench-api-abort-after-result-');
		const out = join(dir, 'r.json');
		write_files(dir, {
			'sum.ts': SUM,
			// a timer left open: the child waits (2 s) to be idle after its report is written
			'a.bench.ts': `setInterval(() => {}, 1000);\n` + bench_file({ a: 3 })
		});
		const ctl = new AbortController();
		const e = await rejects(
			run({
				root: dir,
				files: [join(dir, 'a.bench.ts')],
				sha: 'f',
				out,
				signal: ctl.signal,
				onEvent: (ev) => {
					// printed after the report is written and `result` sent, before the child exits
					if (ev.type === 'output' && ev.text.includes('still kept the process alive'))
						ctl.abort(new Error('late'));
				}
			}),
			'ABORTED'
		);
		assert.equal((e.cause as Error).message, 'late');
		assert.equal(JSON.parse(readFileSync(out, 'utf8')).cases[0].name, 'a', 'the result came first');
	}
);

test(
	'start_child: an abort after the child sent its result, before close, settles as aborted',
	{ skip: !POSIX },
	async () => {
		const dir = temp_dir('heisenbench-api-launch-abort-');
		const input = join(dir, 'config.json');
		writeFileSync(input, 'null');
		write_files(dir, {
			'sum.ts': SUM,
			'a.bench.ts': `setInterval(() => {}, 1000);\n` + bench_file({ a: 3 })
		});
		const ctl = new AbortController();
		const end = await start_child({
			args: ['run', join(dir, 'a.bench.ts'), '--sha=f', `--out=${join(dir, 'r.json')}`],
			env: { ...process.env, [CHANNEL_ENV]: '1', [CONFIG_ENV]: input },
			stdio: 'pipe',
			exec_argv: [],
			signal: ctl.signal,
			on_event: (e) => {
				if (e.type === 'output' && e.text.includes('still kept the process alive'))
					ctl.abort(new Error('late'));
			}
		});
		assert.equal(end.outcome, 'aborted');
		assert.ok(existsSync(join(dir, 'r.json')), 'the result came first');
	}
);

test('run: a bench that exits with a code of its own before its report rejects with PROCESS_EXITED and that code', async () => {
	const dir = temp_dir('heisenbench-api-exit-code-');
	write_files(dir, { 'a.bench.ts': `process.exit(5);\n` });
	const e = await rejects(
		run({ root: dir, files: [join(dir, 'a.bench.ts')], sha: 'f' }),
		'PROCESS_EXITED'
	);
	assert.match(e.message, /exited with 5 before it sent its result/);
});

test('diff: past limits.diff.timeoutMs it rejects with LIMIT_EXCEEDED; an abort while it runs rejects with ABORTED', async () => {
	const dir = temp_dir('heisenbench-api-diff-stop-');
	write_files(dir, { 'sum.ts': SUM, 'a.bench.ts': bench_file({ a: 3 }) });
	const r = await run({ root: dir, files: [join(dir, 'a.bench.ts')], sha: 'f' });
	// no child starts in 1 ms
	const e = await rejects(
		diff(r, r, { root: dir, limits: { diff: { timeoutMs: 1 } } }),
		'LIMIT_EXCEEDED'
	);
	assert.match(
		e.message,
		/stopped at the limit of 1 ms \(limits\.diff\.timeoutMs in diff options\)/
	);
	const ctl = new AbortController();
	const p = diff(r, r, { root: dir, signal: ctl.signal });
	await new Promise((res) => setTimeout(res, 20));
	ctl.abort(new Error('stop'));
	const a = await rejects(p, 'ABORTED');
	assert.equal((a.cause as Error).message, 'stop');
});

test(
	'heisenbench run: processes a bench leaves running are killed when the run ends, detached ones too',
	{ skip: !POSIX },
	async () => {
		const dir = temp_dir('heisenbench-cli-leftover-');
		const pids = join(dir, 'pids.json');
		write_files(dir, { 'starts.bench.ts': STARTS(pids, false) });
		const r = cli(['run', 'starts.bench.ts', '--sha', 'f'], dir);
		assert.equal(r.code, 0, r.err);
		const started = (JSON.parse(readFileSync(pids, 'utf8')) as number[]).slice(1);
		const left = await gone(started);
		for (const p of left) process.kill(p, 'SIGKILL');
		assert.deepEqual(left, []);
	}
);

test('run: eleven calls at once add one exit listener between them, and no warning', async () => {
	const dir = temp_dir('heisenbench-api-many-');
	write_files(dir, {
		'hang.bench.ts': `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);\n`
	});
	const warnings: string[] = [];
	const warn = (w: Error): void => {
		warnings.push(`${w.name}: ${w.message}`);
	};
	process.on('warning', warn);
	const before = process.listenerCount('exit');
	const calls = Array.from({ length: 11 }, () => {
		const ctl = new AbortController();
		return {
			ctl,
			// handled now: the ten not awaited first reject meanwhile
			p: run({ root: dir, files: [join(dir, 'hang.bench.ts')], signal: ctl.signal }).then(
				() => null,
				(e: unknown) => e
			)
		};
	});
	// every child is started by now (no await comes before it)
	const during = process.listenerCount('exit');
	for (const c of calls) c.ctl.abort();
	try {
		for (const c of calls) {
			const e = await c.p;
			assert.ok(e instanceof HeisenbenchError && e.code === 'ABORTED', String(e));
		}
		await new Promise((r) => setImmediate(r));
	} finally {
		process.off('warning', warn);
	}
	assert.equal(during, before + 1, 'one exit listener for eleven calls');
	assert.equal(process.listenerCount('exit'), before, 'none left after them');
	assert.deepEqual(warnings, []);
});

test('run: starting calls while a worker thread opens and closes files neither aborts nor hangs the caller', async () => {
	const dir = temp_dir('heisenbench-api-fd-race-');
	const launch = pathToFileURL(
		fileURLToPath(new URL('../src/api/launch.ts', import.meta.url))
	).href;
	// a worker that opens and closes files without a pause, while the main thread starts 100 calls
	write_files(dir, {
		'race.ts':
			`import { Worker } from 'node:worker_threads';\nimport { start_child } from ${JSON.stringify(launch)};\n` +
			`const busy = \`const { openSync, closeSync } = require('node:fs');\\nfor (;;) closeSync(openSync(${JSON.stringify(join(dir, 'race.ts'))}, 'r'));\\n\`;\n` +
			`const workers = Array.from({ length: 4 }, () => new Worker(busy, { eval: true }));\n` +
			`let settled = 0;\n` +
			// 100 starts, 10 at a time
			`for (let i = 0; i < 10; i++)\n` +
			`\tawait Promise.all(Array.from({ length: 10 }, () => start_child({ args: ['--version'], env: process.env, stdio: 'pipe', exec_argv: [] }).then(() => settled++)));\n` +
			`await Promise.all(workers.map((w) => w.terminate()));\n` +
			`console.log('settled ' + settled);\n`
	});
	const r = spawnSync(process.execPath, [join(dir, 'race.ts')], {
		cwd: dir,
		encoding: 'utf8',
		// a few seconds on a Mac, more on a busy box; a hang is killed here
		timeout: 120_000,
		killSignal: 'SIGKILL'
	});
	assert.equal(r.signal, null, `the caller was not killed (${r.signal}): ${r.stderr}`);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stdout.trim(), 'settled 100');
});
