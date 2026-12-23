import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { run } from '../src/index.ts';
import type { Report } from '../src/report.ts';
import { app_lines } from '../src/app/diff.ts';
import type { AppReport } from '../src/app/types.ts';
import type { DiffResult } from '../src/diff/index.ts';
import { diff_search } from '../src/search/index.ts';
import type { SearchReport } from '../src/search/index.ts';
import { GROWTH_SCHEMA } from '../src/growth/index.ts';
import type { GrowthCase } from '../src/growth/index.ts';
import { rank_growth } from '../src/weight/rank.ts';
import type { MutationReport } from '../src/mutation/index.ts';
import * as blame from '../src/blame/index.ts';
import { temp_dir, write_files } from './helpers.ts';

/*
 * A case is its bench file plus its name (src/cases.ts): two bench files may each have a case
 * called `small`. Every place that keeps, replaces or pairs cases must tell them apart (#126).
 */

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const BENCH_API = JSON.stringify(
	pathToFileURL(fileURLToPath(new URL('../src/bench.ts', import.meta.url))).href
);
const POSIX = process.platform !== 'win32';

const SUM =
	'export function sum(xs: number[]): number { let s = 0; for (const x of xs) s += x; return s; }\n';

/** A bench file with one case per name, each summing `n` numbers. */
function bench_file(names: Record<string, number>): string {
	return (
		`import { bench } from ${BENCH_API};\nimport { sum } from './sum.ts';\n` +
		Object.entries(names)
			.map(
				([name, n]) =>
					`bench(${JSON.stringify(name)}, ({ xs }) => sum(xs), { setup: () => ({ xs: Array.from({ length: ${n} }, (_, i) => i) }) });\n`
			)
			.join('')
	);
}

function heisenbench(dir: string, args: string[]): void {
	const r = spawnSync(process.execPath, [CLI, ...args], {
		cwd: dir,
		encoding: 'utf8',
		timeout: 120_000
	});
	assert.equal(r.status, 0, `heisenbench ${args.join(' ')}\n${r.stdout}\n${r.stderr}`);
}

const keys = (r: { cases: Array<{ file: string; name: string }> }): string[] =>
	r.cases.map((c) => `${c.file} > ${c.name}`);

test('run --append keeps a case of another bench file that has the same name, and replaces the same file and name', () => {
	const dir = temp_dir('heisenbench-same-name-append-');
	write_files(dir, {
		'sum.ts': SUM,
		'a.bench.ts': bench_file({ small: 10 }),
		'b.bench.ts': bench_file({ small: 200 })
	});
	heisenbench(dir, ['run', 'a.bench.ts', '--out', 'r.json']);
	heisenbench(dir, ['run', 'b.bench.ts', '--out', 'r.json', '--append']);
	const both = JSON.parse(readFileSync(join(dir, 'r.json'), 'utf8')) as Report;
	assert.deepEqual(keys(both), ['a.bench.ts > small', 'b.bench.ts > small']);
	const a_steps = both.cases[0].totals.steps;
	const b_steps = both.cases[1].totals.steps;
	assert.ok(b_steps > a_steps, `b sums more numbers: ${b_steps} > ${a_steps}`);

	// a counted again with more numbers: its case is replaced, b's stays as it was
	write_files(dir, { 'a.bench.ts': bench_file({ small: 400 }) });
	heisenbench(dir, ['run', 'a.bench.ts', '--out', 'r.json', '--append']);
	const again = JSON.parse(readFileSync(join(dir, 'r.json'), 'utf8')) as Report;
	assert.deepEqual(keys(again), ['b.bench.ts > small', 'a.bench.ts > small']);
	assert.deepEqual(again.cases[0], both.cases[1]);
	assert.ok(again.cases[1].totals.steps > b_steps, 'the new count of a');
});

test(
	"run with isolate: 'file' keeps both cases when two bench files each have one called small",
	{ skip: !POSIX, timeout: 300_000 },
	async () => {
		const dir = temp_dir('heisenbench-same-name-isolate-');
		write_files(dir, {
			'sum.ts': SUM,
			'a.bench.ts': bench_file({ small: 10 }),
			'b.bench.ts': bench_file({ small: 200 })
		});
		const report = await run({ root: dir, benches: ['*.bench.ts'], isolate: 'file', sha: 'f' });
		assert.deepEqual(keys(report).sort(), ['a.bench.ts > small', 'b.bench.ts > small']);
	}
);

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

test('the app summary compares each phase with the same bench file and name on the base, not another file with the same name', () => {
	const side = (a: number, b: number) =>
		({
			cases: [app_case('a.app.ts', 'home', a), app_case('b.app.ts', 'home', b)]
		}) as unknown as AppReport;
	const d = { findings: [] } as unknown as DiffResult;
	// nothing changed
	assert.deepEqual(
		app_lines(d, side(100, 5000), side(100, 5000)).map((r) => r.delta),
		[0, 0]
	);
	// only a's phase changed
	assert.deepEqual(
		app_lines(d, side(100, 5000), side(300, 5000)).map((r) => r.delta),
		[200, 0]
	);
});

/** A searched case: its worst input costs `ratio` times its typical one. */
function searched(file: string, name: string, ratio: number) {
	return { name, file, typical: 100, worst: 100 * ratio, ratio, evals: 10, error: null };
}

test('the search diff compares each case with the same bench file and name on the base, not another file with the same name', () => {
	const report = (a: number, b: number) =>
		({
			cases: [searched('a.bench.ts', 'small', a), searched('b.bench.ts', 'small', b)]
		}) as unknown as SearchReport;
	// a was slow on the base already, b was not: nothing new
	assert.deepEqual(diff_search(report(10, 1), report(10, 1)), []);
	// a got a slow input, b was slow already: a is the finding
	const found = diff_search(report(1, 10), report(10, 10));
	assert.equal(found.length, 1);
	assert.match(found[0].text, /10x, base 1x/);
});

/** A growth case of `cls` whose top function is `fn`. */
function grown(file: string, name: string, cls: 'linear' | 'quadratic', fn: string): GrowthCase {
	const steps = cls === 'linear' ? [10, 20, 40] : [10, 40, 160];
	return {
		name,
		file,
		sizes: [1, 2, 4],
		input_sizes: [1, 2, 4],
		steps,
		stable: true,
		scaler: 'case',
		class: cls,
		exponent: cls === 'linear' ? 1 : 2,
		error: null,
		top: [{ id: `lib.ts > ${fn}`, steps, class: cls, exponent: cls === 'linear' ? 1 : 2 }]
	};
}

test('a growth finding is ranked by the top function of its own bench file, not of another file with a case of the same name', () => {
	const report = (a: 'linear' | 'quadratic', b: 'linear' | 'quadratic') =>
		({
			growth: {
				schema: GROWTH_SCHEMA,
				sizes: [1, 2, 4],
				cases: [grown('a.bench.ts', 'g', a, 'in_a'), grown('b.bench.ts', 'g', b, 'in_b')]
			}
		}) as unknown as Report;
	const ranked = rank_growth(report('linear', 'linear'), report('linear', 'quadratic'), null);
	assert.deepEqual(
		ranked.map((r) => r.function),
		['in_b']
	);
});

test('mutate reads the growth of each scaled case from its own bench file, not from another file with a case of the same name', () => {
	const dir = temp_dir('heisenbench-same-name-mutate-');
	const scaled = (name: string, call: string) =>
		`bench(${JSON.stringify(name)}, ({ xs }) => ${call}, {\n\tsetup: () => ({ xs: list(40) }),\n\tscale: (_ctx, k) => ({ xs: list(40 * k) })\n});\n`;
	const head = `import { bench } from ${BENCH_API};\nimport { sum_all, first } from './lib/work.ts';\nconst list = (n: number) => Array.from({ length: n }, (_, i) => i);\n`;
	write_files(dir, {
		'package.json': JSON.stringify({ name: 'planted', type: 'module' }),
		'lib/work.ts': `export function sum_all(xs: number[]): number {\n\tlet s = 0;\n\tfor (const x of xs) s += x;\n\treturn s;\n}\n\nexport function first(xs: number[]): number {\n\treturn xs[0];\n}\n`,
		// a's `grows` never runs sum_all: its growth is constant with or without a mutant of it
		'a.bench.ts': head + scaled('grows', 'first(xs)') + scaled('other', 'sum_all(xs)'),
		'b.bench.ts': head + scaled('grows', 'sum_all(xs)'),
		'sources.txt': 'lib/work.ts\n'
	});
	const out = join(dir, '..', 'same-name.mutation.json');
	const r = spawnSync(
		process.execPath,
		[
			CLI,
			'mutate',
			'a.bench.ts',
			'b.bench.ts',
			'--root',
			dir,
			'--list',
			join(dir, 'sources.txt'),
			'--sample',
			'all',
			'--jobs',
			'2',
			'--out',
			out
		],
		{ cwd: dir, encoding: 'utf8', timeout: 300_000 }
	);
	assert.equal(r.status, 0, `heisenbench mutate exited ${r.status}\n${r.stdout}\n${r.stderr}`);
	const report = JSON.parse(readFileSync(out, 'utf8')) as MutationReport;
	const q = report.functions
		.find((f) => f.path === 'sum_all')!
		.mutants.find((m) => m.operator === 'quadratic')!;
	assert.equal(q.status, 'caught');
	assert.deepEqual(q.growth, [
		{ case: 'other', base: 'linear', mutant: 'quadratic' },
		{ case: 'grows', base: 'linear', mutant: 'quadratic' }
	]);
});

/** A head case of `file` named `small` with `steps`, stable or not. */
function head_case(file: string, steps: number, stable = true) {
	return { file, name: 'small', error: null, stable, totals: { steps } };
}

/** The regressions blame would recount, and the names it could not place on one bench file. */
function regressions(
	pairs: Array<[number, number]>,
	head: ReturnType<typeof head_case>[],
	o: { unstable?: string[]; removed?: string[]; not_loaded?: string[]; recounted?: boolean } = {}
): { cases: blame.RegressedCase[]; ambiguous: string[] } {
	const diff = {
		cases: pairs.map(([base_steps, pr_steps]) => ({ name: 'small', base_steps, pr_steps })),
		unstable: o.unstable ?? [],
		failed: [],
		missing: { base: [], pr: o.removed ?? [] },
		recounted: o.recounted ? { prices: 'other' } : null,
		...(o.not_loaded && {
			did_not_run: {
				base: [],
				pr: [{ file: 'a.bench.ts', error: 'boom', cases: o.not_loaded }]
			}
		})
	} as unknown as DiffResult;
	const report = { cases: head } as unknown as Report;
	const got = blame.regressed_split(diff, report);
	assert.deepEqual(blame.regressed_cases(diff, report), got.cases, 'the public call agrees');
	return got;
}

test('a regression whose case name two bench files share is named as ambiguous, never placed on one file', () => {
	const got = regressions(
		[
			[63, 63],
			[65, 6500]
		],
		[head_case('a.bench.ts', 63), head_case('b.bench.ts', 6500)]
	);
	assert.deepEqual(got, { cases: [], ambiguous: ['small'] });
});

test('a shared case name stays ambiguous when one of its cases is unstable', () => {
	const got = regressions(
		[
			[63, 63],
			[65, 6500]
		],
		[head_case('a.bench.ts', 63, false), head_case('b.bench.ts', 6500)],
		{ unstable: ['small'] }
	);
	assert.deepEqual(got, { cases: [], ambiguous: ['small'] });
});

test("after a price recount, a regression of a shared name is ambiguous, never read from the other file's steps", () => {
	// b's recounted 6300 equals a's head count at the report's own prices
	const got = regressions(
		[
			[6000, 6000],
			[65, 6300]
		],
		[head_case('a.bench.ts', 6300), head_case('b.bench.ts', 6500)],
		{ recounted: true }
	);
	assert.deepEqual(got, { cases: [], ambiguous: ['small'] });
});

test('a case name two bench files shared on the base is ambiguous, even when the head has one', () => {
	// a's `small` was removed: the base had two cases of that name
	const got = regressions([[65, 6500]], [head_case('b.bench.ts', 6500)], { removed: ['small'] });
	assert.deepEqual(got, { cases: [], ambiguous: ['small'] });
	// a.bench.ts did not load on the head: its `small` is still a case of that name
	const not_loaded = regressions([[65, 6500]], [head_case('b.bench.ts', 6500)], {
		not_loaded: ['small']
	});
	assert.deepEqual(not_loaded, { cases: [], ambiguous: ['small'] });
});

test('a regression whose name is unique is still found when its steps were recounted with other prices', () => {
	const got = regressions([[65, 6500]], [head_case('b.bench.ts', 6400)], { recounted: true });
	assert.deepEqual(got, {
		cases: [{ name: 'small', file: 'b.bench.ts', base_steps: 65, pr_steps: 6500 }],
		ambiguous: []
	});
});

test('a regression of a unique name is left out, not ambiguous, when its head or its base count is unstable', () => {
	// unstable on the head
	const unstable = { unstable: ['small'] };
	assert.deepEqual(regressions([[65, 6500]], [head_case('b.bench.ts', 6500, false)], unstable), {
		cases: [],
		ambiguous: []
	});
	// stable on the head, so unstable on the base
	assert.deepEqual(regressions([[65, 6500]], [head_case('b.bench.ts', 6500)], unstable), {
		cases: [],
		ambiguous: []
	});
});

function git(dir: string, ...args: string[]): string {
	return execFileSync('git', args, {
		cwd: dir,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		env: {
			...process.env,
			GIT_AUTHOR_NAME: 't',
			GIT_AUTHOR_EMAIL: 't@t',
			GIT_COMMITTER_NAME: 't',
			GIT_COMMITTER_EMAIL: 't@t'
		}
	}).trim();
}

test('blame names the regressed cases it could not place on one bench file, in its text, --md and --out, and never says nothing got slower', () => {
	const dir = temp_dir('heisenbench-same-name-blame-');
	const lib = (rounds: number) =>
		`export function work(xs: number[]): number {\n\tlet s = 0;\n\tfor (let r = 0; r < ${rounds}; r++) for (const x of xs) s += x;\n\treturn s;\n}\n`;
	const bench = (f: string, extra = '') =>
		`import { bench } from ${BENCH_API};\nimport { work } from './${f}.ts';\nconst xs = Array.from({ length: 200 }, (_, i) => i);\nbench('small', () => work(xs));\n${extra}`;
	git(dir, 'init', '-q');
	const counted = (sha: string, side: string): string => {
		const out = join(dir, '..', `${sha}.${side}.json`);
		heisenbench(dir, ['run', 'a.bench.ts', 'b.bench.ts', '--out', out]);
		return out;
	};
	write_files(dir, {
		'package.json': JSON.stringify({ name: 'same-name', private: true, type: 'module' }),
		'a.ts': lib(1),
		'b.ts': lib(1),
		'a.bench.ts': bench('a'),
		// `solo` is a name only b has: it is blamed; `small` is not
		'b.bench.ts': bench('b', `bench('solo', () => work(xs));\n`)
	});
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'base');
	const b = git(dir, 'rev-parse', 'HEAD');
	const base = counted(b, 'base');
	// only b's cases get slower
	write_files(dir, { 'b.ts': lib(10) });
	git(dir, 'commit', '-q', '-am', 'head');
	const h = git(dir, 'rev-parse', 'HEAD');
	const pr = counted(h, 'pr');
	const out = join(dir, '..', `${h}.blame.json`);
	const md = join(dir, '..', `${h}.blame.md`);
	const blamed = (...extra: string[]) =>
		spawnSync(
			process.execPath,
			[CLI, 'blame', base, pr, '--root', dir, '--base', b, '--head', h, ...extra],
			{ cwd: dir, encoding: 'utf8', timeout: 120_000 }
		);
	const said =
		/1 regressed case could not be placed on one bench file \(more than one has a case of that name\): `small`; nothing was blamed for it/;
	const not_blamed =
		/`small` got slower, but more than one bench file has a case of that name: not blamed/;
	const read = () => ({
		md: readFileSync(md, 'utf8'),
		json: JSON.parse(readFileSync(out, 'utf8')) as blame.BlameResult & { ambiguous?: string[] }
	});
	// every regressed case ambiguous: nothing recounted, and never "no case got slower"
	const only = blamed('--filter', 'small', '--out', out, '--md', md);
	assert.equal(only.status, 0, only.stdout + only.stderr);
	assert.match(only.stdout, said);
	assert.doesNotMatch(only.stdout, /no case got slower/);
	let got = read();
	assert.deepEqual(got.json.cases, []);
	assert.deepEqual(got.json.ambiguous, ['small']);
	assert.match(got.md, not_blamed);
	// one blamed, one ambiguous: both in the result
	const both = blamed('--out', out, '--md', md);
	assert.equal(both.status, 0, both.stdout + both.stderr);
	assert.match(both.stdout, said);
	got = read();
	assert.deepEqual(
		got.json.cases.map((c) => c.case),
		['solo']
	);
	assert.deepEqual(got.json.ambiguous, ['small']);
	assert.match(got.md, not_blamed);
	assert.match(got.md, /solo/);
	// --filter applies to them too
	const other = blamed('--filter', 'other');
	assert.equal(other.status, 0, other.stdout + other.stderr);
	assert.doesNotMatch(other.stdout, /could not be placed/);
	assert.match(other.stdout, /no case got slower past the threshold/);
});

test('mutate counts a mutant loud when the case it slows has a name another bench file shares', () => {
	const dir = temp_dir('heisenbench-same-name-loud-');
	const head = `import { bench } from ${BENCH_API};\nconst xs = Array.from({ length: 2000 }, (_, i) => i);\n`;
	write_files(dir, {
		'package.json': JSON.stringify({ name: 'planted', type: 'module' }),
		'lib/work.ts': `export function spin(xs: number[]): number {\n\tlet s = 0;\n\tfor (const x of xs) s += x;\n\treturn s;\n}\n`,
		'a.bench.ts': `${head}import { spin } from './lib/work.ts';\nbench('small', () => spin(xs));\n`,
		// b's `small` runs spin too, on 10 numbers: both files are in the mutant's count, and only
		// a's case grows past blame's threshold, under a name b shares
		'b.bench.ts': `${head}import { spin } from './lib/work.ts';\nbench('small', () => spin(xs.slice(0, 10)));\n`,
		'sources.txt': 'lib/work.ts\n'
	});
	const out = join(dir, '..', 'loud.mutation.json');
	const r = spawnSync(
		process.execPath,
		[
			CLI,
			'mutate',
			'a.bench.ts',
			'b.bench.ts',
			'--root',
			dir,
			'--list',
			join(dir, 'sources.txt'),
			'--sample',
			'all',
			'--jobs',
			'2',
			'--out',
			out
		],
		{ cwd: dir, encoding: 'utf8', timeout: 300_000 }
	);
	assert.equal(r.status, 0, `heisenbench mutate exited ${r.status}\n${r.stdout}\n${r.stderr}`);
	const report = JSON.parse(readFileSync(out, 'utf8')) as MutationReport;
	const double = report.functions
		.find((f) => f.path === 'spin')!
		.mutants.find((m) => m.operator === 'double')!;
	assert.equal(double.status, 'caught');
	assert.equal(double.loud, true, 'a > small grew past blame’s threshold');
});
