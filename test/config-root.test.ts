import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CONFIG_FILE } from '../src/config.ts';
import { temp_dir, write_files } from './helpers.ts';

/*
 * One config per run, found from the run's root, wherever the process runs. Every entry that
 * takes a root, called from a folder with a config of its own, builds with the root's config, in
 * its own process and in every process it starts. The root's config sits above the root (at the
 * git top level), so a scratch copy of the root does not hold it either.
 */

const SRC = (p: string) =>
	JSON.stringify(pathToFileURL(fileURLToPath(new URL(`../src/${p}`, import.meta.url))).href);
const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const IMPORT = `import { defineConfig } from 'heisenbench/config';\n`;

/** What the code reads under the root's config. */
const WANT = 'proj:true';

const LIB = `export function mode(): string {
	return import.meta.env.MODE + ':' + String(__DEV__);
}

export function sum(xs: number[]): number {
	let s = 0;
	for (const x of xs) s += x;
	return s;
}
`;

const BENCH = `import { bench } from ${SRC('bench.ts')};
import { mode, sum } from './src/lib.ts';

bench('built with the root config', ({ xs }) => {
	const m = mode();
	if (m !== ${JSON.stringify(WANT)}) throw new Error('another build: ' + m);
	return sum(xs);
}, { setup: () => ({ xs: Array.from({ length: 8 }, (_, i) => i) }) });
`;

interface Fixture {
	/** The git top level: the root's config. */
	top: string;
	/** The run's root, below it. */
	root: string;
	/** Where every entry is called from: a folder with a config that says something else. */
	cwd: string;
	/** `heisenbench run` of the root, from the root. */
	report: string;
}

let fixture: Fixture | null = null;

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

function project(): Fixture {
	if (fixture) return fixture;
	const top = temp_dir('hb-config-root-');
	const root = join(top, 'pkg');
	write_files(top, {
		[CONFIG_FILE]: `${IMPORT}export default defineConfig({ importMetaEnv: { MODE: 'proj' }, define: { __DEV__: true } });\n`,
		'pkg/package.json': JSON.stringify({ name: 'config-root', private: true, type: 'module' }),
		'pkg/src/lib.ts': LIB,
		'pkg/src/plain.js': LIB.replace(/: string/g, '').replace(/\(xs: number\[\]\): number/, '(xs)'),
		'pkg/lib.bench.ts': BENCH
	});
	git(top, 'init', '-q');
	git(top, 'add', '-A');
	git(top, 'commit', '-q', '-m', 'base');
	const cwd = temp_dir('hb-config-elsewhere-');
	write_files(cwd, {
		[CONFIG_FILE]: `${IMPORT}export default defineConfig({ importMetaEnv: { MODE: 'cwd' } });\n`
	});
	const report = join(top, 'base.json');
	const r = spawnSync(process.execPath, [CLI, 'run', 'lib.bench.ts', '--out', report], {
		cwd: root,
		encoding: 'utf8'
	});
	assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
	fixture = { top, root, cwd, report };
	return fixture;
}

/**
 * Run `body` (an async function body with `root`, `file`, `report` in scope) in a process of
 * its own, started in the folder with the other config. It prints what it found.
 */
function call(name: string, imports: string, body: string): string {
	const f = project();
	const dir = join(f.top, 'scripts');
	mkdirSync(dir, { recursive: true });
	const script = join(dir, `${name}.ts`);
	writeFileSync(
		script,
		`${imports}
import { readFileSync } from 'node:fs';
const root = ${JSON.stringify(f.root)};
const file = ${JSON.stringify(join(f.root, 'lib.bench.ts'))};
const report = () => JSON.parse(readFileSync(${JSON.stringify(f.report)}, 'utf8'));
const out = await (async () => {
${body}
})();
console.log(typeof out === 'string' ? out : JSON.stringify(out));
`
	);
	const r = spawnSync(process.execPath, ['--no-warnings', script], {
		cwd: f.cwd,
		encoding: 'utf8',
		timeout: 300_000
	});
	assert.equal(r.status, 0, `${name} exited ${r.status}\n${r.stdout}\n${r.stderr}`);
	return r.stdout.trim();
}

/** What an entry printed: it never saw another build than the root's. */
function root_build(name: string, out: string): void {
	assert.doesNotMatch(out, /another build|is not defined/, `${name}: ${out.slice(0, 2000)}`);
	assert.match(out, /built with the root config/, `${name} ran no case: ${out.slice(0, 2000)}`);
}

test('config root: runBenches builds with the config of its root, from any folder', () => {
	const out = call(
		'run',
		`import { run_benches } from ${SRC('runner.ts')};`,
		`const r = await run_benches({ files: [file], root, sha: null });
	return r.cases.map((c) => [c.name, c.error]);`
	);
	assert.equal(out, JSON.stringify([['built with the root config', null]]));
});

test('config root: registerHeisenbench builds every module it loads with its root config, from any folder', () => {
	const out = call(
		'register',
		`import { register_heisenbench } from ${SRC('loader/register.ts')};`,
		`register_heisenbench({ root });
	const lib = await import(${JSON.stringify(pathToFileURL(join(project().root, 'src/lib.ts')).href)});
	const plain = await import(${JSON.stringify(pathToFileURL(join(project().root, 'src/plain.js')).href)});
	return lib.mode() + ' ' + plain.mode();`
	);
	assert.equal(out, `${WANT} ${WANT}`);
});

test('config root: heisenbench/hooks (module.register) builds with the root config it is given, from any folder', () => {
	const out = call(
		'hooks',
		`import { register } from 'node:module';`,
		`register(${SRC('loader/hooks.ts')}, import.meta.url, { data: { root } });
	const lib = await import(${JSON.stringify(pathToFileURL(join(project().root, 'src/lib.ts')).href)});
	return lib.mode();`
	);
	assert.equal(out, WANT);
});

test('config root: measureLayers builds every layer child with the config of its root, from any folder', () => {
	const out = call(
		'measure',
		`import { measure_layers } from ${SRC('measure/index.ts')};`,
		`const r = report();
	await measure_layers(r, {
		root,
		files: [file],
		layers: ['time', 'bytes', 'leaks'],
		time: { time_ms: 20, warmup_ms: 5 }
	});
	return r.cases.map((c) => [c.name, c.measure?.errors ?? null, Object.keys(c.measure ?? {}).sort()]);`
	);
	root_build('measureLayers', out);
	const [[, errors, keys]] = JSON.parse(out) as Array<[string, unknown, string[]]>;
	assert.equal(errors, null, out);
	for (const k of ['time', 'bytes', 'leak']) assert.ok(keys.includes(k), out);
});

test('config root: engineHealth builds its children with the config of its root, from any folder', () => {
	const out = call(
		'health',
		`import { engine_health } from ${SRC('engine/health.ts')};`,
		`const r = await engine_health({ files: [file], root, runs: 1, warmup: 2 });
	return r.cases.map((c) => [c.name, c.error]);`
	);
	assert.equal(out, JSON.stringify([['built with the root config', null]]));
});

test('config root: runGrowth, runSearch and runAudit build with the config of their root, from any folder', () => {
	const growth = call(
		'growth',
		`import { run_growth } from ${SRC('growth/index.ts')};`,
		`return await run_growth({ files: [file], root, sizes: [1, 2, 4] });`
	);
	root_build('runGrowth', growth);
	assert.deepEqual(JSON.parse(growth).failed ?? [], []);
	const search = call(
		'search',
		`import { run_search } from ${SRC('search/index.ts')};`,
		`return await run_search({ files: [file], root, evals: 4, ms: 5_000 });`
	);
	root_build('runSearch', search);
	const audit = call(
		'audit',
		`import { run_audit } from ${SRC('audit/index.ts')};`,
		`return await run_audit({ files: [file], root, sizes: [1, 2, 4], repeats: 1, time_ms: 5 });`
	);
	root_build('runAudit', audit);
});

test('config root: the in-process transforms of a root (frame mapper, coverage inventory, cache key) read its config, from any folder', () => {
	const out = call(
		'build-for',
		`import { build_for } from ${SRC('transform/env.ts')};`,
		`const b = build_for(root);
	return b.env.MODE + ':' + String(b.define.__DEV__);`
	);
	assert.equal(out, WANT);
});

test('config root: replayRecords builds the modules it loads with the config of its root, from any folder', () => {
	const out = call(
		'replay',
		`import { replay_records } from ${SRC('coverage/replay-run.ts')};`,
		`await replay_records(root, []);
	const plain = await import(${JSON.stringify(pathToFileURL(join(project().root, 'src/plain.js')).href)});
	return plain.mode();`
	);
	assert.equal(out, WANT);
});

test('config root: blameRegressions recounts in scratch copies with the config of its root, from any folder', () => {
	const f = project();
	const base = git(f.top, 'rev-parse', 'HEAD');
	// the head doubles the work of sum
	write_files(f.root, {
		'src/lib.ts': LIB.replace(
			'for (const x of xs) s += x;',
			'for (const x of xs) s += x;\n\tfor (const x of xs) s += x * 0;'
		)
	});
	git(f.top, 'commit', '-q', '-am', 'head');
	const head = git(f.top, 'rev-parse', 'HEAD');
	const pr = join(f.top, 'pr.json');
	try {
		const r = spawnSync(process.execPath, [CLI, 'run', 'lib.bench.ts', '--out', pr], {
			cwd: f.root,
			encoding: 'utf8'
		});
		assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
		const out = call(
			'blame',
			`import { blame_regressions } from ${SRC('blame/index.ts')};`,
			`const steps = (r) => r.cases[0].totals.steps;
	const pr = JSON.parse(readFileSync(${JSON.stringify(pr)}, 'utf8'));
	const c = report().cases[0];
	const r = await blame_regressions({
		repo: ${JSON.stringify(f.top)},
		root,
		base: ${JSON.stringify(base)},
		head: ${JSON.stringify(head)},
		prefix: 'pkg/',
		cases: [{ name: c.name, file: c.file, base_steps: steps(report()), pr_steps: steps(pr) }],
		jobs: 1
	});
	return r.cases.map((c) => [c.case, c.status, c.note]);`
		);
		assert.deepEqual(JSON.parse(out), [['built with the root config', 'found', null]], out);
	} finally {
		git(f.top, 'reset', '-q', '--hard', base);
	}
});

test('config root: mutationScore counts its mutants in scratch copies with the config of its root, from any folder', () => {
	const out = call(
		'mutate',
		`import { mutation_score } from ${SRC('mutation/index.ts')};`,
		`const r = await mutation_score({
		root,
		files: ['lib.bench.ts'],
		sources: ['src/lib.ts'],
		report: report(),
		sample: 'all',
		sizes: [1, 2, 4],
		jobs: 1
	});
	return { errors: r.errors, failed: r.failed_cases ?? [], load: r.load_errors ?? [], functions: r.functions };`
	);
	assert.doesNotMatch(out, /another build|is not defined/, out.slice(0, 2000));
	const r = JSON.parse(out) as {
		errors: unknown[];
		failed: unknown[];
		load: unknown[];
		functions: Array<{ id: string }>;
	};
	assert.deepEqual([r.errors, r.failed, r.load], [[], [], []], out.slice(0, 2000));
	assert.ok(r.functions.length > 0, out.slice(0, 2000));
});

test('config root: upgradeDiff recounts both installs with the config of its root, from any folder', () => {
	const f = project();
	const slowdep = (v: string) =>
		fileURLToPath(new URL(`./fixtures/upgrade/slowdep-${v}/`, import.meta.url));
	const app = (dir: string, v: string): void => {
		write_files(dir, {
			'package.json': JSON.stringify({ name: 'config-root-app', private: true, type: 'module' }),
			'src/words.ts': `import { count_words } from 'slowdep';\n\n${LIB}\nexport function words(text: string): number {\n\treturn count_words(text);\n}\n`,
			'words.bench.ts': BENCH.replace("'./src/lib.ts'", "'./src/words.ts'")
				.replace('import { mode, sum }', 'import { mode, words }')
				.replace('return sum(xs);', "return words(xs.join(' '));")
		});
		cpSync(slowdep(v), join(dir, 'node_modules', 'slowdep'), { recursive: true });
	};
	const base_root = join(f.top, 'up-base');
	const root = join(f.top, 'up-head');
	app(base_root, '1.0.0');
	app(root, '1.1.0');
	const count = (dir: string, out: string): string => {
		const r = spawnSync(process.execPath, [CLI, 'run', 'words.bench.ts', '--out', out], {
			cwd: dir,
			encoding: 'utf8'
		});
		assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
		return out;
	};
	const base = count(base_root, join(f.top, 'up-base.json'));
	const pr = count(root, join(f.top, 'up-pr.json'));
	const out = call(
		'upgrade',
		`import { upgrade_diff } from ${SRC('upgrade/index.ts')};`,
		`const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
	const r = await upgrade_diff({
		base: read(${JSON.stringify(base)}),
		pr: read(${JSON.stringify(pr)}),
		root: ${JSON.stringify(root)},
		base_root: ${JSON.stringify(base_root)}
	});
	return { bumps: r.bumps.map((b) => b.name), cases: r.cases.map((c) => c.case), failed: r.failed };`
	);
	assert.doesNotMatch(out, /another build|is not defined/, out);
	const r = JSON.parse(out) as { bumps: string[]; cases: string[]; failed: unknown[] };
	assert.deepEqual(r.bumps, ['slowdep'], out);
	assert.deepEqual(r.failed, [], out);
	assert.ok(r.cases.length > 0, out);
});
