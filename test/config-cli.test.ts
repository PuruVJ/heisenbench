import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Report } from '../src/report.ts';
import { CONFIG_FILE } from '../src/config.ts';
import { temp_dir, with_growing_limit, write_files } from './helpers.ts';

/*
 * heisenbench.config.ts as every command reads it: one test per key, each with the flag that wins
 * over it where there is one.
 */

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const BENCH_API = JSON.stringify(
	pathToFileURL(fileURLToPath(new URL('../src/bench.ts', import.meta.url))).href
);
const IMPORT = `import { defineConfig } from 'heisenbench/config';\n`;

function heisenbench(args: string[], cwd: string, timeout = 120_000) {
	const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', timeout });
	return { code: r.status, out: r.stdout, err: r.stderr };
}

function config(body: string): string {
	return `${IMPORT}export default defineConfig(${body});\n`;
}

function report(path: string): Report {
	return JSON.parse(readFileSync(path, 'utf8')) as Report;
}

/** A bench file with one case per name, each summing `n` numbers through `./src/sum.ts`. */
function bench_file(names: Record<string, number>, from = './src/sum.ts'): string {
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

const SUM =
	'export function sum(xs: number[]): number { let s = 0; for (const x of xs) s += x; return s; }\n';

test('config benches: run with no files counts every file the globs match, sorted; files given win; a glob that matches nothing names it', () => {
	const dir = temp_dir('heisenbench-config-benches-');
	write_files(dir, {
		'src/sum.ts': SUM,
		// written out of order, and one under node_modules that no glob may reach
		'bench/b.bench.ts': bench_file({ b: 4 }, '../src/sum.ts'),
		'bench/a.bench.ts': bench_file({ a: 2 }, '../src/sum.ts'),
		'more/c.bench.ts': bench_file({ c: 3 }, '../src/sum.ts'),
		'node_modules/x/d.bench.ts': bench_file({ d: 1 }, '../../src/sum.ts'),
		[CONFIG_FILE]: config(
			`{ benches: ['bench/*.bench.ts', 'more/**/*.bench.ts', '**/c.bench.ts'] }`
		)
	});
	const r = heisenbench(['run', '--out', 'all.json'], dir);
	assert.equal(r.code, 0, r.err);
	assert.deepEqual(
		report(join(dir, 'all.json')).cases.map((c) => [c.name, c.file]),
		[
			['a', 'bench/a.bench.ts'],
			['b', 'bench/b.bench.ts'],
			['c', 'more/c.bench.ts']
		]
	);
	// from a directory below the config: the same files, named from there
	const sub = heisenbench(['run', '--root', '..', '--out', '../sub.json'], join(dir, 'bench'));
	assert.equal(sub.code, 0, sub.err);
	assert.deepEqual(
		report(join(dir, 'sub.json')).cases.map((c) => c.name),
		['a', 'b', 'c']
	);
	// files on the command line win over the config's
	const one = heisenbench(['run', 'more/c.bench.ts', '--out', 'one.json'], dir);
	assert.equal(one.code, 0, one.err);
	assert.deepEqual(
		report(join(dir, 'one.json')).cases.map((c) => c.name),
		['c']
	);
	// a glob that would reach node_modules/x/d.bench.ts never does
	write_files(dir, { [CONFIG_FILE]: config(`{ benches: ['**/*.bench.ts'] }`) });
	const deep = heisenbench(['run', '--out', 'deep.json'], dir);
	assert.equal(deep.code, 0, deep.err);
	assert.deepEqual(
		report(join(dir, 'deep.json')).cases.map((c) => c.name),
		['a', 'b', 'c']
	);
	write_files(dir, {
		[CONFIG_FILE]: config(`{ benches: ['bench/*.bench.ts', 'nowhere/*.bench.ts'] }`)
	});
	const none = heisenbench(['run'], dir);
	assert.equal(none.code, 2);
	assert.match(none.err, /benches: no file matches nowhere\/\*\.bench\.ts/);
});

test('config import: every preload is loaded first, in the command and in the processes it starts; --import wins', () => {
	const dir = temp_dir('heisenbench-config-import-');
	write_files(dir, {
		'setup/a.ts': `(globalThis as any).__N = 3;\n`,
		'setup/b.ts': `(globalThis as any).__N = 5;\n`,
		'src/sum.ts': SUM,
		'x.bench.ts':
			`import { bench } from ${BENCH_API};\nimport { sum } from './src/sum.ts';\n` +
			`const n = (globalThis as any).__N;\nif (typeof n !== 'number') throw new Error('no preload');\n` +
			`bench('n=' + n, ({ xs }) => sum(xs), { setup: () => ({ xs: Array.from({ length: n }, (_, i) => i) }) });\n`,
		[CONFIG_FILE]: config(`{ import: ['./setup/a.ts'] }`)
	});
	// --measure bytes counts in a child process: it loads the preload too
	const r = heisenbench(['run', 'x.bench.ts', '--measure', 'bytes', '--out', 'a.json'], dir);
	assert.equal(r.code, 0, r.err + r.out);
	const a = report(join(dir, 'a.json'));
	assert.equal(a.cases[0]!.name, 'n=3');
	assert.ok(a.cases[0]!.measure?.bytes, 'the bytes child ran');
	const b = heisenbench(['run', 'x.bench.ts', '--import', 'setup/b.ts', '--out', 'b.json'], dir);
	assert.equal(b.code, 0, b.err);
	assert.equal(report(join(dir, 'b.json')).cases[0]!.name, 'n=5');
});

test('config import: a path with a space, or no such file, is a usage error that names the config file and the key; for --import it names the flag', () => {
	const dir = temp_dir('heisenbench-config-import-space-');
	write_files(dir, {
		'my setup/a.ts': `(globalThis as any).__N = 3;\n`,
		'src/sum.ts': SUM,
		'x.bench.ts': bench_file({ x: 2 }),
		[CONFIG_FILE]: config(`{ import: ['./my setup/a.ts'] }`)
	});
	const file = join(dir, CONFIG_FILE);
	const spaced = heisenbench(['run', 'x.bench.ts', '--out', 'a.json'], dir);
	assert.equal(spaced.code, 2, spaced.err);
	assert.match(
		spaced.err,
		new RegExp(`${RegExp.escape(file)}: import: \\./my setup/a\\.ts: a path with a space`)
	);
	write_files(dir, { [CONFIG_FILE]: config(`{ import: ['./setup/none.ts'] }`) });
	const missing = heisenbench(['run', 'x.bench.ts', '--out', 'a.json'], dir);
	assert.equal(missing.code, 2, missing.err);
	assert.match(
		missing.err,
		new RegExp(`${RegExp.escape(file)}: import: \\./setup/none\\.ts: no such file`)
	);
	// the flag names itself, as before
	const flag = heisenbench(
		['run', 'x.bench.ts', '--import', 'my setup/a.ts', '--out', 'a.json'],
		dir
	);
	assert.equal(flag.code, 2, flag.err);
	assert.match(flag.err, /--import my setup\/a\.ts: a path with a space/);
});

test('config alias: the code under test resolves aliased specifiers, paths as relative imports and packages by name, in every process', () => {
	const dir = temp_dir('heisenbench-config-alias-');
	write_files(dir, {
		'src/util/sum.ts': SUM,
		'src/util/index.ts': `export { sum } from './sum.ts';\n`,
		'node_modules/real-pkg/package.json': JSON.stringify({
			name: 'real-pkg',
			type: 'module',
			exports: './index.js'
		}),
		'node_modules/real-pkg/index.js': 'export const ten = 10;\n',
		'x.bench.ts':
			`import { bench } from ${BENCH_API};\n` +
			// a key and what is below it; no extension; a directory's index; a package
			`import { sum } from '@/util/sum';\nimport { sum as again } from '@/util';\nimport { ten } from 'fake-pkg';\n` +
			`bench('alias', ({ xs }) => sum(xs) + again(xs) + ten, { setup: () => ({ xs: [1, 2, 3] }) });\n`,
		[CONFIG_FILE]: config(`{ alias: { '@': './src', 'fake-pkg': 'real-pkg' } }`)
	});
	const r = heisenbench(['run', 'x.bench.ts', '--measure', 'bytes', '--out', 'r.json'], dir);
	assert.equal(r.code, 0, r.err + r.out);
	const c = report(join(dir, 'r.json')).cases[0]!;
	assert.equal(c.error, null);
	assert.ok(
		c.functions.some((f) => f.module === 'src/util/sum.ts'),
		'the aliased file is counted under its own path'
	);
	assert.ok(c.measure?.bytes, 'the bytes child resolved the alias too');
	// `@` does not match a scoped package
	write_files(dir, {
		'y.bench.ts': `import { bench } from ${BENCH_API};\nimport '@scope/nothing';\nbench('y', () => 1);\n`
	});
	const y = heisenbench(['run', 'y.bench.ts', '--out', 'y.json'], dir);
	assert.equal(y.code, 1);
	assert.match(report(join(dir, 'y.json')).load_errors![0]!.error, /@scope\/nothing/);
});

test('config conditions: packages resolve with them; --conditions wins', () => {
	const dir = temp_dir('heisenbench-config-conditions-');
	write_files(dir, {
		'node_modules/dual/package.json': JSON.stringify({
			name: 'dual',
			type: 'module',
			exports: { custom: './custom.js', other: './other.js', default: './default.js' }
		}),
		'node_modules/dual/custom.js': `export const which = 'custom';\n`,
		'node_modules/dual/other.js': `export const which = 'other';\n`,
		'node_modules/dual/default.js': `export const which = 'default';\n`,
		'x.bench.ts': `import { bench } from ${BENCH_API};\nimport { which } from 'dual';\nbench(which, () => which.length);\n`,
		[CONFIG_FILE]: config(`{ conditions: ['custom'] }`)
	});
	const a = heisenbench(['run', 'x.bench.ts', '--out', 'a.json'], dir);
	assert.equal(a.code, 0, a.err);
	assert.equal(report(join(dir, 'a.json')).cases[0]!.name, 'custom');
	const b = heisenbench(['run', 'x.bench.ts', '--conditions', 'other', '--out', 'b.json'], dir);
	assert.equal(b.code, 0, b.err);
	assert.equal(report(join(dir, 'b.json')).cases[0]!.name, 'other');
});

/** A case that reads every environment variable, and fails on one of Heisenbench's own. */
const ENV_CASE =
	`bench('env', () => {\n` +
	`\tlet n = 0;\n` +
	`\tfor (const k in process.env) {\n` +
	`\t\tif (k.startsWith('HEISENBENCH_')) throw new Error('the code under test sees ' + k);\n` +
	`\t\tn += k.length;\n` +
	`\t}\n` +
	`\treturn n;\n` +
	`});\n`;

test("config: Heisenbench's own environment variables never reach the code under test, so limits, isolate, alias and conditions count the same", () => {
	const dir = temp_dir('heisenbench-config-env-');
	write_files(dir, {
		'src/x.ts': 'export const x = 1;\n',
		'x.bench.ts': `import { bench } from ${BENCH_API};\nimport { x } from '@/x.ts';\n${ENV_CASE}`
	});
	const counts: Record<string, number> = {};
	for (const [name, body] of Object.entries({
		plain: `{ alias: { '@': './src' } }`,
		limits: `{ alias: { '@': './src' }, limits: { run: { timeoutMs: 600000 } } }`,
		isolate: `{ alias: { '@': './src' }, isolate: 'file' }`,
		conditions: `{ alias: { '@': './src' }, conditions: ['custom'] }`
	})) {
		write_files(dir, { [CONFIG_FILE]: config(body) });
		// --measure bytes: a child process runs the case too
		const r = heisenbench(
			['run', 'x.bench.ts', '--measure', 'bytes', '--out', `${name}.json`],
			dir
		);
		assert.equal(r.code, 0, `${name}: ${r.err}${r.out}`);
		const c = report(join(dir, `${name}.json`)).cases[0]!;
		assert.equal(c.error, null, name);
		assert.equal(c.measure?.errors, undefined, `${name}: ${JSON.stringify(c.measure?.errors)}`);
		counts[name] = c.totals.steps;
	}
	assert.deepEqual(counts, {
		plain: counts.plain,
		limits: counts.plain,
		isolate: counts.plain,
		conditions: counts.plain
	});
});

test('config define: a global read the config defines is its literal before counting, so the dead branch costs nothing', () => {
	const dir = temp_dir('heisenbench-config-define-');
	const lib =
		'export function work(xs: number[]): number {\n' +
		'\tlet s = 0;\n' +
		'\tfor (const x of xs) s += x;\n' +
		'\tif (__DEV__) {\n' +
		'\t\tfor (const x of xs) s += x * 0;\n' +
		'\t}\n' +
		"\treturn process.env.NODE_ENV === 'production' ? s : -s;\n" +
		'}\n';
	write_files(dir, {
		'lib.ts': lib,
		'x.bench.ts': `import { bench } from ${BENCH_API};\nimport { work } from './lib.ts';\nbench('work', ({ xs }) => work(xs), { setup: () => ({ xs: Array.from({ length: 50 }, (_, i) => i) }) });\n`
	});
	const steps = (define: string): { steps: number; lines: number[] } => {
		write_files(dir, { [CONFIG_FILE]: config(`{ define: ${define} }`) });
		const r = heisenbench(['run', 'x.bench.ts', '--out', 'r.json'], dir);
		assert.equal(r.code, 0, r.err + r.out);
		const c = report(join(dir, 'r.json')).cases[0]!;
		const lines = c.functions.flatMap((f) => f.lines.filter((l) => l.steps > 0).map((l) => l.line));
		return { steps: c.totals.steps, lines: [...new Set(lines)].sort((a, b) => a - b) };
	};
	// a string value is code: the string "production" is written as a JSON string
	const off = steps(`{ __DEV__: false, 'process.env.NODE_ENV': '"production"' }`);
	const on = steps(`{ __DEV__: true, 'process.env.NODE_ENV': JSON.stringify('production') }`);
	assert.ok(
		on.steps > off.steps,
		`the dev branch costs steps when on (${off.steps} -> ${on.steps})`
	);
	assert.ok(on.lines.includes(5) && !off.lines.includes(5), 'line 5 runs only with __DEV__ on');
	// without the define the global is not there: the case fails, it is not counted as cheap
	write_files(dir, { [CONFIG_FILE]: config(`{}`) });
	const none = heisenbench(['run', 'x.bench.ts', '--out', 'n.json'], dir);
	assert.equal(none.code, 1);
	assert.match(report(join(dir, 'n.json')).cases[0]!.error!, /__DEV__ is not defined/);
});

test('config define: CommonJS code and dependencies see it too, counted or not, in every build', () => {
	const dir = temp_dir('heisenbench-config-define-cjs-');
	const read = 'return [__DEV__, __LEVEL__];';
	write_files(dir, {
		'package.json': JSON.stringify({ name: 'p', private: true, type: 'module' }),
		'node_modules/esmdep/package.json': JSON.stringify({
			name: 'esmdep',
			version: '1.0.0',
			type: 'module',
			exports: './index.js'
		}),
		'node_modules/esmdep/index.js': `export function dev() { ${read} }\n`,
		// no "type": CommonJS
		'node_modules/cjsdep/package.json': JSON.stringify({ name: 'cjsdep', version: '1.0.0' }),
		'node_modules/cjsdep/index.js': `exports.dev = function () { ${read} };\n`,
		'src/local.cjs': `module.exports.dev = function () { ${read} };\n`,
		'src/required.cjs': `module.exports.dev = function () { ${read} };\n`,
		'x.bench.ts':
			`import { createRequire } from 'node:module';\nimport { bench } from ${BENCH_API};\n` +
			`import { dev as esm } from 'esmdep';\nimport cjs from 'cjsdep';\nimport local from './src/local.cjs';\n` +
			`const required = createRequire(import.meta.url)('./src/required.cjs');\n` +
			`bench('define', () => {\n` +
			`\tconst seen = JSON.stringify([esm(), cjs.dev(), local.dev(), required.dev()]);\n` +
			`\tif (seen !== '[[false,3],[false,3],[false,3],[false,3]]') throw new Error('saw ' + seen);\n` +
			`\treturn seen.length;\n` +
			`});\n`,
		[CONFIG_FILE]: config(`{ define: { __DEV__: false, __LEVEL__: 3 } }`)
	});
	for (const args of [
		['--deps', 'all', '--measure', 'time,bytes', '--time-ms', '20'],
		['--deps', 'none', '--measure', 'time', '--time-ms', '20']
	]) {
		const r = heisenbench(['run', 'x.bench.ts', ...args, '--out', 'r.json'], dir);
		const c = report(join(dir, 'r.json')).cases[0]!;
		assert.equal(c.error, null, args.join(' '));
		assert.equal(
			c.measure?.errors,
			undefined,
			`${args.join(' ')}: ${JSON.stringify(c.measure?.errors)}`
		);
		assert.equal(r.code, 0, r.err);
	}
	// the engine's own build
	const h = heisenbench(['health', 'x.bench.ts', '--out', 'h.json'], dir);
	assert.equal(h.code, 0, h.err + h.out);
	assert.doesNotMatch(h.out + h.err, /is not defined|saw \[/);
});

test("config: one config per run, from its root: every file is built with the run's config, whatever config sits nearer the file", () => {
	const outer = temp_dir('heisenbench-config-one-per-run-');
	// a config above the repository is never the run's
	write_files(outer, {
		[CONFIG_FILE]: config(`{ define: { __WHERE__: '"above the repository"' } }`)
	});
	const dir = join(outer, 'repo');
	write_files(dir, { 'package.json': '{}' });
	execFileSync('git', ['init', '-q'], { cwd: dir });
	write_files(dir, {
		'packages/b/src/where.ts':
			'export const where = (): string => __WHERE__ + import.meta.env.MODE;\n',
		[`packages/b/${CONFIG_FILE}`]: config(
			`{ define: { __WHERE__: '"b:"' }, importMetaEnv: { MODE: 'b' } }`
		),
		'x.bench.ts': `import { bench } from ${BENCH_API};\nimport { where } from './packages/b/src/where.ts';\nbench(where(), () => 1);\n`,
		[CONFIG_FILE]: config(`{ define: { __WHERE__: '"root:"' }, importMetaEnv: { MODE: 'root' } }`)
	});
	// --measure bytes: a child process builds the code the same way
	const r = heisenbench(['run', 'x.bench.ts', '--measure', 'bytes', '--out', 'r.json'], dir);
	assert.equal(r.code, 0, r.err + r.out);
	const c = report(join(dir, 'r.json')).cases[0]!;
	assert.equal(c.name, 'root:root', "b's file is built with the run's config, not b's own");
	assert.equal(c.measure?.errors, undefined);
	// --root picks the run's config, wherever the command runs
	write_files(dir, {
		'packages/b/x.bench.ts': `import { bench } from ${BENCH_API};\nimport { where } from './src/where.ts';\nbench(where(), () => 1);\n`
	});
	const b = heisenbench(
		['run', 'packages/b/x.bench.ts', '--root', 'packages/b', '--out', 'b.json'],
		dir
	);
	assert.equal(b.code, 0, b.err + b.out);
	assert.equal(report(join(dir, 'b.json')).cases[0]!.name, 'b:b');
	// with no config in the repository, the one above it is still not the run's
	rmSync(join(dir, CONFIG_FILE));
	const none = heisenbench(['run', 'x.bench.ts', '--out', 'n.json'], dir);
	assert.equal(none.code, 1);
	assert.match(report(join(dir, 'n.json')).load_errors![0]!.error, /__WHERE__ is not defined/);
});

test('config cache: run reuses unchanged counts from the config directory; --cache wins', () => {
	const dir = temp_dir('heisenbench-config-cache-');
	write_files(dir, {
		'src/sum.ts': SUM,
		'x.bench.ts': bench_file({ x: 5 }),
		[CONFIG_FILE]: config(`{ cache: '.cache/hb' }`)
	});
	const first = heisenbench(['run', 'x.bench.ts', '--out', 'a.json'], dir);
	assert.equal(first.code, 0, first.err);
	assert.match(first.out, /cache {4}0 reused, 1 counted/);
	assert.ok(existsSync(join(dir, '.cache/hb')), 'the cache is in the config directory');
	const again = heisenbench(['run', 'x.bench.ts', '--out', 'b.json'], dir);
	assert.match(again.out, /cache {4}1 reused, 0 counted/);
	assert.deepEqual(
		report(join(dir, 'b.json')).cases.map((c) => c.totals),
		report(join(dir, 'a.json')).cases.map((c) => c.totals)
	);
	const other = heisenbench(['run', 'x.bench.ts', '--cache', 'elsewhere', '--out', 'c.json'], dir);
	assert.match(other.out, /cache {4}0 reused, 1 counted/);
	assert.ok(existsSync(join(dir, 'elsewhere')));
});

test('config cache: a change of define or alias counts again; the same project in another folder reuses the counts', () => {
	const shared = join(temp_dir('heisenbench-config-cache-shared-'), 'cache');
	const project = (dir: string): void =>
		write_files(dir, {
			'src/sum.ts': SUM,
			'src/slow.ts':
				'export function sum(xs: number[]): number { let s = 0; for (const x of xs) for (const y of xs) s += x * y; return s; }\n',
			'lib.ts': `export function dev(): boolean { return __DEV__; }\n`,
			'x.bench.ts':
				`import { bench } from ${BENCH_API};\nimport { sum } from '@/sum.ts';\nimport { dev } from './lib.ts';\n` +
				`bench('x', ({ xs }) => (dev() ? 1 : 0) + sum(xs), { setup: () => ({ xs: [1, 2, 3, 4] }) });\n`,
			[CONFIG_FILE]: config(`{ define: { __DEV__: false }, alias: { '@': './src' } }`)
		});
	const run = (dir: string, out: string) => {
		const r = heisenbench(['run', 'x.bench.ts', '--cache', shared, '--out', out], dir);
		assert.equal(r.code, 0, r.err + r.out);
		return r.out;
	};
	const a = temp_dir('heisenbench-config-cache-a-');
	project(a);
	assert.match(run(a, 'first.json'), /cache {4}0 reused, 1 counted/);
	assert.match(run(a, 'again.json'), /cache {4}1 reused, 0 counted/);
	// the same project in another folder: every part of the key is named from the root
	const b = join(temp_dir('heisenbench-config-cache-b-'), 'deeper', 'checkout');
	project(b);
	assert.match(run(b, 'b.json'), /cache {4}1 reused, 0 counted/, 'another folder hits the cache');
	// another define value: the code is not the same, so it counts again
	write_files(a, {
		[CONFIG_FILE]: config(`{ define: { __DEV__: true }, alias: { '@': './src' } }`)
	});
	assert.match(
		run(a, 'define.json'),
		/cache {4}0 reused, 1 counted/,
		'a define change counts again'
	);
	// another alias target: other code is loaded, so it counts again
	write_files(a, {
		[CONFIG_FILE]: config(
			`{ define: { __DEV__: true }, alias: { '@/sum.ts': './src/slow.ts', '@': './src' } }`
		)
	});
	const slow = run(a, 'alias.json');
	assert.match(slow, /cache {4}0 reused, 1 counted/, 'an alias change counts again');
	assert.ok(
		report(join(a, 'alias.json')).cases[0]!.totals.steps >
			report(join(a, 'define.json')).cases[0]!.totals.steps,
		'the aliased code is what was counted'
	);
});

test('config outDir: reports go there without --out, made if missing; --out wins', () => {
	const dir = temp_dir('heisenbench-config-outdir-');
	write_files(dir, {
		'src/sum.ts': SUM,
		'x.bench.ts': bench_file({ x: 5 }),
		[CONFIG_FILE]: config(`{ outDir: 'reports/heisenbench' }`)
	});
	const r = heisenbench(['run', 'x.bench.ts'], dir);
	assert.equal(r.code, 0, r.err);
	assert.equal(
		report(join(dir, 'reports/heisenbench/heisenbench-report.json')).cases[0]!.name,
		'x'
	);
	assert.ok(!existsSync(join(dir, 'heisenbench-report.json')));
	// a layer writes its section into the same report
	const g = heisenbench(['growth', 'x.bench.ts'], dir);
	assert.equal(g.code, 0, g.err);
	assert.ok(report(join(dir, 'reports/heisenbench/heisenbench-report.json')).growth);
	const own = heisenbench(['run', 'x.bench.ts', '--out', 'mine.json'], dir);
	assert.equal(own.code, 0, own.err);
	assert.ok(existsSync(join(dir, 'mine.json')));
});

test("config isolate 'file': each bench file counts in a process of its own, and the report is the --append path's, byte for byte", () => {
	const dir = temp_dir('heisenbench-config-isolate-');
	execFileSync('git', ['init', '-q'], { cwd: dir });
	write_files(dir, {
		'src/sum.ts': SUM,
		// a.bench.ts leaves a global behind; in one process b.bench.ts would see it. Its env case
		// costs a step per variable: a variable of Heisenbench's own would show
		'a.bench.ts': bench_file({ a1: 3, a2: 30 }) + `(globalThis as any).__LEFT = 1;\n` + ENV_CASE,
		'b.bench.ts':
			bench_file({ b: 7 }) +
			`bench((globalThis as any).__LEFT === 1 ? 'b saw a' : 'b alone', () => 1);\n`,
		'c.bench.ts': `throw new Error('c does not load');\n`
	});
	const run = (args: string[]): void => {
		const r = heisenbench(['run', '--sha', 'fixed', ...args], dir);
		assert.ok(r.code === 0 || r.code === 1, r.err);
	};
	// the --append path, by hand
	run(['a.bench.ts', '--out', 'append.json']);
	run(['b.bench.ts', '--out', 'append.json', '--append']);
	run(['c.bench.ts', '--out', 'append.json', '--append']);
	write_files(dir, { [CONFIG_FILE]: config(`{ isolate: 'file', benches: ['*.bench.ts'] }`) });
	const r = heisenbench(['run', '--sha', 'fixed', '--out', 'isolated.json'], dir);
	assert.equal(r.code, 1, 'c did not load: the run fails');
	assert.match(r.out, /wrote isolated\.json: 5 cases from 3 file\(s\)/);
	assert.ok(!/appended to/.test(r.out), 'no scratch path is printed');
	assert.equal(
		readFileSync(join(dir, 'isolated.json'), 'utf8'),
		readFileSync(join(dir, 'append.json'), 'utf8')
	);
	const rep = report(join(dir, 'isolated.json'));
	assert.ok(rep.cases.some((c) => c.name === 'b alone'));
	assert.deepEqual(
		rep.load_errors!.map((e) => e.file),
		['c.bench.ts']
	);
	// it left no scratch directory
	assert.deepEqual(
		readdirSync(dir).filter((f) => f.startsWith('.heisenbench-isolate-')),
		[]
	);
	// and isolation is real: in one process b sees a's global
	write_files(dir, { [CONFIG_FILE]: config(`{}`) });
	run(['a.bench.ts', 'b.bench.ts', '--out', 'shared.json', '--state', 'fresh']);
	assert.ok(
		report(join(dir, 'shared.json')).cases.some((c) => c.name === 'b saw a'),
		"one process: b saw a's global"
	);
});

test("config isolate 'file': a file whose process dies before it writes is a load error that says so, and the run fails", () => {
	const dir = temp_dir('heisenbench-config-isolate-dies-');
	write_files(dir, {
		'src/sum.ts': SUM,
		'a.bench.ts': bench_file({ a: 3 }),
		'b.bench.ts': `process.kill(process.pid, 'SIGKILL');\n`,
		[CONFIG_FILE]: config(`{ isolate: 'file', benches: ['*.bench.ts'] }`)
	});
	const r = heisenbench(['run', '--out', 'r.json'], dir);
	assert.equal(r.code, 1);
	assert.match(
		r.err,
		/b\.bench\.ts: its process was killed \(SIGKILL\) before its cases were written/
	);
	const rep = report(join(dir, 'r.json'));
	assert.deepEqual(
		rep.cases.map((c) => c.name),
		['a']
	);
	assert.deepEqual(rep.load_errors, [
		{ file: 'b.bench.ts', error: 'its process was killed (SIGKILL) before its cases were written' }
	]);
});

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

/** A bench file that starts two processes (one in a process group of its own), writes their pids (whole, by a rename), and blocks forever. */
const HANG = (pids: string): string =>
	`import { spawn } from 'node:child_process';\nimport { renameSync, writeFileSync } from 'node:fs';\nimport { bench } from ${BENCH_API};\n` +
	`const keep = ['-e', 'setInterval(() => {}, 1000)'];\n` +
	`const a = spawn(process.execPath, keep, { stdio: 'ignore' });\n` +
	// like Heisenbench's own layer children: detached, out of the command's process group
	`const b = spawn(process.execPath, keep, { stdio: 'ignore', detached: true });\n` +
	// whole or not at all: a limit may kill it at any point
	`writeFileSync(${JSON.stringify(pids + '.part')}, JSON.stringify([process.pid, a.pid, b.pid]));\n` +
	`renameSync(${JSON.stringify(pids + '.part')}, ${JSON.stringify(pids)});\n` +
	`bench('never', () => 1);\n` +
	// blocks the thread: no timer of the process runs again, so nothing in it can exit on its own
	`Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);\n`;

async function gone(pids: number[]): Promise<number[]> {
	// a killed process is reaped by init a moment later
	for (let i = 0; i < 50; i++) {
		const left = pids.filter(alive);
		if (left.length === 0) return [];
		await new Promise((r) => setTimeout(r, 100));
	}
	return pids.filter(alive);
}

test(
	'config limits: a command past its limit fails, and no process it started survives, in any process group',
	{ skip: process.platform === 'win32', timeout: 600_000 },
	async () => {
		const dir = temp_dir('heisenbench-config-limits-');
		const pids = join(dir, 'pids.json');
		write_files(dir, { 'hang.bench.ts': HANG(pids) });
		await with_growing_limit(2000, async (ms) => {
			write_files(dir, { [CONFIG_FILE]: config(`{ limits: { run: { timeoutMs: ${ms} } } }`) });
			const t0 = performance.now();
			const r = heisenbench(['run', 'hang.bench.ts'], dir, ms + 120_000);
			const took = performance.now() - t0;
			assert.equal(r.code, 1, r.err);
			assert.match(
				r.err,
				new RegExp(
					`heisenbench run: stopped at the limit of ${ms} ms \\(limits\\.run\\.timeoutMs in .*heisenbench\\.config\\.ts\\), with every process it started`
				)
			);
			assert.ok(took >= ms, `stopped at ${Math.round(took)} ms, before its limit`);
			// stopped before the bench started: nothing of it to look for
			if (!existsSync(pids)) return false;
			// the bench started within the limit, so what is left (the kill, the exit) is quick
			assert.ok(took < 2 * ms + 30_000, `stopped near its limit, not ${Math.round(took)} ms`);
			const started = JSON.parse(readFileSync(pids, 'utf8')) as number[];
			assert.equal(started.length, 3);
			assert.deepEqual(await gone(started), [], 'every process it started is gone');
			return true;
		});
		// a limit on another command leaves run alone
		write_files(dir, {
			'ok.bench.ts': `import { bench } from ${BENCH_API};\nbench('ok', () => 1);\n`,
			[CONFIG_FILE]: config(`{ limits: { growth: { timeoutMs: 1 } } }`)
		});
		assert.equal(heisenbench(['run', 'ok.bench.ts'], dir).code, 0);
	}
);

test(
	'config limits with isolate: a file past its limit is a load error naming the limit, its processes are gone, the other files count',
	{ skip: process.platform === 'win32', timeout: 600_000 },
	async () => {
		const dir = temp_dir('heisenbench-config-limits-isolate-');
		const pids = join(dir, 'pids.json');
		write_files(dir, {
			'src/sum.ts': SUM,
			'a.bench.ts': bench_file({ a: 3 }),
			'b-hang.bench.ts': HANG(pids),
			'c.bench.ts': bench_file({ c: 4 })
		});
		await with_growing_limit(3000, async (ms) => {
			write_files(dir, {
				[CONFIG_FILE]: config(
					`{ benches: ['*.bench.ts'], isolate: 'file', limits: { run: { timeoutMs: ${ms} } } }`
				)
			});
			const r = heisenbench(['run', '--out', 'r.json'], dir, 3 * ms + 120_000);
			assert.equal(r.code, 1, r.err);
			assert.ok(
				r.err.includes(
					`heisenbench run: b-hang.bench.ts: stopped at the limit of ${ms} ms (limits.run.timeoutMs in `
				),
				r.err
			);
			const started = existsSync(pids);
			if (started) {
				assert.deepEqual(await gone(JSON.parse(readFileSync(pids, 'utf8')) as number[]), []);
				rmSync(pids);
			}
			// every file ran past the limit (each has it from its own start): no report
			if (!existsSync(join(dir, 'r.json'))) {
				assert.match(r.err, /heisenbench run: no file wrote a report/);
				return false;
			}
			const rep = report(join(dir, 'r.json'));
			rmSync(join(dir, 'r.json'));
			// a or c stopped too, or b before it started: the next limit is longer
			if (rep.load_errors!.length !== 1 || !started) return false;
			assert.deepEqual(
				rep.cases.map((c) => c.name),
				['a', 'c']
			);
			assert.deepEqual(rep.load_errors, [
				{
					file: 'b-hang.bench.ts',
					error: `stopped at the limit of ${ms} ms (limits.run.timeoutMs)`
				}
			]);
			return true;
		});
	}
);

/** Start the CLI without waiting for it; `done` settles when it exits. */
function start(args: string[], cwd: string) {
	const child = spawn(process.execPath, [CLI, ...args], { cwd, stdio: 'ignore' });
	const done = new Promise<void>((r) => child.once('exit', () => r()));
	return { child, done };
}

/** Wait until `file` holds `n` pids (one per line), or fail. */
async function pids_in(file: string, n: number): Promise<number[]> {
	for (let i = 0; i < 600; i++) {
		if (existsSync(file)) {
			const pids = readFileSync(file, 'utf8').split('\n').filter(Boolean).map(Number);
			if (pids.length >= n) return pids;
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	assert.fail(`${file} never held ${n} pids`);
}

test(
	'config limits: a SIGKILL of the supervising command leaves no process of its run alive, even one blocked in its thread',
	{ skip: process.platform === 'win32' },
	async () => {
		const dir = temp_dir('heisenbench-config-limits-sigkill-');
		const pids = join(dir, 'pids.json');
		write_files(dir, {
			'hang.bench.ts': HANG(pids),
			[CONFIG_FILE]: config(`{ limits: { run: { timeoutMs: 600000 } } }`)
		});
		const { child, done } = start(['run', 'hang.bench.ts'], dir);
		for (let i = 0; i < 600 && !existsSync(pids); i++) await new Promise((r) => setTimeout(r, 100));
		// the bench wrote its pids, then blocked: give it a moment to be inside Atomics.wait
		await new Promise((r) => setTimeout(r, 300));
		const started = JSON.parse(readFileSync(pids, 'utf8')) as number[];
		child.kill('SIGKILL');
		await done;
		assert.deepEqual(await gone(started), [], 'every process of the run is gone');
	}
);

test(
	"config isolate 'file': a SIGKILL of the command leaves no process of its files alive, even one blocked in its thread",
	{ skip: process.platform === 'win32' },
	async () => {
		const dir = temp_dir('heisenbench-config-isolate-sigkill-');
		const pids = join(dir, 'pids.json');
		write_files(dir, {
			'src/sum.ts': SUM,
			'a.bench.ts': bench_file({ a: 3 }),
			'b-hang.bench.ts': HANG(pids),
			[CONFIG_FILE]: config(`{ benches: ['*.bench.ts'], isolate: 'file' }`)
		});
		const { child, done } = start(['run', '--out', 'r.json'], dir);
		for (let i = 0; i < 600 && !existsSync(pids); i++) await new Promise((r) => setTimeout(r, 100));
		// the file's process wrote its pids, then blocked: give it a moment to be inside Atomics.wait
		await new Promise((r) => setTimeout(r, 300));
		const started = JSON.parse(readFileSync(pids, 'utf8')) as number[];
		child.kill('SIGKILL');
		await done;
		assert.deepEqual(await gone(started), [], 'every process of the run is gone');
	}
);

test(
	'config limits: Ctrl-C of the supervising command leaves no process of its run alive, a blocked layer child and its children included',
	{ skip: process.platform === 'win32' },
	async () => {
		const dir = temp_dir('heisenbench-config-limits-sigint-');
		const pids = join(dir, 'pids.txt');
		const marker = join(dir, 'loaded-once');
		// the command loads the bench file and goes on; the --measure bytes child that loads it
		// next starts two processes (one detached) and blocks its thread
		write_files(dir, {
			'hang.bench.ts':
				`import { spawn } from 'node:child_process';\nimport { appendFileSync, existsSync, writeFileSync } from 'node:fs';\nimport { bench } from ${BENCH_API};\n` +
				`appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n');\n` +
				`if (existsSync(${JSON.stringify(marker)})) {\n` +
				`\tconst keep = ['-e', 'setInterval(() => {}, 1000)'];\n` +
				`\tconst a = spawn(process.execPath, keep, { stdio: 'ignore' });\n` +
				`\tconst b = spawn(process.execPath, keep, { stdio: 'ignore', detached: true });\n` +
				`\tappendFileSync(${JSON.stringify(pids)}, a.pid + '\\n' + b.pid + '\\n');\n` +
				`\tAtomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);\n` +
				`} else writeFileSync(${JSON.stringify(marker)}, '');\n` +
				`bench('one', () => 1);\n`,
			[CONFIG_FILE]: config(`{ limits: { run: { timeoutMs: 600000 } } }`)
		});
		const { child, done } = start(['run', 'hang.bench.ts', '--measure', 'bytes'], dir);
		// the command, the bytes child, and the two it started
		const started = await pids_in(pids, 4);
		await new Promise((r) => setTimeout(r, 300));
		child.kill('SIGINT');
		await done;
		assert.deepEqual(await gone(started), [], 'every process of the run is gone');
	}
);

test('config: an unknown key fails every command with exit 2, naming the key; --help still works', () => {
	const dir = temp_dir('heisenbench-config-unknown-');
	write_files(dir, { [CONFIG_FILE]: config(`{ bencehs: ['x'] }`) });
	for (const args of [['run', '--help'], ['run', '-h'], ['--help'], ['gc', '--help']]) {
		const h = heisenbench(args, dir);
		assert.equal(h.code, 0, `${args.join(' ')}: ${h.err}`);
		assert.match(h.out, /heisenbench run/);
	}
	for (const args of [
		['run', 'x.bench.ts'],
		['diff', 'a.json', 'b.json'],
		['gc', '--root', '.']
	]) {
		const r = heisenbench(args, dir);
		assert.equal(r.code, 2, args.join(' '));
		assert.match(
			r.err,
			/unknown key bencehs \(known: alias, benches, cache, conditions, define, import, importMetaEnv, isolate, limits, outDir, pr, tests, unmeasured\)/
		);
	}
});

test('Heisenbench installed at a path with a space: every process it starts loads, with or without a config, alias and conditions included', () => {
	const pkg = fileURLToPath(new URL('..', import.meta.url));
	const install = join(temp_dir('heisenbench-spaced-'), 'sp head', 'heisenbench');
	mkdirSync(install, { recursive: true });
	for (const e of readdirSync(pkg))
		if (e === 'src' || e === 'calibration' || e.endsWith('.json'))
			cpSync(join(pkg, e), join(install, e), { recursive: true });
	symlinkSync(join(pkg, 'node_modules'), join(install, 'node_modules'), 'dir');
	const cli = join(install, 'src', 'cli.ts');
	const api = JSON.stringify(pathToFileURL(join(install, 'src', 'bench.ts')).href);
	const dir = temp_dir('heisenbench-spaced-project-');
	write_files(dir, {
		'src/sum.ts': SUM,
		'node_modules/cond-pkg/package.json': JSON.stringify({
			name: 'cond-pkg',
			type: 'module',
			exports: { '.': { custom: './custom.js', default: './plain.js' } }
		}),
		'node_modules/cond-pkg/custom.js': "export const which = 'custom';\n",
		'node_modules/cond-pkg/plain.js': "export const which = 'plain';\n",
		'a.bench.ts':
			`import { bench } from ${api};\nimport { sum } from './src/sum.ts';\n` +
			`bench('a', ({ xs }) => sum(xs), { setup: () => ({ xs: [1, 2, 3] }) });\n`,
		'b.bench.ts':
			`import { bench } from ${api};\nimport { sum } from '@/sum';\nimport { which } from 'cond-pkg';\n` +
			`bench('b', ({ xs }) => { if (which !== 'custom') throw new Error(which); return sum(xs); }, { setup: () => ({ xs: [1, 2, 3] }) });\n`
	});
	const run = (args: string[]) => {
		const r = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' });
		return { code: r.status, err: r.stderr + r.stdout };
	};
	// no config: the build settings still reach every child
	const plain = run(['run', 'a.bench.ts', '--measure', 'time,bytes', '--out', 'a.json']);
	assert.equal(plain.code, 0, plain.err);
	const a = report(join(dir, 'a.json')).cases[0]!;
	assert.equal(a.error, null);
	assert.ok(a.measure?.time && a.measure.bytes, JSON.stringify(a.measure));
	assert.equal(a.measure.errors, undefined, JSON.stringify(a.measure.errors));
	// alias and conditions from the config, in this process and the bytes child
	write_files(dir, {
		[CONFIG_FILE]: config(`{ alias: { '@': './src' }, conditions: ['custom'] }`)
	});
	const configured = run(['run', 'b.bench.ts', '--measure', 'bytes', '--out', 'b.json']);
	assert.equal(configured.code, 0, configured.err);
	const b = report(join(dir, 'b.json')).cases[0]!;
	assert.equal(b.error, null);
	assert.ok(b.measure?.bytes, JSON.stringify(b.measure));
	// --conditions too
	const flag = run(['run', 'b.bench.ts', '--conditions', 'custom', '--out', 'c.json']);
	assert.equal(flag.code, 0, flag.err);
});
