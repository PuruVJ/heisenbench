import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Report } from '../src/report.ts';
import { run_child } from '../src/measure/spawn.ts';
import { build_for } from '../src/transform/env.ts';
import type { CaseResult } from '../src/measure/child.ts';
import type { TimeComparison, TimeStats } from '../src/measure/time.ts';
import { TIME_METRICS, judge_time } from '../src/measure/time.ts';
import { render_time } from '../src/measure/markdown.ts';
import type { BytesResult } from '../src/measure/alloc.ts';
import { judge_growth } from '../src/measure/leak.ts';
import type { LeakResult } from '../src/measure/leak.ts';
import { temp_dir, write_files } from './helpers.ts';
import { context_path } from '../src/identity.ts';
import { object_bytes } from '../src/layout.ts';

const BENCH_API = fileURLToPath(new URL('../src/bench.ts', import.meta.url));

const LIB = `export function makes(n: number): number {
	const out: Array<{ a: number }> = [];
	for (let i = 0; i < n; i++) out.push({ a: i });
	return out.length;
}

export function elided(n: number): number {
	let s = 0;
	for (let i = 0; i < n; i++) {
		const p = { x: i, y: i + 1 };
		s += p.x + p.y;
	}
	return s;
}

function spin(n: number): number {
	let s = 0;
	for (let i = 0; i < n; i++) s = (s + i * 7) % 1013;
	return s;
}

export function slow(): number {
	return spin(20000);
}

export function fast(): number {
	return spin(200);
}

function cpu_us(): number {
	const u = process.cpuUsage();
	return u.user + u.system;
}

/** Uses \`us\` of the process's CPU: as much on a loaded machine as on a quiet one, unlike wall time. */
export function burn(us: number): number {
	const t0 = cpu_us();
	let n = 0;
	while (cpu_us() - t0 < us) n++;
	return n;
}
`;

function bench_file(body: string): string {
	return `import { bench } from ${JSON.stringify(BENCH_API)};\nimport * as lib from './lib.ts';\n${body}`;
}

/**
 * The process's CPU clock, owned by the bench file: it reads what the calls added to
 * `globalThis.used_us`, split between user and system. What the time layer reads is then the
 * code's, not what share of the CPU a loaded machine gave the process (#91, #100): the real clock
 * counts every thread of the process, and on a loaded runner one call read 365 ms for 125.
 */
const OWN_CPU_CLOCK = `const clock = globalThis as { used_us?: number };
clock.used_us ??= 0;
process.cpuUsage = () => ({
	user: Math.ceil(clock.used_us! / 2),
	system: Math.floor(clock.used_us! / 2)
});
`;

/** LIB, and cases that add to the bench file's own CPU clock (OWN_CPU_CLOCK). */
const LIB_CLOCKED = `${LIB}
/** 1 ms of CPU by the bench file's clock, and a little real work. */
export function work(): number {
	(globalThis as { used_us: number }).used_us += 1_000;
	return spin(200);
}

/** 0.5 ms of CPU by the bench file's clock, and a little real work. */
export function same(): number {
	(globalThis as { used_us: number }).used_us += 500;
	return spin(200);
}
`;

test('time layer: tinybench latency, throughput and CPU per call on the plain build', async () => {
	const dir = temp_dir('heisenbench-time-');
	write_files(dir, {
		'lib.ts': LIB,
		'lib.bench.ts': bench_file(
			`bench('slow', () => lib.slow());\nbench('fast', () => lib.fast());\nbench('private', () => lib.__heisenbench.spin(10));\nbench('50 ms of CPU', () => lib.burn(50_000));\n`
		)
	});
	const r = await run_child<Array<CaseResult<TimeStats>>>(
		{
			kind: 'time',
			roots: [dir],
			files: [['lib.bench.ts']],
			// two calls at least, not 64: a call of '50 ms of CPU' is long (the others still run 60 ms)
			options: { time_ms: 60, warmup_ms: 20, iterations: 2, warmup_iterations: 2 }
		},
		{ build: build_for(dir) }
	);
	assert.deepEqual(
		r.map((c) => [c.name, c.error]),
		[
			['slow', null],
			['fast', null],
			['private', null],
			['50 ms of CPU', null]
		]
	);
	const slow = r[0].result!;
	const fast = r[1].result!;
	assert.ok(slow.p50_ns > fast.p50_ns * 5, `slow ${slow.p50_ns} vs fast ${fast.p50_ns}`);
	assert.ok(slow.p99_ns >= slow.p50_ns);
	assert.ok(fast.throughput > slow.throughput);
	assert.ok(slow.samples > 0);
	// @why How much CPU the calls of `slow` get in the CPU budget hangs on the machine's load: a
	// loaded one gives too little to read, and null says so (#94). A call that burns 50 ms of CPU
	// by the process's own clock is read on any machine: one call is past the clock's resolution.
	// (On a loaded runner one reading came out at 102 ms: never less than the call burned.)
	assert.ok(slow.cpu_ns === null || slow.cpu_ns > 0, `slow: ${slow.cpu_ns}`);
	const burn = r[3].result!.cpu_ns;
	assert.ok(burn !== null && burn >= 50e6 && burn < 500e6, `50 ms of CPU read as ${burn} ns`);
});

test('CPU per call: batched past the clock tick, or no number at all; never 0', async () => {
	const dir = temp_dir('heisenbench-cpu-');
	write_files(dir, {
		'lib.ts': LIB,
		// @why The bench file owns the CPU clock: a call adds 1 ms, a setup 100 ms. What the layer
		// reads then hangs on how it batches the calls and what it leaves out, not on how much CPU a
		// loaded machine gave the process in the budget (#91). One call is a twentieth of the 20 ms
		// the layer can read, so twenty calls must go in one reading. A batch is sized from the
		// mean wall time of a call (13.7 µs at load 65 on 16 cores, for a call of 230 ns): any
		// mean under 500 µs gives a batch of twenty.
		'lib.bench.ts': bench_file(`${OWN_CPU_CLOCK}
bench('tiny', () => {
	clock.used_us! += 1_000;
});
bench('tiny with a costly setup', () => {}, {
	setup: () => {
		clock.used_us! += 100_000;
		return {};
	}
});
bench('1 ms with a costly setup', () => {
	clock.used_us! += 1_000;
}, {
	setup: () => {
		clock.used_us! += 100_000;
		return {};
	}
});
`)
	});
	const r = await run_child<Array<CaseResult<TimeStats>>>(
		{
			kind: 'time',
			roots: [dir],
			files: [['lib.bench.ts']],
			options: { time_ms: 60, warmup_ms: 20 }
		},
		{ build: build_for(dir) }
	);
	const [tiny, costly, ms] = r.map((c) => c.result!);
	// 1 ms a call is below the clock's resolution; batched, the calls are read exactly
	assert.equal(tiny.cpu_ns, 1e6, JSON.stringify(tiny));
	// the setups ran before the reading started: none of their CPU is a call's
	assert.equal(ms.cpu_ns, 1e6, JSON.stringify(ms));
	// calls that use no CPU are not read as 0: no number at all
	assert.equal(costly.cpu_ns, null, JSON.stringify(costly));
	const row = (cpu: number | null): TimeStats => ({ ...tiny, cpu_ns: cpu });
	const md = render_time({
		schema: 'heisenbench-time/1',
		repeats: 2,
		node: process.version,
		cases: [
			{
				name: 'tiny with a costly setup',
				file: 'tiny.bench.ts',
				order: ['base', 'pr'],
				base: [row(null), row(380)],
				pr: [row(370), row(390)],
				verdicts: judge_time([row(null), row(380)], [row(370), row(390)])
			}
		],
		missing: { base: [], pr: [] },
		missing_cases: { base: [], pr: [] },
		errors: []
	});
	assert.ok(md.includes('below resolution'), md);
	assert.ok(!/0–380/.test(md), md);
});

test('CPU per call: cheap calls are read in batches, so reading the clock is not charged to a call', async () => {
	const dir = temp_dir('heisenbench-cpu-batch-');
	write_files(dir, {
		'lib.ts': LIB,
		// @why Here the bench file's clock charges 100 µs of CPU each time it is read, after the
		// read. A reading of one batch then costs the calls plus 100 µs: 1.1 ms a call when calls
		// are read one at a time, and under 1.005 ms with the batch of twenty or more a mean wall
		// time under 500 µs gives (see the test above). The calls add 1 ms each, as there.
		'lib.bench.ts': bench_file(`${OWN_CPU_CLOCK}
const read = process.cpuUsage;
process.cpuUsage = () => {
	const now = read();
	clock.used_us! += 100;
	return now;
};
bench('tiny', () => {
	clock.used_us! += 1_000;
});
`)
	});
	const r = await run_child<Array<CaseResult<TimeStats>>>(
		{
			kind: 'time',
			roots: [dir],
			files: [['lib.bench.ts']],
			options: { time_ms: 60, warmup_ms: 20 }
		},
		{ build: build_for(dir) }
	);
	const tiny = r[0].result!.cpu_ns;
	assert.ok(tiny !== null && tiny >= 1e6 && tiny < 1.01e6, `tiny read as ${tiny} ns a call`);
});

test('time PR vs base: turns alternate, judged by the no-overlap rule', async () => {
	const base = temp_dir('heisenbench-tab-');
	const pr = temp_dir('heisenbench-tpr-');
	const body = `${OWN_CPU_CLOCK}bench('work', () => lib.work());\nbench('same', () => lib.same());\n`;
	write_files(base, { 'lib.ts': LIB_CLOCKED, 'lib.bench.ts': bench_file(body) });
	// The PR makes `work` use five times the CPU and leaves `same` as it is.
	write_files(pr, {
		'lib.ts': LIB_CLOCKED.replace('used_us += 1_000;', 'used_us += 5_000;'),
		'lib.bench.ts': bench_file(body)
	});
	const r = await run_child<TimeComparison>(
		{
			kind: 'time_ab',
			roots: [base, pr],
			files: [['lib.bench.ts'], ['lib.bench.ts']],
			options: { time_ms: 60, warmup_ms: 20, repeats: 5 }
		},
		{ build: build_for(base) }
	);
	assert.deepEqual(r.errors, []);
	const alternating = (n: number) =>
		Array.from({ length: n }, (_, i) => (i % 2 === 0 ? 'base' : 'pr'));
	const work = r.cases.find((c) => c.name === 'work')!;
	// @why Wall time is the machine's: on a loaded runner a round of the base took as long as one
	// of a PR five times slower (#100). CPU per call by the bench file's clock is the code's alone,
	// so the PR is slower on any machine, and the rule must find it.
	assert.deepEqual(
		work.base.map((s) => s.cpu_ns),
		Array(10).fill(1e6)
	);
	assert.deepEqual(
		work.pr.map((s) => s.cpu_ns),
		Array(10).fill(5e6)
	);
	assert.equal(work.verdicts.cpu_ns.regressed, true, JSON.stringify(work.verdicts.cpu_ns));
	// five rounds, then five more to confirm what looked changed: the order keeps alternating
	assert.equal(work.confirmed, 5);
	assert.equal(work.base.length, 10);
	assert.equal(work.pr.length, 10);
	assert.deepEqual(work.order, alternating(10));
	// every metric is judged by the no-overlap rule over all ten rounds
	assert.deepEqual(work.verdicts, judge_time(work.base, work.pr));
	assert.equal(work.verdicts.cpu_ns.prSamples!.length, 10);
	// The case that did not change is confirmed only when its first five rounds looked changed.
	// @why On a loaded machine they can: one side's five samples all below the other's (#100).
	const same = r.cases.find((c) => c.name === 'same')!;
	const first = judge_time(same.base.slice(0, 5), same.pr.slice(0, 5));
	const doubt = TIME_METRICS.some((m) => first[m].regressed || first[m].improved);
	assert.equal(same.confirmed, doubt ? 5 : undefined);
	assert.equal(same.base.length, doubt ? 10 : 5);
	assert.equal(same.pr.length, same.base.length);
	assert.deepEqual(same.order, alternating(same.base.length));
	assert.deepEqual(same.verdicts, judge_time(same.base, same.pr));
	assert.equal(same.verdicts.cpu_ns.regressed || same.verdicts.cpu_ns.improved, false);
});

test('real bytes: sampled V8 allocations per function; escape analysis shows as zero', async () => {
	const dir = temp_dir('heisenbench-bytes-');
	write_files(dir, {
		'lib.ts': LIB,
		'lib.bench.ts': bench_file(
			`bench('makes', () => lib.makes(16));\nbench('elided', () => lib.elided(16));\n`
		)
	});
	const r = await run_child<Array<CaseResult<BytesResult>>>(
		{
			kind: 'bytes',
			roots: [dir],
			files: [['lib.bench.ts']],
			options: { warm: 3000, runs: 2000 }
		},
		{ build: build_for(dir) }
	);
	const makes = r.find((c) => c.name === 'makes')!.result!;
	const f = makes.functions.find((x) => x.id === 'lib.ts > makes');
	assert.ok(f, JSON.stringify(makes));
	// 16 objects of 16 B and the array with its growing backing store
	assert.ok(f.bytes > 16 * 16, `makes allocates ${f.bytes} B per call`);
	assert.equal(f.line, 1);
	const elided = r.find((c) => c.name === 'elided')!.result!;
	const e = elided.functions.find((x) => x.id === 'lib.ts > elided');
	// Unelided, a call makes 16 objects of two fields: 320 B. Optimized, escape analysis removes
	// them all. What can still show is calls that ran before the optimized code was in: on a busy
	// runner the compiler thread finishes late, and 5% of the calls read 16 to 19 B. Elided is
	// most of it gone: under a quarter of what the objects weigh, and a tenth of what `makes` keeps.
	const unelided = 16 * object_bytes(2);
	assert.ok(!e || e.bytes < unelided / 4, `elided allocates ${e?.bytes} B per call`);
	assert.ok(!e || e.bytes * 10 < f.bytes, `elided ${e?.bytes} B per call, makes ${f.bytes}`);
});

const LEAKY = `const seen: Array<{ at: number }> = [];

export function remember(n: number): number {
	seen.push({ at: n });
	return seen.length;
}

function make_memo() {
	const cache = new Map<number, { v: number }>();
	return (k: number) => {
		let hit = cache.get(k);
		if (!hit) {
			hit = { v: k * 2 };
			cache.set(k, hit);
		}
		return hit.v;
	};
}

const memo = make_memo();
let next = 0;

export function memoized(): number {
	return memo(next++);
}

export function tidy(n: number): number {
	const local: Array<{ at: number }> = [];
	for (let i = 0; i < n; i++) local.push({ at: i });
	return local.length;
}

const bounded = make_memo();

export function bounded_memo(): number {
	return bounded(next++ % 8);
}
`;

test('leaks: growth across rounds, heap snapshot diff, retainer chain to the source line', async () => {
	const dir = temp_dir('heisenbench-leak-');
	write_files(dir, {
		'leaky.ts': LEAKY,
		'leaky.bench.ts': `import { bench } from ${JSON.stringify(BENCH_API)};
import * as m from './leaky.ts';
bench('array push', () => m.remember(1));
bench('closure cache', () => m.memoized());
bench('no leak', () => m.tidy(8));
bench('bounded cache', () => m.bounded_memo());
const kept: Array<{ at: number }> = [];
bench('held by the bench file', () => kept.push({ at: m.tidy(1) }));
`
	});
	const r = await run_child<Array<CaseResult<LeakResult>>>(
		{
			kind: 'leaks',
			roots: [dir],
			files: [['leaky.bench.ts']],
			options: { calls: 1000 }
		},
		{ build: build_for(dir) }
	);
	const by = (n: string) => {
		const c = r.find((x) => x.name === n)!;
		assert.equal(c.error, null, c.error ?? '');
		return c.result!;
	};
	const push = by('array push');
	assert.equal(push.leaked, true, JSON.stringify(push));
	assert.equal(push.retained!.type, 'Object');
	const { path, ...source } = push.source!;
	assert.deepEqual(source, {
		module: 'leaky.ts',
		package: null,
		function: 'remember',
		variable: 'seen',
		line: 1
	});
	assert.equal(path[0], 'seen');
	const cache = by('closure cache');
	assert.equal(cache.leaked, true, JSON.stringify(cache));
	assert.equal(cache.source?.variable, 'cache');
	assert.equal(cache.source?.line, 9);
	assert.equal(context_path(cache.source?.function ?? ''), 'make_memo > <anonymous>');
	assert.ok(cache.chain!.some((s) => s.edge_type === 'context' && s.edge === 'cache'));
	assert.equal(by('no leak').leaked, false);
	assert.equal(by('bounded cache').leaked, false);
	// The heap grows linearly, but no variable of a source module holds the objects.
	const harness = by('held by the bench file');
	assert.equal(harness.grows, true, JSON.stringify(harness));
	assert.equal(harness.leaked, false, JSON.stringify(harness));
	assert.equal(harness.source, null);
});

// Dependencies with a module-level cache: a CommonJS one and an ES module one that grow with every
// call (a key per call), and their clean twins (the same caches, bounded to twenty keys).
const DEP_FILES: Record<string, string> = {
	'node_modules/grow-cjs/package.json': JSON.stringify({ name: 'grow-cjs', version: '1.2.3' }),
	'node_modules/grow-cjs/index.js': `'use strict';
const names = new Map();
let next = 0;
exports.intern = function intern(s) {
	const key = s + ':' + next++;
	names.set(key, { key, at: next });
	return names.size;
};
`,
	'node_modules/grow-esm/package.json': JSON.stringify({
		name: 'grow-esm',
		version: '4.5.6',
		type: 'module',
		exports: './index.js'
	}),
	'node_modules/grow-esm/index.js': `const log = [];
export function record(n) {
	log.push({ n, at: log.length });
	return log.length;
}
`,
	'node_modules/tidy-cjs/package.json': JSON.stringify({ name: 'tidy-cjs', version: '1.2.3' }),
	'node_modules/tidy-cjs/index.js': `'use strict';
const names = new Map();
let next = 0;
exports.intern = function intern(s) {
	const key = s + ':' + (next++ % 20);
	if (!names.has(key)) names.set(key, { key, at: next });
	return names.size;
};
`,
	'node_modules/tidy-esm/package.json': JSON.stringify({
		name: 'tidy-esm',
		version: '4.5.6',
		type: 'module',
		exports: './index.js'
	}),
	'node_modules/tidy-esm/index.js': `const log = [];
export function record(n) {
	log.push({ n, at: log.length });
	if (log.length > 20) log.shift();
	return log.length;
}
`,
	'lib.ts': `import { intern } from 'grow-cjs';
import { record } from 'grow-esm';
import { intern as intern_tidy } from 'tidy-cjs';
import { record as record_tidy } from 'tidy-esm';

export const grow_cjs = (): number => intern('row');
export const grow_esm = (): number => record(1);
export const tidy_cjs = (): number => intern_tidy('row');
export const tidy_esm = (): number => record_tidy(1);
`
};

test('leaks inside dependencies: a module-level cache that grows is found, with its package', async () => {
	const dir = temp_dir('heisenbench-dep-leak-');
	write_files(dir, {
		...DEP_FILES,
		'lib.bench.ts': `import { bench } from ${JSON.stringify(BENCH_API)};
import * as m from './lib.ts';
bench('commonjs cache', () => m.grow_cjs());
bench('es module log', () => m.grow_esm());
bench('bounded commonjs cache', () => m.tidy_cjs());
bench('bounded es module log', () => m.tidy_esm());
`
	});
	const r = await run_child<Array<CaseResult<LeakResult>>>(
		{
			kind: 'leaks',
			roots: [dir],
			files: [['lib.bench.ts']],
			options: { calls: 1000 }
		},
		{ build: build_for(dir) }
	);
	const by = (n: string) => {
		const c = r.find((x) => x.name === n)!;
		assert.equal(c.error, null, c.error ?? '');
		return c.result!;
	};
	const cjs = by('commonjs cache');
	assert.equal(cjs.leaked, true, JSON.stringify(cjs));
	assert.equal(cjs.source?.package, 'grow-cjs@1.2.3');
	assert.equal(cjs.source?.module, 'grow-cjs@1.2.3/index.js');
	assert.equal(cjs.source?.variable, 'names');
	assert.equal(cjs.source?.function, 'intern');
	assert.equal(cjs.source?.line, 2);
	// how the variable holds them: the Map's table, then an entry
	assert.deepEqual(cjs.source?.path.slice(0, 2), ['names', 'table']);
	const esm = by('es module log');
	assert.equal(esm.leaked, true, JSON.stringify(esm));
	assert.equal(esm.source?.package, 'grow-esm@4.5.6');
	assert.equal(esm.source?.module, 'grow-esm@4.5.6/index.js');
	assert.equal(esm.source?.variable, 'log');
	assert.equal(esm.source?.function, 'record');
	assert.equal(esm.source?.line, 1);
	assert.match(esm.source?.path.join(' ') ?? '', /^log \[\d+\]$/);
	// The same caches bounded: the heap does not grow with the calls, nothing is a leak.
	for (const name of ['bounded commonjs cache', 'bounded es module log']) {
		const clean = by(name);
		assert.equal(clean.leaked, false, `${name}: ${JSON.stringify(clean)}`);
		assert.equal(clean.grows, false, `${name}: ${JSON.stringify(clean)}`);
	}
});

test('leak growth: above the A/A noise and linear in calls at N, 2N, 4N and 8N', () => {
	const at = (per_call: number[], start = 1e7) => [
		start,
		...per_call.map((p, i) => start + p * 1000 * [1, 2, 4, 8][i])
	];
	// a leak of 40 B a call, a backing store doubling on the way
	assert.equal(judge_growth(at([44, 38, 39, 39]), 1000, 4).grows, true);
	// a Map cache: its table doubles after the first N calls
	assert.equal(judge_growth(at([32, 89, 61, 75]), 1000, 4).grows, true);
	// noise: up 20 KB, then down
	const noisy = judge_growth([1e7, 1e7 + 20_000, 1e7 - 1_000, 1e7 + 18_000, 1e7 + 30_000], 1000, 4);
	assert.equal(noisy.grows, false);
	assert.equal(noisy.threshold, 5.13);
	// a cache that fills once in the first round: 30 KB, then flat
	assert.equal(
		judge_growth([1e7, 1e7 + 30_000, 1e7 + 30_000, 1e7 + 30_000, 1e7 + 30_000], 1000, 4).grows,
		false
	);
	// steady growth below the floor
	assert.equal(judge_growth(at([3, 3, 3, 3]), 1000, 4).grows, false);
	// growth that speeds up (code compiled late), not linear
	assert.equal(judge_growth(at([1, 2, 6, 12]), 1000, 4).grows, false);
});

test('CLI: heisenbench run --measure all, heisenbench time, heisenbench diff --time', async () => {
	const run = promisify(execFile);
	const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
	const base = temp_dir('heisenbench-cli-base-');
	const pr = temp_dir('heisenbench-cli-pr-');
	const body = `bench('work', () => lib.slow());\nbench('alloc', () => lib.makes(8));\n`;
	// `heisenbench time` times its own file: `work` on the bench file's CPU clock (OWN_CPU_CLOCK),
	// which the PR makes five times slower on any machine (#100).
	const timed = bench_file(`${OWN_CPU_CLOCK}bench('work', () => lib.work());\n`);
	write_files(base, {
		'lib.ts': LIB_CLOCKED,
		'lib.bench.ts': bench_file(body),
		'time.bench.ts': timed
	});
	write_files(pr, {
		'lib.ts': LIB_CLOCKED.replace('spin(20000)', 'spin(100000)').replace(
			'used_us += 1_000;',
			'used_us += 5_000;'
		),
		'lib.bench.ts': bench_file(body),
		'time.bench.ts': timed
	});
	const node = (args: string[], cwd: string) =>
		run(process.execPath, ['--no-warnings', cli, ...args], { cwd, maxBuffer: 1 << 26 });
	const quick = ['--time-ms', '40'];
	await node(
		['run', 'lib.bench.ts', '--root', base, '--out', 'r.json', '--measure', 'all', ...quick],
		base
	);
	await node(
		['run', 'lib.bench.ts', '--root', pr, '--out', 'r.json', '--measure', 'time', ...quick],
		pr
	);
	const report = JSON.parse(readFileSync(join(base, 'r.json'), 'utf8')) as Report;
	const alloc = report.cases.find((c) => c.name === 'alloc')!;
	// @why a short call can read p50 0 on a coarse clock (macOS): samples cannot be zeroed
	assert.ok(
		alloc.measure?.time && alloc.measure.time.samples > 0 && alloc.measure.time.p50_ns >= 0
	);
	assert.ok(
		alloc.measure?.bytes && alloc.measure.bytes.functions.some((f) => f.id === 'lib.ts > makes')
	);
	assert.equal(alloc.measure?.leak?.leaked, false);
	assert.ok(alloc.measure?.estimate && alloc.measure.estimate.ns > 0);
	assert.ok(alloc.measure.estimate.ratio !== null, 'measured time next to the estimate');

	const time_json = join(pr, 'time.json');
	await node(
		[
			'time',
			'time.bench.ts',
			'--base',
			base,
			'--pr',
			pr,
			'--repeats',
			'5',
			'--out',
			time_json,
			'--md',
			join(pr, 'time.md'),
			...quick
		],
		pr
	);
	const t = JSON.parse(readFileSync(time_json, 'utf8')) as TimeComparison;
	assert.equal(t.cases.find((c) => c.name === 'work')!.verdicts.cpu_ns.regressed, true);
	const md = readFileSync(join(pr, 'time.md'), 'utf8');
	assert.ok(md.includes('#### Time') && md.includes('`work`') && md.includes('⚠️'), md);

	const { stdout } = await node(
		['diff', join(base, 'r.json'), join(pr, 'r.json'), '--time', time_json],
		pr
	);
	assert.ok(stdout.includes('### Heisenbench: steps per function'));
	assert.ok(stdout.includes('#### Time'));
	assert.ok(stdout.includes('≈'), 'estimated ns next to the step delta');
});
