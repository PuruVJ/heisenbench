import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Report } from '../src/report.ts';
import { temp_dir, write_files } from './helpers.ts';

/*
 * A root that is not the real path (macOS `/tmp` is a link to `/private/tmp`, a checkout reached
 * through a link). Node loads every module by its real path, so a root compared as given matched
 * no module: the bytes layer charged nothing to the code and called it elided ("real 0 B"), the
 * leaks layer found growth held by no variable, and counted ids came out as `../real/lib.ts`.
 *
 * And code the plain-build layers cannot see (a source file outside the root, which the counting
 * build still counts) is unknown to them, never a measured 0 and never elided: a note in the case's
 * `measure.notes`, and the run still exits 0 (owner's decision, 2026-12-20).
 */

const run = promisify(execFile);
const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const BENCH_API = fileURLToPath(new URL('../src/bench.ts', import.meta.url));

const LIB = `export function make(n: number): number {
	const out: Array<{ a: number }> = [];
	for (let i = 0; i < n; i++) out.push({ a: i });
	return out.length;
}

const seen: Array<{ at: number }> = [];

export function remember(n: number): number {
	seen.push({ at: n });
	return seen.length;
}

function spin(n: number): number {
	let s = 0;
	for (let i = 0; i < n; i++) s = (s + i * 7) % 1013;
	return s;
}

export function busy(): number {
	return spin(100);
}
`;

const BENCH = `import { bench } from ${JSON.stringify(BENCH_API)};
import * as lib from './lib.ts';
bench('make', () => lib.make(1000));
bench('leak', () => lib.remember(1));
bench('private', () => lib.__heisenbench.spin(10));
`;

interface Ran {
	report: Report;
	code: number;
}

/** `heisenbench run <bench> --root <root> --out <out> ...flags`, from `cwd`; the report and exit code. */
async function heisenbench(cwd: string, root: string, flags: string[]): Promise<Ran> {
	const out = join(cwd, 'report.json');
	let code = 0;
	try {
		await run(
			process.execPath,
			['--no-warnings', CLI, 'run', 'lib.bench.ts', '--root', root, '--out', out, ...flags],
			{ cwd, maxBuffer: 1 << 26 }
		);
	} catch (e) {
		code = (e as { code?: number }).code ?? -1;
		if (code !== 1) throw e;
	}
	return { report: JSON.parse(readFileSync(out, 'utf8')) as Report, code };
}

/** A real directory with the files, and a symbolic link to it. */
function linked(files: Record<string, string>): { real: string; link: string } {
	const tmp = temp_dir('heisenbench-linked-');
	const real = join(tmp, 'real');
	mkdirSync(real);
	write_files(real, files);
	const link = join(tmp, 'link');
	symlinkSync(real, link, 'dir');
	return { real, link };
}

test('a root given through a symbolic link is measured as its real path: ids, real bytes, leaks, private bindings', async () => {
	const { real, link } = linked({ 'lib.ts': LIB, 'lib.bench.ts': BENCH });
	const flags = ['--measure', 'all', '--time-ms', '40'];
	const via_link = await heisenbench(link, link, flags);
	const via_real = await heisenbench(real, real, flags);
	const by = (r: Report, name: string) => r.cases.find((c) => c.name === name)!;

	// the counts are the same, under the same ids
	const counted = (r: Report) =>
		r.cases.map((c) => [c.name, c.functions.map((f) => [f.id, f.self_steps, f.bytes])]);
	assert.deepEqual(counted(via_link.report), counted(via_real.report));
	assert.ok(
		by(via_link.report, 'make').functions.some((f) => f.id === 'lib.ts > make'),
		JSON.stringify(by(via_link.report, 'make').functions.map((f) => f.id))
	);

	for (const r of [via_link, via_real]) {
		assert.equal(r.code, 0, JSON.stringify(r.report.cases.map((c) => c.measure?.errors)));
		// real bytes are charged to the function: not 0, not elided
		const make = by(r.report, 'make').measure?.bytes;
		const f = make?.functions.find((x) => x.id === 'lib.ts > make');
		assert.ok(f, JSON.stringify(make));
		assert.ok(f.real > f.estimated / 2, `make: estimated ${f.estimated} B, real ${f.real} B`);
		assert.equal(f.elided, false);
		// the leak is found, held by the module's variable
		const leak = by(r.report, 'leak').measure?.leak;
		assert.equal(leak?.leaked, true, JSON.stringify(leak));
		assert.equal(leak?.source?.module, 'lib.ts');
		assert.equal(leak?.source?.variable, 'seen');
		// the plain build exposes the private bindings of the modules under the root
		const time = by(r.report, 'private').measure;
		assert.equal(time?.errors, undefined, JSON.stringify(time?.errors));
		// @why a ~20 ns call can read p50 0 on a coarse clock (macOS): samples cannot be zeroed
		assert.ok(time?.time && time.time.samples > 0 && time.time.p50_ns >= 0);
	}
});

const SHARED = `export function make(n: number): number {
	const out: Array<{ a: number }> = [];
	for (let i = 0; i < n; i++) out.push({ a: i });
	return out.length;
}

const seen: Array<{ at: number }> = [];

export function remember(n: number): number {
	seen.push({ at: n });
	return seen.length;
}
`;

/** A root `project/` whose bench file runs code from `shared/`, a sibling outside the root. */
function outside(bench: string): string {
	const tmp = temp_dir('heisenbench-outside-');
	write_files(tmp, {
		'shared/lib.ts': SHARED,
		'project/lib.bench.ts': `import { bench } from ${JSON.stringify(BENCH_API)};
import * as lib from '../shared/lib.ts';
${bench}
`
	});
	return join(tmp, 'project');
}

test('real bytes of code outside the root are unknown to the bytes layer: never 0, never elided', async () => {
	const root = outside(`bench('make', () => lib.make(1000));`);
	const { report, code } = await heisenbench(root, root, ['--measure', 'bytes']);
	const c = report.cases[0];
	// the count sees the function (outside the root, it is named from the root)
	const counted = c.functions.find((f) => f.id === '../shared/lib.ts > make');
	assert.ok(counted && counted.bytes > 1000, JSON.stringify(c.functions.map((f) => f.id)));
	// the bytes layer cannot charge its allocations to it: unknown, noted, not a failure
	assert.equal(c.measure?.bytes ?? null, null, JSON.stringify(c.measure?.bytes));
	assert.match(c.measure?.notes?.bytes ?? '', /\.\.\/shared\/lib\.ts/);
	assert.match(c.measure?.notes?.bytes ?? '', /unknown/);
	assert.equal(c.measure?.errors, undefined);
	assert.equal(code, 0);
});

test('a leak held by code outside the root is unknown to the leaks layer, not "no leak"', async () => {
	const root = outside(`bench('leak', () => lib.remember(1));`);
	const { report, code } = await heisenbench(root, root, ['--measure', 'leaks']);
	const c = report.cases[0];
	assert.equal(c.measure?.leak ?? null, null, JSON.stringify(c.measure?.leak));
	assert.match(c.measure?.notes?.leaks ?? '', /\.\.\/shared\/lib\.ts/);
	assert.match(c.measure?.notes?.leaks ?? '', /unknown/);
	assert.equal(c.measure?.errors, undefined);
	assert.equal(code, 0);
});

test('a leak held by code outside the root is unknown even when a variable under the root holds a few new objects', async () => {
	const root = outside(`import * as own from './own.ts';
bench('leak', () => { own.keep_last(); lib.remember(1); });`);
	// one new object stays held by `last` under the root: too few for a leak of its own
	write_files(root, {
		'own.ts': `let n = 0;
let last: { at: number } | null = null;
export function keep_last(): number {
	last = { at: n++ };
	return last.at;
}
`
	});
	const { report, code } = await heisenbench(root, root, ['--measure', 'leaks']);
	const c = report.cases[0];
	assert.equal(c.measure?.leak ?? null, null, JSON.stringify(c.measure?.leak));
	assert.match(c.measure?.notes?.leaks ?? '', /\.\.\/shared\/lib\.ts/);
	assert.equal(c.measure?.errors, undefined);
	assert.equal(code, 0);
});
