import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
	unstable: string[] = []
): { cases: blame.RegressedCase[]; ambiguous: string[] } {
	const diff = {
		cases: pairs.map(([base_steps, pr_steps]) => ({ name: 'small', base_steps, pr_steps })),
		unstable
	} as unknown as DiffResult;
	const report = { cases: head } as unknown as Report;
	const cases = blame.regressed_cases(diff, report);
	const split = (
		blame as unknown as {
			regressed_split?: (
				d: DiffResult,
				r: Report
			) => { cases: blame.RegressedCase[]; ambiguous: string[] };
		}
	).regressed_split;
	if (split === undefined) return { cases, ambiguous: ['(regressed_split is missing)'] };
	const got = split(diff, report);
	assert.deepEqual(got.cases, cases, 'regressed_cases is regressed_split less the ambiguous names');
	return got;
}

test('blame recounts the bench file whose case grew, not another file with a case of the same name', () => {
	const got = regressions(
		[
			[63, 63],
			[65, 6500]
		],
		[head_case('a.bench.ts', 63), head_case('b.bench.ts', 6500)]
	);
	assert.deepEqual(got, {
		cases: [{ name: 'small', file: 'b.bench.ts', base_steps: 65, pr_steps: 6500 }],
		ambiguous: []
	});
});

test('a case that is unstable in one bench file does not hide a stable regression of the same name in another', () => {
	const got = regressions(
		[
			[63, 63],
			[65, 6500]
		],
		[head_case('a.bench.ts', 63, false), head_case('b.bench.ts', 6500)],
		['small']
	);
	assert.deepEqual(got, {
		cases: [{ name: 'small', file: 'b.bench.ts', base_steps: 65, pr_steps: 6500 }],
		ambiguous: []
	});
});

test('a regression blame cannot place on one bench file is named as ambiguous, never guessed', () => {
	// both head cases count 6500: which one grew from 65 cannot be read from the diff
	const same_steps = regressions(
		[
			[6500, 6500],
			[65, 6500]
		],
		[head_case('a.bench.ts', 6500), head_case('b.bench.ts', 6500)]
	);
	assert.deepEqual(same_steps, { cases: [], ambiguous: ['small'] });
	// a pair is unstable, and either file's could be the one that is (on the base)
	const unstable = regressions(
		[
			[60, 6000],
			[65, 6500]
		],
		[head_case('a.bench.ts', 6000), head_case('b.bench.ts', 6500)],
		['small']
	);
	assert.deepEqual(unstable, { cases: [], ambiguous: ['small'] });
	// a's case is new (no pair) and unstable: it is not the unstable pair the diff names
	const new_unstable = regressions(
		[[65, 6500]],
		[head_case('a.bench.ts', 10, false), head_case('b.bench.ts', 6500)],
		['small']
	);
	assert.deepEqual(new_unstable.cases, []);
});

test('a regression whose name is unique is still found when its steps were recounted with other prices', () => {
	const got = regressions([[65, 6500]], [head_case('b.bench.ts', 6400)]);
	assert.deepEqual(got, {
		cases: [{ name: 'small', file: 'b.bench.ts', base_steps: 65, pr_steps: 6500 }],
		ambiguous: []
	});
});

test('a regression of a unique name is left out, not ambiguous, when its head or its base count is unstable', () => {
	// unstable on the head
	assert.deepEqual(regressions([[65, 6500]], [head_case('b.bench.ts', 6500, false)], ['small']), {
		cases: [],
		ambiguous: []
	});
	// stable on the head, so unstable on the base
	assert.deepEqual(regressions([[65, 6500]], [head_case('b.bench.ts', 6500)], ['small']), {
		cases: [],
		ambiguous: []
	});
});
