import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

/** A git repository at `dir` with `files` in its one commit. */
function commit_all(dir: string, files: Record<string, string>): string {
	write_files(dir, files);
	git(dir, 'init', '-q');
	git(dir, 'add', '.');
	git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base');
	return git(dir, 'rev-parse', 'HEAD').trim();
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
	assert.deepEqual(r.skipped_submodules, []);
	assert.ok(
		!r.markdown.includes('submodule'),
		'no submodule line with no submodule: ' + r.markdown
	);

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
		gate_report({
			g,
			all: [],
			base,
			skipped_submodules: [],
			strict,
			cases,
			tests,
			replay: {},
			targets: 0
		});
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

test('gate: two exemptions with the same id are refused as a config or option error before any step starts', async () => {
	const twice = `[{ id: 'src/lib.ts > sum', reason: 'r1' }, { id: 'src/lib.ts > sum', reason: 'r2' }]`;
	const dir = project(
		`{ benches: ['*.bench.ts'], unmeasured: { sources: ['src/**/*.ts'], exempt: ${twice} } }`
	);
	const steps: string[] = [];
	const e = await rejects(
		gate({ root: dir, base: 'HEAD', onEvent: (ev) => steps.push(ev.type) }),
		'INVALID_CONFIG'
	);
	assert.match(e.message, /two exemptions name "src\/lib\.ts > sum"/);
	assert.deepEqual(steps, [], 'no step started');
	await rejects(
		gate({
			root: dir,
			base: 'HEAD',
			unmeasured: {
				sources: ['src/**/*.ts'],
				exempt: [
					{ id: 'src/lib.ts > sum', reason: 'r1' },
					{ id: 'src/lib.ts > sum', reason: 'r2' }
				]
			}
		}),
		'INVALID_OPTIONS'
	);
	const r = spawnSync(process.execPath, [CLI, 'gate', '--base', 'HEAD'], {
		cwd: dir,
		encoding: 'utf8',
		timeout: 120_000
	});
	assert.equal(r.status, 2, r.stderr);
	assert.match(r.stderr, /two exemptions name/);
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

test('heisenbench gate: the same tree gives the same stdout and the same report in two fresh processes', () => {
	const dir = project(BASIC);
	const once = (out: string) =>
		spawnSync(process.execPath, [CLI, 'gate', '--base', 'HEAD', '--out', out], {
			cwd: dir,
			encoding: 'utf8',
			timeout: 120_000
		});
	const a = once('a.json');
	const b = once('b.json');
	assert.equal(a.status, 0, a.stdout + a.stderr);
	assert.equal(b.status, 0, b.stdout + b.stderr);
	assert.equal(a.stdout, b.stdout);
	assert.equal(
		readFileSync(join(dir, 'a.json'), 'utf8'),
		readFileSync(join(dir, 'b.json'), 'utf8')
	);
});

/**
 * A repository with its config in `apps/`, above the gated root `apps/pkg`, and not at the top:
 * the globs are from `apps/`.
 */
function config_above(sources: string, extra: Record<string, string> = {}): string {
	const top = temp_dir('heisenbench-gate-api-');
	const files: Record<string, string> = {
		'package.json': '{ "type": "module" }\n',
		[`apps/${CONFIG_FILE}`]: config(`{ unmeasured: { sources: ${sources} } }`),
		'apps/pkg/src/lib.ts': LIB
	};
	for (const [k, v] of Object.entries(extra)) files[`apps/${k}`] = v;
	commit_all(top, files);
	return join(top, 'apps');
}

test('gate: with the config above the root, the report is the same from any current folder', async () => {
	const top = config_above(`['pkg/src/**/*.ts']`);
	const root = join(top, 'pkg');
	const here = process.cwd();
	const elsewhere = await gate({ root, base: 'HEAD' });
	assert.equal(elsewhere.pass, true, elsewhere.markdown);
	assert.deepEqual(paths(elsewhere.old_unmeasured), ['old_one', 'sum']);
	assert.deepEqual(elsewhere.new_unmeasured, []);
	for (const cwd of [root, top]) {
		process.chdir(cwd);
		try {
			const r = await gate({ root, base: 'HEAD' });
			assert.equal(JSON.stringify(r), JSON.stringify(elsewhere), `from ${cwd}`);
		} finally {
			process.chdir(here);
		}
	}
});

test('gate: a source outside the root that the base has is old, and moving it keeps it old', async () => {
	const top = config_above(`['**/*.ts']`, {
		'other/x.ts': 'export function far(): number {\n\treturn 1;\n}\n'
	});
	const root = join(top, 'pkg');
	const r = await gate({ root, base: 'HEAD' });
	assert.deepEqual(
		r.old_unmeasured.map((f) => f.id),
		['../other/x.ts > far', 'src/lib.ts > old_one', 'src/lib.ts > sum']
	);
	assert.deepEqual(r.new_unmeasured, []);
	assert.equal(r.pass, true, r.markdown);
	git(top, 'mv', 'other/x.ts', 'other/y.ts'); // from apps/
	const moved = await gate({ root, base: 'HEAD' });
	assert.deepEqual(
		moved.old_unmeasured.map((f) => f.id),
		['../other/y.ts > far', 'src/lib.ts > old_one', 'src/lib.ts > sum']
	);
	assert.equal(moved.pass, true, moved.markdown);
});

test('gate: a file moved with git mv, staged or committed, keeps its functions old', async () => {
	const dir = temp_dir('heisenbench-gate-api-');
	const base = commit_all(dir, {
		'package.json': '{ "type": "module" }\n',
		[CONFIG_FILE]: config(`{ unmeasured: { sources: ['src/**/*.ts'] } }`),
		'src/lib.ts': LIB
	});
	git(dir, 'mv', 'src/lib.ts', 'src/moved.ts');
	const staged = await gate({ root: dir, base });
	assert.deepEqual(
		staged.old_unmeasured.map((f) => f.id),
		['src/moved.ts > old_one', 'src/moved.ts > sum']
	);
	assert.deepEqual(staged.new_unmeasured, []);
	git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'move');
	const committed = await gate({ root: dir, base });
	assert.deepEqual(
		committed.old_unmeasured.map((f) => f.id),
		['src/moved.ts > old_one', 'src/moved.ts > sum']
	);
	assert.deepEqual(committed.new_unmeasured, []);
});

test('gate: a file neither the base nor the tree can read is listed, not failed; one only the tree cannot read fails', async () => {
	const broken = 'export function (\n';
	const dir = temp_dir('heisenbench-gate-api-');
	commit_all(dir, {
		'package.json': '{ "type": "module" }\n',
		[CONFIG_FILE]: config(`{ unmeasured: { sources: ['src/**/*.ts'] } }`),
		'src/lib.ts': LIB,
		'src/bad.ts': broken
	});
	const both = await gate({ root: dir, base: 'HEAD' });
	assert.deepEqual(both.unreadable, []);
	assert.equal(both.pass, true, both.markdown);
	write_files(dir, { 'src/lib.ts': broken });
	const head_only = await gate({ root: dir, base: 'HEAD' });
	assert.deepEqual(
		head_only.unreadable.map((u) => u.file),
		['src/lib.ts']
	);
	assert.deepEqual(head_only.failures, [{ kind: 'unreadable', count: 1 }]);
});

test('gate: each tree is read with its own config', async () => {
	// a string define is code (transform/define.ts): `__A__` is a function where the config defines it
	const dir = temp_dir('heisenbench-gate-api-');
	commit_all(dir, {
		'package.json': '{ "type": "module" }\n',
		[CONFIG_FILE]: config(
			`{ define: { __A__: '(x) => x' }, unmeasured: { sources: ['src/**/*.ts'] } }`
		),
		'src/lib.ts': 'export const a = __A__;\nexport const b = __B__;\n'
	});
	write_files(dir, {
		[CONFIG_FILE]: config(
			`{ define: { __A__: '(x) => x', __B__: '(x) => x' }, unmeasured: { sources: ['src/**/*.ts'] } }`
		)
	});
	const r = await gate({ root: dir, base: 'HEAD' });
	assert.deepEqual(paths(r.old_unmeasured), ['a'], 'the base config defines __A__');
	assert.deepEqual(paths(r.new_unmeasured), ['b'], "only the tree's config defines __B__");
});

test('gate: a base with a submodule is read without it; a base blob the clone lacks, or a base config that does not read, makes the base unknown', async () => {
	const dir = project(`{ unmeasured: { sources: ['src/**'] } }`);
	// a submodule entry (a commit in the tree, mode 160000) where the globs reach
	const head = git(dir, 'rev-parse', 'HEAD').trim();
	git(dir, 'update-index', '--add', '--cacheinfo', `160000,${head},src/sub`);
	git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'sub');
	const sub = await gate({ root: dir, base: 'HEAD' });
	assert.equal(sub.base.status, 'read', sub.base.reason ?? '');
	assert.deepEqual(paths(sub.old_unmeasured), ['old_one', 'sum']);
	assert.equal(sub.pass, true, sub.markdown);

	// a blob the clone does not have (a partial clone): its object removed
	write_files(dir, { 'src/gone.ts': 'export function gone(): number {\n\treturn 1;\n}\n' });
	git(dir, 'add', 'src/gone.ts');
	git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'gone');
	const blob = git(dir, 'rev-parse', 'HEAD:src/gone.ts').trim();
	rmSync(join(dir, '.git', 'objects', blob.slice(0, 2), blob.slice(2)), { force: true });
	const lacks = await gate({ root: dir, base: 'HEAD' });
	assert.equal(lacks.base.status, 'unknown');
	assert.match(lacks.base.reason!, /src\/gone\.ts/);
	assert.deepEqual(lacks.failures, [{ kind: 'base-unknown', count: 3 }]);

	// a base config that does not read (a key this version does not know)
	const other = project(`{ unmeasured: { sources: ['src/**/*.ts'] }, gone_key: 1 }`);
	write_files(other, { [CONFIG_FILE]: config(`{ unmeasured: { sources: ['src/**/*.ts'] } }`) });
	const bad_config = await gate({ root: other, base: 'HEAD' });
	assert.equal(bad_config.base.status, 'unknown');
	assert.match(bad_config.base.reason!, /gone_key/);
	assert.deepEqual(bad_config.failures, [{ kind: 'base-unknown', count: 2 }]);
});

const fn = (name: string): string => `export function ${name}(): number {\n\treturn 1;\n}\n`;

/** A git repository at a new folder with `files` in its one commit. */
const repo_with = (files: Record<string, string>): string => {
	const d = temp_dir('heisenbench-gate-api-sub-');
	commit_all(d, files);
	return d;
};

const FILE_OK = ['-c', 'protocol.file.allow=always'];

/** `dir` gets a submodule entry at `path` (a commit in its index, mode 160000) and `files` under it. */
function fake_submodule(dir: string, path: string, files: Record<string, string>): void {
	const head = git(dir, 'rev-parse', 'HEAD').trim();
	git(dir, 'update-index', '--add', '--cacheinfo', `160000,${head},${path}`);
	git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', path);
	const under: Record<string, string> = {};
	for (const [k, v] of Object.entries(files)) under[`${path}/${k}`] = v;
	write_files(dir, under);
}

test('gate: files in a submodule the sources reach are left out of both trees, a nested one too, and the report names the submodule', async () => {
	const deep = repo_with({ 'deep.ts': fn('deep') });
	const vendor = repo_with({ 'x.ts': fn('vendored') });
	git(vendor, ...FILE_OK, 'submodule', 'add', '-q', deep, 'inner');
	git(vendor, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'inner');
	// the root is apps/pkg, so the submodule's path from the top is not its path from the root
	const apps = config_above(`['pkg/src/**/*.ts']`);
	const top = join(apps, '..');
	git(top, ...FILE_OK, 'submodule', 'add', '-q', vendor, 'apps/pkg/src/sub');
	git(top, ...FILE_OK, 'submodule', 'update', '-q', '--init', '--recursive');
	git(top, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'sub');
	const root = join(apps, 'pkg');
	assert.ok(existsSync(join(root, 'src/sub/inner/deep.ts')), 'the nested submodule is checked out');

	const r = await gate({ root, base: 'HEAD' });
	assert.equal(r.base.status, 'read', r.base.reason ?? '');
	assert.deepEqual(r.new_unmeasured, []);
	assert.deepEqual(paths(r.all), ['old_one', 'sum'], 'no function of the submodule is read');
	assert.equal(r.pass, true, r.markdown);
	assert.deepEqual(r.skipped_submodules, ['apps/pkg/src/sub']);
	assert.ok(r.markdown.includes('the submodule `apps/pkg/src/sub`'), r.markdown);

	// a file beside the submodule whose path starts the same is still read
	write_files(root, { 'src/sub-x/y.ts': fn('sibling'), 'src/sub.ts': fn('next_to') });
	const beside = await gate({ root, base: 'HEAD' });
	assert.deepEqual(
		beside.new_unmeasured.map((f) => f.id),
		['src/sub-x/y.ts > sibling', 'src/sub.ts > next_to']
	);
	assert.deepEqual(beside.skipped_submodules, ['apps/pkg/src/sub']);

	// sources that are all in a submodule: nothing to take stock of, and the gate says why
	const only = await gate({
		root,
		base: 'HEAD',
		unmeasured: { sources: ['src/sub/**/*.ts'] }
	});
	assert.deepEqual(only.skipped_submodules, ['apps/pkg/src/sub']);
	assert.equal(only.functions, 0);
	assert.equal(only.pass, true, only.markdown);
});

test('gate: skipped submodules are named in path order, not in the order their files are read', async () => {
	// `src/a-b/x.ts` sorts before `src/a/x.ts` ('-' < '/'), but the path `src/a` sorts before `src/a-b`
	const dir = project(BASIC);
	fake_submodule(dir, 'src/a-b', { 'x.ts': fn('in_a_b') });
	fake_submodule(dir, 'src/a', { 'x.ts': fn('in_a') });
	const r = await gate({ root: dir, base: 'HEAD' });
	assert.deepEqual(r.skipped_submodules, ['src/a', 'src/a-b']);
	assert.deepEqual(r.new_unmeasured, []);
	assert.ok(r.markdown.includes('the submodules `src/a`, `src/a-b`'), r.markdown);
	assert.equal(r.pass, true, r.markdown);
});

test('gate: a root given through a symbolic link still leaves the submodule out', async () => {
	const dir = project(BASIC);
	fake_submodule(dir, 'src/sub', { 'x.ts': fn('vendored') });
	const link = join(temp_dir('heisenbench-gate-api-link-'), 'project');
	symlinkSync(dir, link, 'dir');
	const r = await gate({ root: link, base: 'HEAD' });
	assert.equal(r.base.status, 'read', r.base.reason ?? '');
	assert.deepEqual(r.skipped_submodules, ['src/sub']);
	assert.deepEqual(r.new_unmeasured, []);
	assert.deepEqual(paths(r.all), ['old_one', 'sum']);
	assert.equal(r.pass, true, r.markdown);
});

test("gate: when git cannot read the index, nothing is left out: a submodule's functions read as new and the gate fails", async () => {
	const dir = project(BASIC);
	fake_submodule(dir, 'src/sub', { 'x.ts': fn('vendored') });
	writeFileSync(join(dir, '.git', 'index'), 'not an index\n');
	const r = await gate({ root: dir, base: 'HEAD' });
	assert.equal(r.base.status, 'read', r.base.reason ?? '');
	assert.deepEqual(r.skipped_submodules, []);
	assert.deepEqual(
		r.new_unmeasured.map((f) => f.id),
		['src/sub/x.ts > vendored']
	);
	assert.equal(r.pass, false, r.markdown);
});

test('gate: a base submodule that is plain files on HEAD reads as new and is not named; a folder that becomes a submodule drops out', async () => {
	const dir = project(BASIC);
	fake_submodule(dir, 'src/sub', {});
	git(dir, 'rm', '-q', '--cached', 'src/sub');
	write_files(dir, { 'src/sub/x.ts': fn('was_a_submodule') });
	const unsub = await gate({ root: dir, base: 'HEAD' });
	assert.deepEqual(unsub.skipped_submodules, []);
	assert.deepEqual(
		unsub.new_unmeasured.map((f) => f.id),
		['src/sub/x.ts > was_a_submodule']
	);

	const other = project(BASIC, { 'src/dir/y.ts': fn('was_plain') });
	git(other, 'rm', '-q', '--cached', 'src/dir/y.ts');
	fake_submodule(other, 'src/dir', {});
	const sub = await gate({ root: other, base: 'HEAD~1' });
	assert.deepEqual(sub.skipped_submodules, ['src/dir']);
	assert.deepEqual(
		paths(sub.all),
		['old_one', 'sum'],
		"the folder's functions are in neither list"
	);
	assert.equal(sub.pass, true, sub.markdown);
});

test('gate: a base commit whose tree git cannot list makes the base unknown, never a base with no files', async () => {
	// a broken or tree-filtered clone with origin gone: the commit is there, its tree object is not
	const dir = project(BASIC);
	const tree = git(dir, 'rev-parse', 'HEAD^{tree}').trim();
	rmSync(join(dir, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));
	const r = await gate({ root: dir, base: 'HEAD' });
	assert.equal(r.base.status, 'unknown');
	const sha = git(dir, 'rev-parse', 'HEAD').trim();
	assert.equal(r.base.reason, `the tree of ${sha.slice(0, 12)} could not be listed`);
	assert.deepEqual(r.new_unmeasured, [], 'nothing reads as new against a base of no files');
	assert.deepEqual(paths(r.unknown_base), ['old_one']);
	assert.deepEqual(r.failures, [{ kind: 'base-unknown', count: 1 }]);
});

test('gate: an abort from onEvent when the tests step starts keeps the test command from starting', async () => {
	// the step's own check has passed by then: start_child's check is the one that holds
	const dir = project(
		`{ benches: ['*.bench.ts'], unmeasured: { sources: ['src/**/*.ts'] }, tests: { command: 'touch tests-started' } }`
	);
	const ctrl = new AbortController();
	const p = gate({
		root: dir,
		base: 'HEAD',
		signal: ctrl.signal,
		onEvent: (e) => {
			if (e.type === 'step' && e.step === 'tests' && e.status === 'start')
				ctrl.abort(new Error('at tests'));
		}
	});
	await rejects(p, 'ABORTED');
	assert.equal(existsSync(join(dir, 'tests-started')), false, 'the test command never ran');
});

test('gate: an abort from onEvent when a step starts rejects with ABORTED, not with what the step did not write', async () => {
	const dir = project(BASIC);
	const ctrl = new AbortController();
	const p = gate({
		root: dir,
		base: 'HEAD',
		signal: ctrl.signal,
		onEvent: (e) => {
			if (e.type === 'step' && e.step === 'inventory' && e.status === 'start')
				ctrl.abort(new Error('at inventory'));
		}
	});
	const e = await rejects(p, 'ABORTED');
	assert.equal((e.cause as Error).message, 'at inventory');
});

test('gate: a throw from onEvent after the last step rejects with ABORTED', async () => {
	const dir = project(BASIC);
	const thrown = new Error('at base done');
	const p = gate({
		root: dir,
		base: 'HEAD',
		onEvent: (e) => {
			if (e.type === 'step' && e.step === 'base' && e.status === 'done') throw thrown;
		}
	});
	const e = await rejects(p, 'ABORTED');
	assert.equal(e.cause, thrown);
});

test('gate: an exemption in a file the tree cannot read is listed as unknown, and never fails, not even with strict', async () => {
	const broken = 'export function (\n';
	const dir = temp_dir('heisenbench-gate-api-');
	commit_all(dir, {
		'package.json': '{ "type": "module" }\n',
		[CONFIG_FILE]: config(
			`{ unmeasured: { sources: ['src/**/*.ts'], exempt: [
				{ id: 'src/lib.ts > old_one', reason: 'startup' },
				{ id: 'src/lib.ts > sum', reason: 'startup' },
				{ id: 'src/bad.ts > parse', reason: 'the parser' }
			] } }`
		),
		'src/lib.ts': LIB,
		// the base cannot read it either, so it is not a new unreadable file
		'src/bad.ts': broken
	});
	const r = await gate({ root: dir, base: 'HEAD', strict: true });
	assert.deepEqual(r.exemptions.unknown, [
		{ id: 'src/bad.ts > parse', reason: 'the parser', file: 'src/bad.ts' }
	]);
	assert.deepEqual(r.exemptions.unmatched, []);
	assert.deepEqual(r.failures, []);
	assert.equal(r.pass, true, r.markdown);
	assert.ok(
		r.markdown.includes(
			'Exemptions in files Heisenbench could not read (the gate cannot tell whether they are still needed):\n\n- `src/bad.ts > parse`: `src/bad.ts` could not be read'
		),
		r.markdown
	);
});
