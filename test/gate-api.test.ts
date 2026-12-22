import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HeisenbenchError, gate } from '../src/index.ts';
import type { GateEvent, HeisenbenchErrorCode } from '../src/index.ts';
import { CONFIG_FILE } from '../src/config.ts';
import { gate_cases, gate_report } from '../src/coverage/gate-report.ts';
import { gate as gate_of } from '../src/coverage/gate.ts';
import type { Report } from '../src/report.ts';
import { temp_dir, write_files } from './helpers.ts';

/*
 * `gate` from the package root and `heisenbench gate`: each promise of README "heisenbench gate",
 * one test each. How its steps end is formal/GateSteps.tla; the abort and limit tests below are
 * its steps on real processes.
 */

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const BENCH_API = JSON.stringify(
	pathToFileURL(fileURLToPath(new URL('../src/bench.ts', import.meta.url))).href
);

const LIB = `export function sum(xs: number[]): number {
	let s = 0;
	for (const x of xs) s += x;
	return s;
}
export function old_one(x: number): number {
	return x + 1;
}
`;

const BENCH = `import { bench } from ${BENCH_API};
import { sum } from './src/lib.ts';
bench('sum', ({ xs }) => sum(xs), { setup: () => ({ xs: [1, 2, 3] }) });
`;

function config(body: string): string {
	return `export default ${body};\n`;
}

const git = (cwd: string, ...args: string[]): string =>
	execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** A git repository whose one commit has LIB, the bench and `extra` files; HEAD is its base. */
function project(conf: string, extra: Record<string, string> = {}): string {
	const dir = temp_dir('heisenbench-gate-api-');
	write_files(dir, {
		'package.json': '{ "type": "module" }\n',
		'src/lib.ts': LIB,
		'sum.bench.ts': BENCH,
		[CONFIG_FILE]: config(conf),
		...extra
	});
	git(dir, 'init', '-q');
	git(dir, 'add', '.');
	git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base');
	return dir;
}

const BASIC = `{ benches: ['*.bench.ts'], unmeasured: { sources: ['src/**/*.ts'] } }`;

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

const paths = (list: ReadonlyArray<{ path: string }>): string[] => list.map((f) => f.path).sort();

test('gate: a new function nothing measures fails; one unmeasured on the base is listed, and fails only with strict', async () => {
	const dir = project(BASIC);
	write_files(dir, {
		'src/lib.ts': LIB + 'export function new_one(x: number): number {\n\treturn x * 2;\n}\n'
	});
	const r = await gate({ root: dir, base: 'HEAD' });
	assert.equal(r.schema, 'heisenbench-gate/1');
	assert.equal(r.pass, false);
	assert.equal(r.base.status, 'read');
	assert.equal(r.base.sha, git(dir, 'rev-parse', 'HEAD').trim());
	assert.deepEqual(paths(r.new_unmeasured), ['new_one']);
	assert.deepEqual(paths(r.old_unmeasured), ['old_one']);
	assert.deepEqual(r.failures, [{ kind: 'new-unmeasured', count: 1 }]);
	assert.equal(r.measured, 1, 'the bench ran sum');
	assert.ok(r.markdown.includes('1 new function with no measurement source'), r.markdown);

	const strict = await gate({ root: dir, base: 'HEAD', strict: true });
	assert.deepEqual(strict.failures, [
		{ kind: 'new-unmeasured', count: 1 },
		{ kind: 'old-unmeasured', count: 1 }
	]);
	// an old function alone passes without strict
	write_files(dir, { 'src/lib.ts': LIB });
	assert.equal((await gate({ root: dir, base: 'HEAD' })).pass, true);
});

test('gate: when the base cannot be read, unmeasured functions are unknown, never old, and the gate fails', async () => {
	const dir = project(BASIC);
	const no_commit = await gate({ root: dir, base: 'no-such-ref' });
	assert.equal(no_commit.base.status, 'unknown');
	assert.match(no_commit.base.reason!, /no commit no-such-ref in this clone/);
	assert.deepEqual(paths(no_commit.unknown_base), ['old_one']);
	assert.deepEqual(no_commit.old_unmeasured, []);
	assert.deepEqual(no_commit.failures, [{ kind: 'base-unknown', count: 1 }]);
	// no origin/HEAD and no --base
	const no_origin = await gate({ root: dir });
	assert.match(no_origin.base.reason!, /origin\/HEAD is not set/);
	assert.equal(no_origin.pass, false);
	// outside git
	const plain = temp_dir('heisenbench-gate-api-');
	write_files(plain, {
		'package.json': '{ "type": "module" }\n',
		'src/lib.ts': LIB,
		'sum.bench.ts': BENCH,
		[CONFIG_FILE]: config(BASIC)
	});
	const outside = await gate({ root: plain });
	assert.equal(outside.base.reason, 'the root is not in a git repository');
	assert.equal(outside.pass, false);
	// with nothing unmeasured there is nothing to tell apart
	const all = await gate({
		root: plain,
		unmeasured: {
			sources: ['src/**/*.ts'],
			exempt: [{ id: 'src/lib.ts > old_one', reason: 'startup' }]
		}
	});
	assert.equal(all.pass, true, all.markdown);
});

test('gate: the base default is the merge base of HEAD and origin/HEAD', async () => {
	const dir = project(BASIC);
	const base = git(dir, 'rev-parse', 'HEAD').trim();
	git(dir, 'update-ref', 'refs/remotes/origin/main', base);
	git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
	write_files(dir, { 'src/more.ts': 'export function more(): number {\n\treturn 1;\n}\n' });
	git(dir, 'add', '.');
	git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'pr');
	const r = await gate({ root: dir });
	assert.deepEqual(r.base, { ref: 'origin/HEAD', sha: base, status: 'read' });
	assert.deepEqual(paths(r.new_unmeasured), ['more']);
});

test('gate: the test command records the functions no bench ran, and inputs that replay measure them', async () => {
	const tests = `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} record double.bench.ts --targets "$HEISENBENCH_RECORD" --root . --out "$HEISENBENCH_RECORD_OUT/t.bin"`;
	const dir = project(
		`{ benches: ['sum.bench.ts'], unmeasured: { sources: ['src/**/*.ts'] }, tests: { command: ${JSON.stringify(tests)} } }`,
		{
			'double.bench.ts': `import { bench } from ${BENCH_API};
import { old_one } from './src/lib.ts';
bench('old one', () => old_one(2));
`
		}
	);
	const events: GateEvent[] = [];
	const r = await gate({ root: dir, base: 'HEAD', strict: true, onEvent: (e) => events.push(e) });
	assert.equal(r.tests.status, 'passed', r.markdown);
	assert.equal(r.tests.sample_files, 1);
	assert.equal(r.tests.recorded, 1);
	assert.deepEqual(r.replay, { reproduced: 1 });
	const old = r.all.find((f) => f.path === 'old_one')!;
	assert.deepEqual(old.sources, ['recorded']);
	assert.equal(r.pass, true, r.markdown);
	assert.deepEqual(
		events.filter((e) => e.type === 'step').map((e) => `${e.step} ${e.status}`),
		[
			'run start',
			'run done',
			'inventory start',
			'inventory done',
			'tests start',
			'tests done',
			'replay start',
			'replay done',
			'base start',
			'base done'
		]
	);
	assert.ok(
		events.some((e) => e.type === 'case' && e.name === 'sum'),
		'the run step sends its events'
	);
});

test('gate: a test command that fails or records nothing is reported, and fails only with strict', async () => {
	const dir = project(
		`{ benches: ['*.bench.ts'], unmeasured: { sources: ['src/**/*.ts'] }, tests: { command: 'exit 3' } }`
	);
	const r = await gate({ root: dir, base: 'HEAD' });
	assert.equal(r.tests.status, 'failed');
	assert.equal(r.tests.exit_code, 3);
	assert.equal(r.tests.sample_files, 0);
	assert.equal(r.pass, true, 'old unmeasured only; a failed test run alone fails only with strict');
	const strict = await gate({ root: dir, base: 'HEAD', strict: true });
	assert.deepEqual(
		strict.failures.map((f) => f.kind),
		['old-unmeasured', 'tests-failed', 'tests-recorded-nothing']
	);
});

test('gate --strict: cases that threw, files that did not load and exemptions that name nothing fail; an exemption of a measured function is listed', async () => {
	const dir = project(
		`{ benches: ['*.bench.ts'], unmeasured: { sources: ['src/**/*.ts'], exempt: [
			{ id: 'src/lib.ts > old_one', reason: 'startup' },
			{ id: 'src/lib.ts > sum', reason: 'measured now' },
			{ id: 'src/lib.ts > typo', reason: 'names nothing' }
		] } }`,
		{
			'throws.bench.ts': `import { bench } from ${BENCH_API};\nbench('throws', () => { throw new Error('boom'); });\n`,
			'broken.bench.ts': `throw new Error('no load');\n`
		}
	);
	const loose = await gate({ root: dir, base: 'HEAD' });
	assert.equal(loose.pass, true, loose.markdown);
	const r = await gate({ root: dir, base: 'HEAD', strict: true });
	assert.deepEqual(
		r.failures.map((f) => f.kind),
		['exemption-unmatched', 'case-failed', 'file-unloaded']
	);
	assert.deepEqual(
		r.exemptions.measured.map((e) => e.id),
		['src/lib.ts > sum']
	);
	assert.deepEqual(
		r.exemptions.unmatched.map((e) => e.id),
		['src/lib.ts > typo']
	);
	assert.deepEqual(
		r.cases.failed.map((c) => c.name),
		['throws']
	);
	assert.deepEqual(
		r.cases.unloaded.map((u) => u.file),
		['broken.bench.ts']
	);
	assert.ok(r.markdown.includes('Exemptions that name no function'), r.markdown);
});

test('gate: an unstable case is one whose two measured runs counted differently, and fails only with strict', () => {
	const report = {
		cases: [
			{ name: 'steady', file: 'a.bench.ts', stable: true, error: null },
			{ name: 'wobbly', file: 'a.bench.ts', stable: false, error: null },
			{ name: 'threw', file: 'a.bench.ts', stable: false, error: 'boom' }
		],
		load_errors: []
	} as unknown as Report;
	const cases = gate_cases(report);
	assert.deepEqual(cases.unstable, [{ name: 'wobbly', file: 'a.bench.ts' }]);
	assert.deepEqual(cases.failed, [{ name: 'threw', file: 'a.bench.ts', error: 'boom' }]);
	const g = gate_of([], new Set());
	const base = { ref: 'HEAD', sha: 'a'.repeat(40), status: 'read' as const };
	const tests = {
		command: null,
		status: 'not run' as const,
		exit_code: null,
		signal: null,
		sample_files: 0,
		recorded: 0
	};
	const one = (strict: boolean) =>
		gate_report({ g, all: [], base, strict, cases, tests, replay: {}, targets: 0 });
	assert.equal(one(false).pass, true);
	assert.deepEqual(one(true).failures, [
		{ kind: 'case-failed', count: 1 },
		{ kind: 'case-unstable', count: 1 }
	]);
});

test('gate: an abort while the test command runs kills its whole tree, rejects with ABORTED, and starts no later step', async () => {
	const pid_file = 'grandchild.pid';
	// the test command starts a process in its group that would outlive it, and waits
	const tests = `${JSON.stringify(process.execPath)} -e "require('fs').writeFileSync('${pid_file}', String(require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }).pid)); setInterval(() => {}, 1000)"`;
	const dir = project(
		`{ benches: ['*.bench.ts'], unmeasured: { sources: ['src/**/*.ts'] }, tests: { command: ${JSON.stringify(tests)} } }`
	);
	const ctrl = new AbortController();
	const steps: string[] = [];
	const p = gate({
		root: dir,
		base: 'HEAD',
		signal: ctrl.signal,
		onEvent: (e) => {
			if (e.type === 'step') steps.push(`${e.step} ${e.status}`);
		}
	});
	const file = join(dir, pid_file);
	while (!existsSync(file) || readFileSync(file, 'utf8') === '')
		await new Promise((r) => setTimeout(r, 50));
	const grandchild = Number(readFileSync(file, 'utf8'));
	assert.ok(alive(grandchild));
	ctrl.abort(new Error('stop'));
	const e = await rejects(p, 'ABORTED');
	assert.equal((e.cause as Error).message, 'stop');
	assert.equal(
		alive(grandchild),
		false,
		"the test command's tree is gone when the promise settles"
	);
	assert.deepEqual(steps, [
		'run start',
		'run done',
		'inventory start',
		'inventory done',
		'tests start'
	]);
});

test('gate: a process the test command leaves in its group is gone when the promise settles', async () => {
	// `sleep 60 &` stays in the shell's process group; the shell exits at once
	const dir = project(
		`{ benches: ['*.bench.ts'], unmeasured: { sources: ['src/**/*.ts'] }, tests: { command: 'sleep 60 > /dev/null 2>&1 & echo $! > worker.pid' } }`
	);
	const r = await gate({ root: dir, base: 'HEAD' });
	assert.equal(r.tests.status, 'passed');
	const worker = Number(readFileSync(join(dir, 'worker.pid'), 'utf8'));
	assert.ok(worker > 0);
	assert.equal(alive(worker), false, 'the worker went with the group');
});

test('gate: an abort between two steps starts no later step', async () => {
	// the step check and start_child's own check both keep the test command from starting
	const dir = project(
		`{ benches: ['*.bench.ts'], unmeasured: { sources: ['src/**/*.ts'] }, tests: { command: 'touch tests-started' } }`
	);
	const ctrl = new AbortController();
	const steps: string[] = [];
	const p = gate({
		root: dir,
		base: 'HEAD',
		signal: ctrl.signal,
		onEvent: (e) => {
			if (e.type !== 'step') return;
			steps.push(`${e.step} ${e.status}`);
			if (e.step === 'inventory' && e.status === 'done') ctrl.abort(new Error('between'));
		}
	});
	await rejects(p, 'ABORTED');
	assert.deepEqual(steps, ['run start', 'run done', 'inventory start', 'inventory done']);
	assert.equal(existsSync(join(dir, 'tests-started')), false, 'the test command never ran');
});

test('gate: past limits.gate.timeoutMs it rejects with LIMIT_EXCEEDED, the test command killed', async () => {
	const dir = project(
		`{ benches: ['*.bench.ts'], unmeasured: { sources: ['src/**/*.ts'] }, tests: { command: 'sleep 60' }, limits: { gate: { timeoutMs: 20000 } } }`
	);
	const started = Date.now();
	const e = await rejects(gate({ root: dir, base: 'HEAD' }), 'LIMIT_EXCEEDED');
	assert.match(e.message, /limits\.gate\.timeoutMs/);
	assert.ok(Date.now() - started < 50_000, 'it did not wait for sleep 60');
});

test('gate: refusals are HeisenbenchErrors with their code', async () => {
	const dir = project(`{ benches: ['*.bench.ts'] }`);
	await rejects(gate({ root: dir }), 'INVALID_OPTIONS');
	await rejects(gate({ root: dir, strict: 'yes' as unknown as boolean }), 'INVALID_OPTIONS');
	await rejects(gate({ root: dir, unmeasured: { sources: ['nothing/*.ts'] } }), 'INVALID_OPTIONS');
	await rejects(
		gate({ root: dir, unmeasured: { sources: ['src/*.ts'], exempt: [{ id: 'x', reason: ' ' }] } }),
		'INVALID_OPTIONS'
	);
	write_files(dir, {
		[CONFIG_FILE]: config(`{ unmeasured: { sources: ['src/*.ts'], extra: 1 } }`)
	});
	await rejects(gate({ root: dir }), 'INVALID_CONFIG');
	const ctrl = new AbortController();
	ctrl.abort();
	await rejects(gate({ root: dir, signal: ctrl.signal }), 'ABORTED');
});

test('heisenbench gate: prints each step and the Markdown, writes the JSON and Markdown, exits 1 when it fails', () => {
	const dir = project(BASIC);
	write_files(dir, { 'src/lib.ts': LIB + 'export function new_one(): number {\n\treturn 2;\n}\n' });
	const r = spawnSync(
		process.execPath,
		[CLI, 'gate', '--base', 'HEAD', '--out', 'g.json', '--md', 'g.md'],
		{
			cwd: dir,
			encoding: 'utf8',
			timeout: 120_000
		}
	);
	assert.equal(r.status, 1, r.stderr);
	assert.ok(r.stdout.includes('heisenbench gate: counting the bench files'), r.stdout);
	assert.ok(r.stdout.includes('### Heisenbench gate: fail'), r.stdout);
	const json = JSON.parse(readFileSync(join(dir, 'g.json'), 'utf8'));
	assert.equal(json.schema, 'heisenbench-gate/1');
	assert.equal(json.markdown, undefined, 'the JSON file is the report alone');
	assert.equal(
		readFileSync(join(dir, 'g.md'), 'utf8'),
		r.stdout.slice(r.stdout.indexOf('### Heisenbench gate'))
	);
	write_files(dir, { 'src/lib.ts': LIB });
	const ok = spawnSync(process.execPath, [CLI, 'gate', '--base', 'HEAD'], {
		cwd: dir,
		encoding: 'utf8',
		timeout: 120_000
	});
	assert.equal(ok.status, 0, ok.stdout + ok.stderr);
	write_files(dir, { [CONFIG_FILE]: config(`{ benches: ['*.bench.ts'] }`) });
	const none = spawnSync(process.execPath, [CLI, 'gate'], {
		cwd: dir,
		encoding: 'utf8',
		timeout: 120_000
	});
	assert.equal(none.status, 2, none.stderr);
	assert.match(none.stderr, /which sources\?/);
});

test('gate: the same tree gives the same report on every run', async () => {
	const dir = project(BASIC);
	const a = await gate({ root: dir, base: 'HEAD' });
	const b = await gate({ root: dir, base: 'HEAD' });
	assert.equal(JSON.stringify(a), JSON.stringify(b));
});
