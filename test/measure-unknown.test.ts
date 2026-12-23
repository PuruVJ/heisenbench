import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { CaseReport, Report } from '../src/report.ts';
import type { BytesResult } from '../src/measure/alloc.ts';
import { UNKNOWN_SHARE, unknown_bytes } from '../src/measure/elision.ts';
import { unknown_leak } from '../src/measure/leak.ts';
import { Attributor } from '../src/measure/attribute.ts';
import { run_child } from '../src/measure/spawn.ts';
import { build_for } from '../src/transform/env.ts';
import type { CaseResult } from '../src/measure/child.ts';
import { tree_files } from '../src/measure/cli.ts';
import { measure_diff } from '../src/measure/diff.ts';
import { render_measure } from '../src/measure/markdown.ts';
import type { DiffResult } from '../src/diff/index.ts';
import { temp_dir, write_files } from './helpers.ts';

/*
 * What the bytes and leaks layers cannot place is unknown (the case's `measure.notes`), never a
 * measured 0, an elided function or "no leak". The bars, at their edges, and every place a root
 * given through a symbolic link must be compared by its real path.
 */

const run = promisify(execFile);
const BENCH_API = fileURLToPath(new URL('../src/bench.ts', import.meta.url));
const src = (p: string) => JSON.stringify(fileURLToPath(new URL(`../src/${p}`, import.meta.url)));
const helpers = JSON.stringify(fileURLToPath(new URL('./helpers.ts', import.meta.url)));

/** A case whose count has functions in `lib.ts` only. */
const counted = { functions: [{ module: 'lib.ts' }] } as unknown as CaseReport;

/** A bytes result: `placed` charged to functions, `other`, and the unplaced bytes by module. */
function sampled(placed: number, other: number, unmatched: Record<string, number>): BytesResult {
	return {
		runs: 1000,
		bytes: placed,
		other,
		functions: [],
		unmatched: Object.entries(unmatched).map(([module, bytes]) => ({
			module,
			bytes,
			why: 'not read' as const
		}))
	};
}

test('the unknown share for real bytes is 1%, as the owner decided', () => {
	assert.equal(UNKNOWN_SHARE, 0.01);
});

test('real bytes stand as measured when exactly 1% of the sampled bytes are unplaced', () => {
	// 10 of 1000 sampled bytes per call in a counted module that no function took
	assert.equal(unknown_bytes(counted, sampled(900, 90, { 'lib.ts': 10 })), null);
	assert.equal(unknown_bytes(counted, sampled(1000, 0, {})), null);
});

test('real bytes are unknown when just over 1% of the sampled bytes are unplaced', () => {
	const why = unknown_bytes(counted, sampled(899.9, 90, { 'lib.ts': 10.1 }));
	assert.ok(why, 'unknown');
	assert.match(why, /^real bytes unknown: .*lib\.ts \(10\.1 B per call, not read\).*\(1\.01% of/);
});

test('bytes unplaced in a module the count has no function of do not make real bytes unknown', () => {
	// half of what was sampled, but in a module this case's count never entered
	assert.equal(unknown_bytes(counted, sampled(500, 0, { '../other/x.ts': 500 })), null);
	// they still count toward what was sampled: 10 unplaced of 1000 is 1%, not 2%
	assert.equal(
		unknown_bytes(counted, sampled(490, 0, { '../other/x.ts': 500, 'lib.ts': 10 })),
		null
	);
});

test('a leak held outside the root is unknown from exactly 1 object per 4 confirm calls, and not below', () => {
	const held = (n: number) => new Map([['../shared/lib.ts', n]]);
	const why = unknown_leak(held(500), 2000);
	assert.ok(why, 'unknown at the edge');
	assert.match(why, /^leak unknown: 500 objects .* \.\.\/shared\/lib\.ts, outside the root/);
	assert.equal(unknown_leak(held(499), 2000), null);
	assert.equal(unknown_leak(new Map(), 2000), null);
	// the module that holds the most is named
	const two = new Map([
		['../a.ts', 600],
		['../b.ts', 700]
	]);
	assert.match(unknown_leak(two, 2000) ?? '', /700 objects .* \.\.\/b\.ts/);
});

/** A real directory with the files, and a symbolic link to it. */
function linked(files: Record<string, string>): { real: string; link: string } {
	const tmp = temp_dir('heisenbench-unknown-');
	const real = join(tmp, 'real');
	mkdirSync(real);
	write_files(real, files);
	const link = join(tmp, 'link');
	symlinkSync(real, link, 'dir');
	return { real, link };
}

const LIB = `export function make(n: number): number {
	const out: Array<{ a: number }> = [];
	for (let i = 0; i < n; i++) out.push({ a: i });
	return out.length;
}

function spin(n: number): number {
	let s = 0;
	for (let i = 0; i < n; i++) s += i;
	return s;
}

export function busy(): number {
	return spin(3);
}
`;

test('the attributor compares a root given through a symbolic link by its real path', () => {
	const { real, link } = linked({ 'lib.ts': LIB });
	const a = new Attributor(link);
	// V8 names the script by the real path Node loaded it from
	const url = pathToFileURL(join(real, 'lib.ts')).href;
	assert.equal(a.wants(url), true);
	assert.equal(a.outside(url), false);
	assert.equal(a.module_of(url), 'lib.ts');
});

/** Run a module script with node; its stdout. */
async function script(dir: string, text: string): Promise<string> {
	write_files(dir, { 'script.mjs': text });
	const { stdout } = await run(process.execPath, ['--no-warnings', join(dir, 'script.mjs')], {
		cwd: dir
	});
	return stdout.trim();
}

test('the plain build registered on a root given through a symbolic link exposes its private bindings', async () => {
	const { link } = linked({ 'lib.ts': LIB });
	const out = await script(
		temp_dir('heisenbench-unknown-script-'),
		`import { pathToFileURL } from 'node:url';
import { register_plain } from ${src('measure/plain.ts')};
register_plain({ roots: [${JSON.stringify(link)}] });
const m = await import(pathToFileURL(${JSON.stringify(join(link, 'lib.ts'))}).href);
console.log(typeof m.__heisenbench?.spin);
`
	);
	assert.equal(out, 'function');
});

test('the counting loader registered on a root given through a symbolic link names modules from the real root', async () => {
	const { link } = linked({ 'lib.ts': LIB });
	const out = await script(
		temp_dir('heisenbench-unknown-script-'),
		`import { pathToFileURL } from 'node:url';
import { register_heisenbench } from ${src('loader/register.ts')};
import { measure } from ${helpers};
register_heisenbench({ root: ${JSON.stringify(link)} });
const m = await import(pathToFileURL(${JSON.stringify(join(link, 'lib.ts'))}).href);
const r = await measure(() => m.make(10));
console.log(JSON.stringify(r.functions.map((f) => f.id)));
`
	);
	assert.deepEqual(JSON.parse(out), ['lib.ts > make']);
});

test('heisenbench time names a bench file given by an absolute path through a link from the real root', () => {
	const { real, link } = linked({ 'lib.bench.ts': '' });
	assert.deepEqual(tree_files(real, [join(link, 'lib.bench.ts')]), ['lib.bench.ts']);
	assert.deepEqual(tree_files(real, ['lib.bench.ts']), ['lib.bench.ts']);
});

test('bytes sampled in a module under the root that the bytes layer cannot read are unmatched, not other', async () => {
	const dir = temp_dir('heisenbench-unread-');
	// the bench file overwrites lib.ts once it is loaded: the code runs, but the attributor, which
	// reads the file after sampling, cannot parse it
	write_files(dir, {
		'lib.ts': LIB,
		'lib.bench.ts': `import { writeFileSync } from 'node:fs';
import { bench } from ${JSON.stringify(BENCH_API)};
import * as lib from './lib.ts';
writeFileSync(new URL('./lib.ts', import.meta.url), 'export function ( {');
bench('make', () => lib.make(1000));
`
	});
	const [c] = await run_child<Array<CaseResult<BytesResult>>>(
		{
			kind: 'bytes',
			roots: [dir],
			files: [['lib.bench.ts']],
			options: { warm: 200, runs: 200 }
		},
		{ build: build_for(dir) }
	);
	assert.equal(c.error, null);
	const r = c.result!;
	const lib = r.unmatched.find((u) => u.module === 'lib.ts');
	assert.ok(lib && lib.why === 'not read', JSON.stringify(r.unmatched));
	// what `make` allocates (1000 objects and their array) is there, not in `other`
	assert.ok(lib.bytes > 16000, JSON.stringify(r));
	assert.ok(r.other < lib.bytes, JSON.stringify(r));
	assert.deepEqual(r.functions, []);
});

/** A one-case report whose case has `measure.notes`. */
function noted(notes: Record<string, string> | undefined, real: number): Report {
	return {
		schema: 'heisenbench-report/1',
		cases: [
			{
				name: 'make',
				file: 'lib.bench.ts',
				functions: [],
				measure: {
					...(notes ? { notes } : {}),
					...(notes?.bytes
						? {}
						: {
								bytes: {
									real,
									estimated: 16016,
									functions: [
										{ id: 'lib.ts > make', estimated: 16016, real, elided: false, lines: [] }
									]
								}
							})
				}
			}
		]
	} as unknown as Report;
}

/** A diff that adds 16016 B of allocations to `lib.ts > make` in case `make`. */
function adds_bytes(): DiffResult {
	const finding = {
		module: 'lib.ts',
		line: 3,
		delta: { allocations: 1000, bytes: 16016, steps: 0 }
	};
	return {
		changes: [
			{
				case: 'make',
				file: 'lib.bench.ts',
				module: 'lib.ts',
				function: 'make',
				base: null,
				delta: { bytes: 16016 },
				findings: [finding]
			}
		],
		findings: [finding],
		cases: [],
		failed_cases: [],
		missing_cases: { base: [], pr: [] }
	} as unknown as DiffResult;
}

test('a diff shows a case whose real bytes are unknown as unknown, never elided', () => {
	const why = 'real bytes unknown: the bytes layer sampled allocations in ../shared/lib.ts';
	// PR unknown
	const d = adds_bytes();
	d.measure = measure_diff(d, noted(undefined, 0), noted({ bytes: why }, 0), null);
	assert.deepEqual(d.measure.notes, [
		{ case: 'make', file: 'lib.bench.ts', layer: 'bytes', note: why }
	]);
	assert.equal(d.findings[0].elided, undefined);
	const md = render_measure(d).join('\n');
	assert.match(md, /\*\*Unknown\*\*/);
	assert.match(md, /- `make` \(bytes\): real bytes unknown: /);
	assert.doesNotMatch(md, /elides/);
	// base unknown: nothing to tell an elided allocation from
	const e = adds_bytes();
	e.measure = measure_diff(e, noted({ bytes: why }, 0), noted(undefined, 0), null);
	assert.equal(e.findings[0].elided, undefined);
	assert.equal(e.measure.notes, undefined);
	// both measured, real bytes did not grow: elided, as before
	const f = adds_bytes();
	f.measure = measure_diff(f, noted(undefined, 0), noted(undefined, 0), null);
	assert.equal(f.findings[0].elided, true);
	assert.equal('notes' in f.measure, false);
});
