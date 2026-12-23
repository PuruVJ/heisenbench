import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { diff_reports } from '../src/diff/index.ts';
import type { DiffResult } from '../src/diff/index.ts';
import { render_markdown } from '../src/diff/markdown.ts';
import { app_lines } from '../src/app/diff.ts';
import type { AppReport } from '../src/app/types.ts';
import { render_blame } from '../src/blame/markdown.ts';
import type { BlameResult, CaseBlame } from '../src/blame/index.ts';
import { compare_time, judge_time } from '../src/measure/time.ts';
import type { TimeComparison } from '../src/measure/time.ts';
import { render_time } from '../src/measure/markdown.ts';
import { change_key } from '../src/measure/diff.ts';
import { case_key } from '../src/cases.ts';
import { headline, render_upgrade } from '../src/upgrade/markdown.ts';
import type { BenchCase } from '../src/bench.ts';
import { odds_text } from '../src/models/feel.ts';
import { load_prices } from '../src/prices.ts';
import { upgrade_diff } from '../src/upgrade/index.ts';
import { rank_changes } from '../src/weight/rank.ts';
import type { CaseReport, FunctionReport, Report } from '../src/report.ts';
import { load_module, measure, temp_dir, write_files } from './helpers.ts';

/*
 * A case is its bench file plus its name (src/cases.ts): two bench files may each have a case
 * called `small`. The diff result, and everything built from it, names each case by both (#130).
 */

const A = 'a.bench.ts';
const B = 'b.bench.ts';
const key = (file: string, name = 'small') => case_key({ file, name });

function fn(module: string, path: string, self: number, bytes = 0): FunctionReport {
	return {
		id: `${module} > ${path}`,
		module,
		path,
		kind: 'function',
		line: 1,
		end_line: 4,
		calls: 1,
		self_steps: self,
		inclusive_steps: self,
		allocations: bytes > 0 ? 1 : 0,
		bytes,
		shape: [self],
		blocks: [
			{ id: `${module} > ${path} > block 0`, index: 0, line: 1, count: 1, price: self, steps: self }
		],
		sites: [],
		builtins: [],
		lines: [{ line: 2, steps: self, allocations: bytes > 0 ? 1 : 0, bytes }]
	};
}

function bench_case(
	file: string,
	functions: FunctionReport[],
	extra: Partial<CaseReport> = {}
): CaseReport {
	const steps = functions.reduce((n, f) => n + f.self_steps, 0);
	return {
		name: 'small',
		file,
		stable: true,
		timers: 0,
		runaway_timers: false,
		error: null,
		totals: { steps, allocations: 0, bytes: 0, calls: 0 },
		functions,
		edges: [],
		...extra
	};
}

function report(cases: CaseReport[]): Report {
	return {
		schema: 'heisenbench-report/1',
		prices: { version: 1, hash: 'h' },
		node: 'v26',
		git: { sha: null, prefix: '' },
		cases
	};
}

/**
 * Four bench files with a case called `small`: a's and b's change by different amounts (a also
 * renames a function), c's fails on the PR, and d's is gone from the PR.
 */
function four_files(): DiffResult {
	const base = report([
		bench_case(A, [fn('lib.ts', 'f', 10), fn('dep@1.0.0/x.js', 'd', 5), fn('lib.ts', 'h', 7)]),
		bench_case(B, [fn('lib.ts', 'f', 10), fn('dep@1.0.0/x.js', 'd', 5)]),
		bench_case('c.bench.ts', [fn('lib.ts', 'f', 10)]),
		bench_case('d.bench.ts', [fn('lib.ts', 'f', 10)])
	]);
	const pr = report([
		bench_case(A, [fn('lib.ts', 'f', 12), fn('dep@1.0.0/x.js', 'd', 6), fn('lib.ts', 'h2', 7)]),
		bench_case(B, [fn('lib.ts', 'f', 30), fn('dep@1.0.0/x.js', 'd', 9)], { stable: false }),
		bench_case('c.bench.ts', [], { error: 'boom' })
	]);
	return diff_reports(base, pr, { feel: null });
}

test('every row of the diff names its case by bench file and name, so two cases called small in different files are told apart', () => {
	const d = four_files();
	assert.deepEqual(
		d.cases.map((c) => [c.file, c.name, c.pr_steps - c.base_steps]),
		[
			[A, 'small', 3],
			[B, 'small', 24]
		]
	);
	assert.deepEqual(
		d.findings.map((f) => [f.file, f.case, f.function, f.delta.steps]),
		[
			[A, 'small', 'f', 2],
			[A, 'small', 'd', 1],
			[B, 'small', 'f', 20],
			[B, 'small', 'd', 4]
		]
	);
	assert.deepEqual(
		d.changes.map((c) => [c.file, c.function, c.delta.self_steps]),
		[
			[A, 'f', 2],
			[A, 'd', 1],
			[A, 'h2', 0],
			[B, 'f', 20],
			[B, 'd', 4]
		].filter(([, , steps]) => steps !== 0)
	);
	for (const c of d.changes)
		assert.deepEqual(
			c.findings.map((f) => f.file),
			c.findings.map(() => c.file)
		);
	assert.deepEqual(
		d.packages.map((p) => [p.file, p.package, p.pr_steps - p.base_steps]),
		[
			[A, 'own code', 2],
			[A, 'dep@1.0.0', 1],
			[B, 'own code', 20],
			[B, 'dep@1.0.0', 4]
		]
	);
	assert.deepEqual(d.renames, [{ file: A, case: 'small', from: 'lib.ts > h', to: 'lib.ts > h2' }]);
	// one list per fact, each case by its file and name
	assert.deepEqual(d.unstable, [{ file: B, name: 'small' }]);
	assert.deepEqual(d.failed, [{ file: 'c.bench.ts', name: 'small' }]);
	assert.deepEqual(d.missing, { base: [], pr: [{ file: 'd.bench.ts', name: 'small' }] });
	for (const doubled of ['unstable_cases', 'failed_cases', 'missing_cases'])
		assert.equal(doubled in d, false, doubled);
	assert.deepEqual(
		(d.summary ?? []).map((s) => [s.file, s.name]),
		[
			[B, 'small'],
			[A, 'small']
		]
	);
});

test('each ranked change names the bench file of its case', () => {
	const ranked = rank_changes(four_files(), null);
	assert.deepEqual(ranked.map((r) => [r.file, r.function, r.delta_per_call]).sort(), [
		[A, 'd', 1],
		[A, 'f', 2],
		[B, 'd', 4],
		[B, 'f', 20]
	]);
});

test('the PR comment shows the bench file of a case whose name another file also has', () => {
	const md = render_markdown(four_files());
	// the case table: one row per case, each with its own file
	assert.match(md, /\| a\.bench\.ts > small \| 22 → 25 \| \+3 \(\+13\.6%\) \|/);
	assert.match(md, /\| b\.bench\.ts > small \| 15 → 39 \| \+24 \(\+160\.0%\) \|/);
	// the function table and the package table
	assert.match(md, /\| a\.bench\.ts > small \| `lib\.ts > f` \| 10 → 12 \|/);
	assert.match(md, /\| b\.bench\.ts > small \| `lib\.ts > f` \| 10 → 30 \|/);
	assert.match(md, /\| b\.bench\.ts > small \| `dep@1\.0\.0` \| 5 → 9 \|/);
	assert.match(md, /\*\*Unstable\*\* [^\n]*`b\.bench\.ts > small`/);
	assert.match(md, /\*\*Failed\*\*: `c\.bench\.ts > small`/);
	assert.match(md, /Removed cases: `d\.bench\.ts > small`/);
});

test('a case whose name no other bench file has keeps its bare name in the PR comment', () => {
	const base = report([bench_case(A, [fn('lib.ts', 'f', 10)])]);
	const pr = report([bench_case(A, [fn('lib.ts', 'f', 12)])]);
	const md = render_markdown(diff_reports(base, pr, { feel: null }));
	assert.match(md, /\| small \| 10 → 12 \|/);
	assert.doesNotMatch(md, /a\.bench\.ts > small/);
});

test('a compared case and a failed case of one name each show their bench file in the PR comment', () => {
	const base = report([
		bench_case(A, [fn('lib.ts', 'f', 10)]),
		bench_case('c.bench.ts', [fn('lib.ts', 'f', 10)])
	]);
	const pr = report([
		bench_case(A, [fn('lib.ts', 'f', 12)]),
		bench_case('c.bench.ts', [], { error: 'boom' })
	]);
	const md = render_markdown(diff_reports(base, pr, { feel: null }));
	assert.match(md, /\| a\.bench\.ts > small \| 10 → 12 \|/);
	assert.match(md, /\*\*Failed\*\*: `c\.bench\.ts > small`/);
});

test('the time table shows the bench file of a timed case whose name a missing or failed case also has', () => {
	const stats = { p50_ns: 10, p99_ns: 12, mean_ns: 10, throughput: 1e8, cpu_ns: 10, samples: 64 };
	const t = {
		schema: 'heisenbench-time/1',
		repeats: 1,
		node: process.version,
		cases: [
			{
				name: 'small',
				file: A,
				order: ['base'],
				base: [stats],
				pr: [stats],
				verdicts: judge_time([stats], [stats])
			}
		],
		missing: { base: [], pr: [{ file: 'c.bench.ts', name: 'small' }] },
		errors: [{ name: 'small', file: 'd.bench.ts', side: 'pr', error: 'boom' }]
	} as unknown as TimeComparison;
	const md = render_time(t);
	assert.match(md, /\| `a\.bench\.ts > small` \|/);
	assert.match(md, /\*\*Failed\*\*: `d\.bench\.ts > small` \(pr\)/);
});

function wrap(cases: Array<[string, CaseReport]>): Report {
	const p = load_prices();
	return {
		schema: 'heisenbench-report/1',
		prices: { version: p.prices.version, hash: p.hash },
		node: process.version,
		git: { sha: null, prefix: '' },
		cases: cases.map(([file, c]) => ({ ...c, name: 'small', file }))
	};
}

test('each case called small gets its own odds and its own estimated ns, never the other file’s', async () => {
	const m = await load_module<{ walk: (n: number) => number }>(
		'export function walk(n: number) { let s = 0; for (let i = 0; i < n; i++) s += i % 7; return s; }'
	);
	const at = (n: number) => measure(() => m.walk(n));
	const [a0, a1, b0, b1] = [await at(20000), await at(80000), await at(20000), await at(22000)];
	const both = diff_reports(
		wrap([
			[A, a0],
			[B, b0]
		]),
		wrap([
			[A, a1],
			[B, b1]
		])
	);
	const only_a = diff_reports(wrap([[A, a0]]), wrap([[A, a1]]));
	const only_b = diff_reports(wrap([[B, b0]]), wrap([[B, b1]]));
	// the odds sit on each case's own row; `feel` says only which model guessed them
	const odds_a = only_a.cases[0].odds;
	const odds_b = only_b.cases[0].odds;
	assert.ok(odds_a !== undefined && odds_b !== undefined, JSON.stringify(only_a.cases));
	assert.notEqual(odds_text(odds_a), odds_text(odds_b), 'the two changes read differently');
	assert.deepEqual(
		both.cases.map((c) => [c.file, c.odds]),
		[
			[A, odds_a],
			[B, odds_b]
		]
	);
	assert.deepEqual(Object.keys(both.feel!).sort(), ['dataset', 'pairs']);

	// the weights' estimate per changed function, keyed by its case's file and name
	const ns_a = Object.entries(only_a.measure!.ns);
	const ns_b = Object.entries(only_b.measure!.ns);
	assert.equal(ns_a.length, 1, JSON.stringify(only_a.measure!.ns));
	const changed = (d: DiffResult) => d.changes.find((c) => c.delta.self_steps !== 0)!;
	assert.deepEqual(
		ns_a.map(([k]) => k),
		[change_key(changed(only_a))]
	);
	assert.ok(change_key(changed(only_a)).startsWith(`${case_key({ file: A, name: 'small' })} > `));
	assert.notEqual(ns_a[0][1], ns_b[0][1]);
	assert.deepEqual(both.measure!.ns, Object.fromEntries([...ns_a, ...ns_b]));
	// the committed ranges.json loads for the current prices: never an empty comparison
	const ranges = (d: DiffResult) => Object.keys(d.measure!.ranges ?? {});
	assert.ok(ranges(both).length === 2, `the range model keys both changes: ${ranges(both)}`);
	assert.deepEqual(ranges(both), [change_key(changed(only_a)), change_key(changed(only_b))]);

	const md = render_markdown(both);
	const row = (file: string) =>
		md.split('\n').find((l) => l.startsWith(`| ${key(file)} | `) && l.includes('%'));
	assert.ok(row(A)?.endsWith(` ${odds_text(odds_a)} |`), String(row(A)));
	assert.ok(row(B)?.endsWith(` ${odds_text(odds_b)} |`), String(row(B)));
});

test('a leak, a layer note and an elided allocation are read from the case of the same bench file', () => {
	const leak = { leaked: true } as NonNullable<NonNullable<CaseReport['measure']>['leak']>;
	const bytes = (real: number) => ({
		real,
		estimated: 100,
		functions: [{ id: 'lib.ts > f', estimated: 100, real, elided: false, lines: [] }]
	});
	const base = report([
		bench_case(A, [fn('lib.ts', 'f', 10)], { measure: { leak, bytes: bytes(0) } }),
		bench_case(B, [fn('lib.ts', 'f', 10)], { measure: { bytes: bytes(0) } })
	]);
	const pr = report([
		bench_case(A, [fn('lib.ts', 'f', 10, 400)], { measure: { leak, bytes: bytes(0) } }),
		bench_case(B, [fn('lib.ts', 'f', 10, 400)], {
			measure: {
				leak,
				bytes: bytes(400),
				notes: { leaks: 'could not read a module' },
				estimate: { time_led: true } as never
			}
		})
	]);
	const d = diff_reports(base, pr, { feel: null });
	assert.deepEqual(
		d.measure!.leaks.map((l) => [l.file, l.case, l.base_leaked]),
		[
			[A, 'small', true],
			[B, 'small', false]
		]
	);
	assert.deepEqual(
		d.measure!.notes?.map((n) => [n.file, n.case, n.layer]),
		[[B, 'small', 'leaks']]
	);
	assert.deepEqual(d.measure!.time_led, [{ file: B, name: 'small' }]);
	// a's real bytes did not grow (elided), b's did
	assert.deepEqual(
		d.findings.map((f) => [f.file, f.elided === true]),
		[
			[A, true],
			[B, false]
		]
	);
});

/** An app case: `steps` over one unit. */
function app_case(file: string, name: string, steps: number) {
	return {
		name,
		file,
		error: null,
		stable: true,
		totals: { steps },
		app: {
			scenario: name,
			side: 'server',
			unit: 'request',
			units: 1,
			label: 'GET /',
			unstable_functions: []
		}
	};
}

test('the app summary credits each phase with a line of its own bench file, never one of another file with a phase of the same name', () => {
	const side = (a: number, b: number) =>
		({
			cases: [app_case('a.app.ts', 'home', a), app_case('b.app.ts', 'home', b)]
		}) as unknown as AppReport;
	const finding = (file: string, module: string, steps: number) => ({
		file,
		case: 'home',
		kind: 'changed',
		module,
		function: 'f',
		line: 9,
		base: null,
		pr: null,
		delta: { steps, allocations: 0, bytes: 0 }
	});
	const d = {
		findings: [finding('a.app.ts', 'a/route.js', 200), finding('b.app.ts', 'b/route.js', 900)]
	} as unknown as DiffResult;
	const rows = app_lines(d, side(100, 100), side(300, 1000));
	assert.match(rows[0].line, /mostly `a\/route\.js:9`/);
	assert.match(rows[1].line, /mostly `b\/route\.js:9`/);
});

function blamed(file: string, extra: number, unit: number): CaseBlame {
	return {
		case: 'small',
		file,
		base_steps: 100,
		pr_steps: 100 + extra,
		status: 'found',
		note: null,
		anchors: { base: 100, head: 100 + extra },
		extra,
		explained: 1,
		revert: { units: [unit], complete: true, extra: 0 },
		apply: { units: [unit], complete: true, extra },
		shares: [],
		interacts: false,
		functions: [],
		invalid: 0
	} as unknown as CaseBlame;
}

test('blame shows each cause with the case of its own bench file when two files have a case called small', () => {
	const unit = (id: number, file: string) => ({ id, file, kind: 'edit', lines: [id, id] });
	const r = {
		units: [unit(0, 'lib/a.ts'), unit(1, 'lib/b.ts')],
		cases: [blamed(A, 50, 0), blamed(B, 900, 1)],
		groups: [
			{ cases: ['small'], files: [A], revert: [0], apply: [0] },
			{ cases: ['small'], files: [B], revert: [1], apply: [1] }
		],
		recounts: [],
		spent: { recounts: 2, reused: 0, ms: 0 },
		budget: { recounts: 10, ms: 1000 },
		exhausted: false
	} as unknown as BlameResult;
	const md = render_blame(r);
	assert.match(
		md,
		/\*\*\+50\.0%\*\* in `a\.bench\.ts > small` \(\+50 steps\) comes from this change in `lib\/a\.ts` L0/
	);
	assert.match(
		md,
		/\*\*\+900\.0%\*\* in `b\.bench\.ts > small` \(\+900 steps\) comes from this change in `lib\/b\.ts` L1/
	);
});

test(
	'the time comparison names each timed case and each missing case by its bench file',
	{ timeout: 60_000 },
	async () => {
		const c = (file: string): BenchCase => ({ name: 'small', file, fn: () => 1 + 1 });
		const t = await compare_time([c(A), c(B)], [c(B)], {
			repeats: 1,
			confirm: 0,
			time_ms: 10,
			warmup_ms: 5,
			cpu: false
		});
		assert.deepEqual(
			t.cases.map((x) => [x.file, x.name]),
			[[B, 'small']]
		);
		assert.deepEqual(t.missing, { base: [], pr: [{ file: A, name: 'small' }] });
		assert.equal('missing_cases' in t, false);
	}
);

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const FIXTURE = fileURLToPath(new URL('./fixtures/upgrade/', import.meta.url));
const BENCH_API = JSON.stringify(
	pathToFileURL(fileURLToPath(new URL('../src/bench.ts', import.meta.url))).href
);

/** A bench file whose case `words` counts the words of `n` words with the dependency. */
const words_bench = (n: number) =>
	[
		`import { bench } from ${BENCH_API};`,
		"import { count_words } from 'slowdep';",
		'',
		"bench('words', ({ text }) => count_words(text), {",
		`\tsetup: () => ({ text: Array.from({ length: ${n} }, (_, i) => 'w' + (i % 7)).join(' ') })`,
		'});',
		''
	].join('\n');

test(
	'an upgrade lists, for each case called words, only the changes and packages of its own bench file',
	{ timeout: 600_000 },
	async () => {
		const dir = temp_dir('heisenbench-upgrade-same-name-');
		const checkout = (root: string, version: string) => {
			write_files(root, {
				'package.json': JSON.stringify({
					name: 'same-name-app',
					type: 'module',
					dependencies: { slowdep: 'file:../slowdep' }
				}),
				'a.bench.ts': words_bench(20),
				'b.bench.ts': words_bench(200)
			});
			cpSync(join(FIXTURE, `slowdep-${version}`), join(root, 'node_modules', 'slowdep'), {
				recursive: true
			});
		};
		const count = (root: string, out: string): Report => {
			const r = spawnSync(
				process.execPath,
				[CLI, 'run', 'a.bench.ts', 'b.bench.ts', '--root', root, '--out', out],
				{
					cwd: root,
					encoding: 'utf8',
					timeout: 300_000
				}
			);
			assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
			return JSON.parse(readFileSync(out, 'utf8')) as Report;
		};
		const base_root = join(dir, 'base');
		const root = join(dir, 'head');
		checkout(base_root, '1.0.0');
		checkout(root, '1.1.0');
		const base = count(base_root, join(dir, 'base.json'));
		const pr = count(root, join(dir, 'pr.json'));
		const result = await upgrade_diff({ base, pr, root, base_root, work: join(dir, 'work') });
		assert.deepEqual(result.cases.map((c) => [c.file, c.case]).sort(), [
			[A, 'words'],
			[B, 'words']
		]);
		const [x, y] = result.cases;
		assert.notEqual(x.delta, y.delta, 'the two cases count different texts');
		for (const c of result.cases) {
			assert.deepEqual(c.by_package, [{ package: 'slowdep@1.1.0', delta: c.delta }], c.file);
			// the entry's old steps are its own case's, not the other file's
			const old = base.cases
				.find((x) => x.file === c.file)!
				.functions.find((f) => f.path === 'count_words')!;
			assert.deepEqual(
				c.entries.slowdep.map((e) => e.old_inclusive),
				[old.inclusive_steps],
				c.file
			);
			const self = c.functions.reduce((n, f) => n + f.delta_self_steps, 0);
			assert.ok(Math.abs(self - c.delta) < 1e-6, `${c.file}: ${self} is ${c.delta}`);
		}
		// the comment names each `words` by its file: two rows that read the same say nothing
		const md = render_upgrade(result);
		for (const file of [A, B]) {
			const c = result.cases.find((x) => x.file === file)!;
			assert.ok(md.includes(headline(result, c)), md);
			assert.ok(headline(result, c).includes(`makes \`${file} > words\``), headline(result, c));
			assert.ok(md.includes(`| \`${file} > words\` | \`slowdep`), md);
		}
	}
);
