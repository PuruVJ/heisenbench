import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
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

/** A bench file that throws unless the code reads `want`. */
const bench_source = (want: string) => `import { bench } from ${SRC('bench.ts')};
import { mode, sum } from './src/lib.ts';

bench('built with the root config', ({ xs }) => {
	const m = mode();
	if (m !== ${JSON.stringify(want)}) throw new Error('another build: ' + m);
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
	/** What the code reads under the root's config. */
	want: string;
}

const fixtures = new Map<string, Fixture>();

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

/** The project the single-root tests use: its config says MODE 'proj', __DEV__ true. */
function project(): Fixture {
	return project_of('proj', true);
}

/**
 * A project whose config (at the git top level, above the root) says MODE `mode` and __DEV__
 * `dev`: its code reads `${mode}:${dev}`, and its bench throws on anything else.
 */
function project_of(mode: string, dev: boolean): Fixture {
	const key = `${mode}:${dev}`;
	const had = fixtures.get(key);
	if (had) return had;
	const top = temp_dir(`hb-config-root-${mode}-`);
	const root = join(top, 'pkg');
	write_files(top, {
		[CONFIG_FILE]: `${IMPORT}export default defineConfig({ importMetaEnv: { MODE: '${mode}' }, define: { __DEV__: ${dev} } });\n`,
		'pkg/package.json': JSON.stringify({ name: 'config-root', private: true, type: 'module' }),
		'pkg/src/lib.ts': LIB,
		'pkg/src/plain.js': LIB.replace(/: string/g, '').replace(/\(xs: number\[\]\): number/, '(xs)'),
		'pkg/lib.bench.ts': bench_source(key)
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
	const f = { top, root, cwd, report, want: key };
	fixtures.set(key, f);
	return f;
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

/*
 * The in-process builds of a root: the cache key's (TreeHasher), the coverage inventory's
 * (source_inventory) and the frame mapper's (heisenbench/weight). The root's config defines
 * `__HOOK__` as a function: built with it, `export const h = __HOOK__;` has a function `h`, and
 * `import.meta.env.MODE` reads 'proj'. Built with the config of the folder the process runs in,
 * there is no function and MODE reads 'cwd'.
 */
function hook_root(): string {
	const top = temp_dir('hb-config-hook-');
	git(top, 'init', '-q');
	write_files(top, {
		[CONFIG_FILE]: `${IMPORT}export default defineConfig({ importMetaEnv: { MODE: 'proj' }, define: { __HOOK__: '() => 0' } });\n`,
		'pkg/src/hook.ts': 'export const m = import.meta.env.MODE;\nexport const h = __HOOK__;\n'
	});
	return join(top, 'pkg');
}

/** Run `body` (with `root` and `file`, the hook root's file, in scope) from the folder with the other config. */
function call_hook(name: string, imports: string, body: string): string {
	const root = hook_root();
	const dir = join(root, '..', 'scripts');
	mkdirSync(dir, { recursive: true });
	const script = join(dir, `${name}.ts`);
	writeFileSync(
		script,
		`${imports}
const root = ${JSON.stringify(root)};
const file = ${JSON.stringify(join(root, 'src/hook.ts'))};
const out = await (async () => {
${body}
})();
console.log(JSON.stringify(out));
`
	);
	const r = spawnSync(process.execPath, ['--no-warnings', script], {
		cwd: project().cwd,
		encoding: 'utf8'
	});
	assert.equal(r.status, 0, `${name} exited ${r.status}\n${r.stdout}\n${r.stderr}`);
	return r.stdout.trim();
}

test('config root: the cache key (TreeHasher, global_parts) builds the root sources and env with its config, from any folder', () => {
	const out = call_hook(
		'key',
		`import { TreeHasher, global_parts } from ${SRC('cache/key.ts')};`,
		`const h = new TreeHasher(root);
	const parts = global_parts({ root, deps: true, svelte: 'server', fresh: false }, h);
	return [h.source(file).code.replace(/\\s+/g, ' '), parts.import_meta_env.MODE, Object.keys(parts.define ?? {})];`
	);
	assert.deepEqual(JSON.parse(out), [
		'export const m = "proj" ; export const h = (() => 0); ',
		'proj',
		['__HOOK__']
	]);
});

test('config root: the coverage inventory (source_inventory) builds each file with its root config, from any folder', () => {
	const out = call_hook(
		'inventory',
		`import { source_inventory } from ${SRC('coverage/gate.ts')};`,
		`const inv = source_inventory(root, [file]);
	return [inv.functions.map((f) => f.id), inv.errors];`
	);
	assert.deepEqual(JSON.parse(out), [['src/hook.ts > h'], []]);
});

test('config root: the frame mapper (heisenbench/weight) builds each file with its root config, from any folder', () => {
	const out = call_hook(
		'frames',
		`import { FrameMapper } from ${SRC('weight/frames.ts')};
import { pathToFileURL } from 'node:url';`,
		`return new FrameMapper({ root }).map({ url: pathToFileURL(file).href, name: '', line: 2, col: 17 });`
	);
	assert.deepEqual(JSON.parse(out), { id: 'src/hook > h', module: 'src/hook.ts', path: 'h' });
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

/** Two installs of an app under `f`'s config (slowdep 1.0.0 and 1.1.0), each counted from its own folder. */
function upgrade_installs(f: Fixture): {
	base: string;
	pr: string;
	root: string;
	base_root: string;
} {
	const slowdep = (v: string) =>
		fileURLToPath(new URL(`./fixtures/upgrade/slowdep-${v}/`, import.meta.url));
	const app = (dir: string, v: string): void => {
		write_files(dir, {
			'package.json': JSON.stringify({ name: 'config-root-app', private: true, type: 'module' }),
			'src/words.ts': `import { count_words } from 'slowdep';\n\n${LIB}\nexport function words(text: string): number {\n\treturn count_words(text);\n}\n`,
			'words.bench.ts': bench_source(f.want)
				.replace("'./src/lib.ts'", "'./src/words.ts'")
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
	return { base, pr, root, base_root };
}

test('config root: upgradeDiff recounts both installs with the config of its root, from any folder', () => {
	const f = project();
	const { base, pr, root, base_root } = upgrade_installs(f);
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

/*
 * Two roots at once, in one process. Each entry is called on two roots with `Promise.all`, from a
 * third folder whose config says something else. Every child each one starts must build with
 * its own root's config: a child built with the other root's reads the other MODE, and the
 * bench throws `another build`. A loader in the process (runBenches, runGrowth, replayRecords)
 * is one root per process: the second root is refused, and the first still builds with its own.
 * test/model-child-build.test.ts explores the same as a model, over every interleaving.
 */

/** The two roots: A says MODE 'projA', __DEV__ true; B says MODE 'projB', __DEV__ false. */
function pair(): [Fixture, Fixture] {
	return [project_of('projA', true), project_of('projB', false)];
}

/**
 * Run `body` in a process of its own, started in a third folder with a config of its own. In
 * scope: `a` and `b`, each `{ root, file, report() }`. It prints what it found.
 */
function call_pair(name: string, imports: string, body: string): string {
	const [a, b] = pair();
	const dir = join(a.top, 'scripts');
	mkdirSync(dir, { recursive: true });
	const script = join(dir, `pair-${name}.ts`);
	const side = (f: Fixture) =>
		`{ root: ${JSON.stringify(f.root)}, file: ${JSON.stringify(join(f.root, 'lib.bench.ts'))}, report: () => JSON.parse(readFileSync(${JSON.stringify(f.report)}, 'utf8')) }`;
	writeFileSync(
		script,
		`${imports}
import { readFileSync } from 'node:fs';
const a = ${side(a)};
const b = ${side(b)};
const out = await (async () => {
${body}
})();
console.log(JSON.stringify(out));
`
	);
	const r = spawnSync(process.execPath, ['--no-warnings', script], {
		cwd: a.cwd,
		encoding: 'utf8',
		timeout: 600_000
	});
	assert.equal(r.status, 0, `${name} exited ${r.status}\n${r.stdout}\n${r.stderr}`);
	return r.stdout.trim();
}

/** Neither root's output shows another build, and each ran its case. */
function both_own(name: string, out: string): void {
	assert.doesNotMatch(out, /another build|is not defined/, `${name}: ${out.slice(0, 3000)}`);
	assert.ok(
		(out.match(/built with the root config/g)?.length ?? 0) >= 2,
		`${name} ran no case: ${out.slice(0, 3000)}`
	);
}

test('config root: engineHealth on two roots at once builds each child with its own root config', () => {
	const out = call_pair(
		'health',
		`import { engine_health } from ${SRC('engine/health.ts')};`,
		`const [ra, rb] = await Promise.all([
		engine_health({ files: [a.file], root: a.root, runs: 1, warmup: 2 }),
		engine_health({ files: [b.file], root: b.root, runs: 1, warmup: 2 })
	]);
	return [ra.cases.map((c) => [c.name, c.error]), rb.cases.map((c) => [c.name, c.error])];`
	);
	assert.deepEqual(
		JSON.parse(out),
		[[['built with the root config', null]], [['built with the root config', null]]],
		out
	);
});

test('config root: measureLayers on two roots at once builds each layer child with its own root config', () => {
	const out = call_pair(
		'measure',
		`import { measure_layers } from ${SRC('measure/index.ts')};`,
		`const run = async (s) => {
		const r = s.report();
		await measure_layers(r, {
			root: s.root,
			files: [s.file],
			layers: ['time', 'bytes'],
			time: { time_ms: 20, warmup_ms: 5 }
		});
		return r.cases.map((c) => [c.name, c.measure?.errors ?? null, Object.keys(c.measure ?? {}).sort()]);
	};
	return await Promise.all([run(a), run(b)]);`
	);
	both_own('measureLayers', out);
	for (const [[, errors, keys]] of JSON.parse(out) as Array<Array<[string, unknown, string[]]>>) {
		assert.equal(errors, null, out);
		for (const k of ['time', 'bytes']) assert.ok(keys.includes(k), out);
	}
});

test('config root: runAudit on two roots at once times each root with its own root config', () => {
	const [a, b] = pair();
	// the growth of each root, counted from the root: the audit then only starts timing children
	const growth = (f: Fixture): string => {
		const out = join(f.top, 'growth.json');
		const r = spawnSync(
			process.execPath,
			[CLI, 'growth', 'lib.bench.ts', '--sizes', '1,2,4', '--out', out],
			{ cwd: f.root, encoding: 'utf8' }
		);
		assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
		return out;
	};
	const ga = growth(a);
	const gb = growth(b);
	const out = call_pair(
		'audit',
		`import { run_audit } from ${SRC('audit/index.ts')};`,
		`const g = (p) => JSON.parse(readFileSync(p, 'utf8')).growth;
	const audit = (s, growth) => run_audit({ files: [s.file], root: s.root, sizes: [1, 2, 4], repeats: 1, time_ms: 5, growth: g(growth) });
	const [ra, rb] = await Promise.all([audit(a, ${JSON.stringify(ga)}), audit(b, ${JSON.stringify(gb)})]);
	return [ra.failed, rb.failed, ra.inputs.map((c) => c.name), rb.inputs.map((c) => c.name)];`
	);
	const [fa, fb, ca, cb] = JSON.parse(out) as [unknown[], unknown[], string[], string[]];
	assert.deepEqual([fa, fb], [[], []], out.slice(0, 3000));
	assert.deepEqual([ca, cb], [['built with the root config'], ['built with the root config']], out);
});

test('config root: blameRegressions on two roots at once recounts each in scratch copies with its own root config', () => {
	const fs = pair();
	const commits = fs.map((f) => {
		const base = git(f.top, 'rev-parse', 'HEAD');
		// the head doubles the work of sum
		write_files(f.root, {
			'src/lib.ts': LIB.replace(
				'for (const x of xs) s += x;',
				'for (const x of xs) s += x;\n\tfor (const x of xs) s += x * 0;'
			)
		});
		git(f.top, 'commit', '-q', '-am', 'head');
		return { base, head: git(f.top, 'rev-parse', 'HEAD'), pr: join(f.top, 'pr.json') };
	});
	try {
		for (const [i, f] of fs.entries()) {
			const r = spawnSync(process.execPath, [CLI, 'run', 'lib.bench.ts', '--out', commits[i].pr], {
				cwd: f.root,
				encoding: 'utf8'
			});
			assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
		}
		const args = (i: number) => JSON.stringify({ repo: fs[i].top, ...commits[i] });
		const out = call_pair(
			'blame',
			`import { blame_regressions } from ${SRC('blame/index.ts')};`,
			`const steps = (r) => r.cases[0].totals.steps;
	const blame = (s, x) => {
		const pr = JSON.parse(readFileSync(x.pr, 'utf8'));
		const c = s.report().cases[0];
		return blame_regressions({
			repo: x.repo,
			root: s.root,
			base: x.base,
			head: x.head,
			prefix: 'pkg/',
			cases: [{ name: c.name, file: c.file, base_steps: steps(s.report()), pr_steps: steps(pr) }],
			jobs: 1
		});
	};
	const rs = await Promise.all([blame(a, ${args(0)}), blame(b, ${args(1)})]);
	return rs.map((r) => r.cases.map((c) => [c.case, c.status, c.note]));`
		);
		assert.deepEqual(
			JSON.parse(out),
			[
				[['built with the root config', 'found', null]],
				[['built with the root config', 'found', null]]
			],
			out
		);
	} finally {
		for (const [i, f] of fs.entries()) git(f.top, 'reset', '-q', '--hard', commits[i].base);
	}
});

test('config root: mutationScore on two roots at once counts each root mutants with its own root config', () => {
	const out = call_pair(
		'mutate',
		`import { mutation_score } from ${SRC('mutation/index.ts')};`,
		`const score = (s) => mutation_score({
		root: s.root,
		files: ['lib.bench.ts'],
		sources: ['src/lib.ts'],
		report: s.report(),
		sample: 'all',
		sizes: [1, 2, 4],
		jobs: 1
	});
	const rs = await Promise.all([score(a), score(b)]);
	const sum = (r, k) => Object.values(r.totals).reduce((n, t) => n + t[k], 0);
	return rs.map((r) => ({ errors: r.errors, failed: r.failed_cases ?? [], load: r.load_errors ?? [], functions: r.functions.length, invalid: sum(r, 'invalid'), judged: sum(r, 'caught') + sum(r, 'missed') }));`
	);
	assert.doesNotMatch(out, /another build|is not defined/, out.slice(0, 3000));
	for (const r of JSON.parse(out) as Array<{
		errors: unknown[];
		failed: unknown[];
		load: unknown[];
		functions: number;
		invalid: number;
		judged: number;
	}>) {
		assert.deepEqual([r.errors, r.failed, r.load], [[], [], []], out.slice(0, 3000));
		// a mutant counted with the other root's build throws: invalid, not caught or missed
		assert.equal(r.invalid, 0, out.slice(0, 3000));
		assert.ok(r.functions > 0 && r.judged > 0, out.slice(0, 3000));
	}
});

test('config root: upgradeDiff on two roots at once recounts each root installs with its own root config', () => {
	const sides = pair().map((f) => upgrade_installs(f));
	const out = call_pair(
		'upgrade',
		`import { upgrade_diff } from ${SRC('upgrade/index.ts')};`,
		`const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
	const up = (x) => upgrade_diff({ base: read(x.base), pr: read(x.pr), root: x.root, base_root: x.base_root });
	const rs = await Promise.all([up(${JSON.stringify(sides[0])}), up(${JSON.stringify(sides[1])})]);
	return rs.map((r) => ({ bumps: r.bumps.map((b) => b.name), cases: r.cases.length, failed: r.failed }));`
	);
	assert.doesNotMatch(out, /another build|is not defined/, out);
	for (const r of JSON.parse(out) as Array<{ bumps: string[]; cases: number; failed: unknown[] }>) {
		assert.deepEqual(r.bumps, ['slowdep'], out);
		assert.deepEqual(r.failed, [], out);
		assert.ok(r.cases > 0, out);
	}
});

test('config root: a loader in the process (runBenches, runGrowth, replayRecords) on two roots at once refuses the second and builds the first with its own config', () => {
	const [a] = pair();
	const settled = `const s = (p) => p.then((v) => ['ok', v], (e) => ['refused', String(e.message)]);`;
	const run = call_pair(
		'loader-run',
		`import { run_benches } from ${SRC('runner.ts')};`,
		`${settled}
	const [ra, rb] = await Promise.all([
		s(run_benches({ files: [a.file], root: a.root, sha: null })),
		s(run_benches({ files: [b.file], root: b.root, sha: null }))
	]);
	return [ra[0], ra[0] === 'ok' ? ra[1].cases.map((c) => [c.name, c.error]) : ra[1], rb];`
	);
	assert.deepEqual(
		JSON.parse(run),
		[
			'ok',
			[['built with the root config', null]],
			['refused', 'heisenbench: one process measures one root']
		],
		run
	);
	const growth = call_pair(
		'loader-growth',
		`import { run_growth } from ${SRC('growth/index.ts')};`,
		`${settled}
	const [ra, rb] = await Promise.all([
		s(run_growth({ files: [a.file], root: a.root, sizes: [1, 2, 4] })),
		s(run_growth({ files: [b.file], root: b.root, sizes: [1, 2, 4] }))
	]);
	return [ra[0], ra[0] === 'ok' ? ra[1].failed ?? [] : ra[1], rb];`
	);
	assert.deepEqual(
		JSON.parse(growth),
		['ok', [], ['refused', 'heisenbench: one process measures one root']],
		growth
	);
	const replay = call_pair(
		'loader-replay',
		`import { replay_records } from ${SRC('coverage/replay-run.ts')};`,
		`${settled}
	const [ra, rb] = await Promise.all([s(replay_records(a.root, [])), s(replay_records(b.root, []))]);
	const plain = await import(${JSON.stringify(pathToFileURL(join(a.root, 'src/plain.js')).href)});
	return [ra[0], rb, plain.mode()];`
	);
	assert.deepEqual(
		JSON.parse(replay),
		['ok', ['refused', 'heisenbench: one process measures one root'], a.want],
		replay
	);
});

/*
 * Every entry that loads code in the calling process, as written in the README: "one process
 * measures one root: a second root is refused". They share one guard, so any entry on root A
 * then any other entry on root B is refused, with one message, and the same root twice is fine.
 * runAudit and runRecordedGrowth load through runGrowth's loader, `heisenbench record` through
 * replayRecords' hooks: the entries below cover their paths.
 */
const ONE_ROOT = 'heisenbench: one process measures one root';

/** Each in-process loader entry: what it imports, and a call on a side `x` that returns a promise. */
const LOADER_ENTRIES: Record<string, { imports: string; call: (x: string) => string }> = {
	runBenches: {
		imports: `import { run_benches } from ${SRC('runner.ts')};`,
		call: (x) => `run_benches({ files: [${x}.file], root: ${x}.root, sha: null })`
	},
	runGrowth: {
		imports: `import { run_growth } from ${SRC('growth/index.ts')};`,
		call: (x) => `run_growth({ files: [${x}.file], root: ${x}.root, sizes: [1, 2] })`
	},
	runSearch: {
		imports: `import { run_search } from ${SRC('search/index.ts')};`,
		call: (x) => `run_search({ files: [${x}.file], root: ${x}.root, evals: 2, ms: 2_000 })`
	},
	replayRecords: {
		imports: `import { replay_records } from ${SRC('coverage/replay-run.ts')};`,
		call: (x) => `replay_records(${x}.root, [])`
	},
	registerHeisenbench: {
		imports: `import { register_heisenbench } from ${SRC('loader/register.ts')};`,
		call: (x) => `(async () => register_heisenbench({ root: ${x}.root }))()`
	},
	// off-thread: registered, then one module of the root loaded through it
	hooks: {
		imports: `import { register } from 'node:module';\nimport { pathToFileURL } from 'node:url';`,
		call: (x) =>
			`(async () => { register(${SRC('loader/hooks.ts')}, import.meta.url, { data: { root: ${x}.root } }); await import(pathToFileURL(${x}.root + '/src/lib.ts').href); })()`
	}
};

/** Run `first` on `a`, then `second` on `b` (or on `a` again), in a fresh process. */
async function first_then(first: string, second: string, same: boolean): Promise<unknown> {
	const [a, b] = pair();
	const dir = join(a.top, 'scripts');
	mkdirSync(dir, { recursive: true });
	const script = join(dir, `one-root-${first}-${second}-${same ? 'same' : 'other'}.ts`);
	const side = (f: Fixture) =>
		`{ root: ${JSON.stringify(f.root)}, file: ${JSON.stringify(join(f.root, 'lib.bench.ts'))} }`;
	const e1 = LOADER_ENTRIES[first];
	const e2 = LOADER_ENTRIES[second];
	writeFileSync(
		script,
		`${[...new Set([e1.imports, e2.imports].join('\n').split('\n'))].join('\n')}
const a = ${side(a)};
const b = ${same ? 'a' : side(b)};
const s = (p) => p.then(() => 'ok', (e) => ['refused', String(e.message)]);
const one = await s(${e1.call('a')});
const two = await s(${e2.call('b')});
console.log(JSON.stringify([one, two]));
`
	);
	const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
		const p = spawn(process.execPath, ['--no-warnings', script], { cwd: a.cwd });
		let stdout = '';
		let stderr = '';
		p.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
		p.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
		p.on('close', (status) => done({ status, stdout, stderr }));
	});
	assert.equal(r.status, 0, `${first} then ${second} exited ${r.status}\n${r.stdout}\n${r.stderr}`);
	return JSON.parse(r.stdout.trim().split('\n').at(-1)!);
}

test('config root: every in-process loader entry shares one root guard: any entry on a root, then any other entry on another root, is refused with one message; on the same root, allowed', async () => {
	pair();
	const names = Object.keys(LOADER_ENTRIES);
	const jobs: Array<[string, string, boolean]> = [];
	for (const first of names)
		for (const second of names)
			if (first !== second) jobs.push([first, second, false], [first, second, true]);
	const got = new Map<string, unknown>();
	let next = 0;
	await Promise.all(
		Array.from({ length: 4 }, async () => {
			while (next < jobs.length) {
				const [first, second, same] = jobs[next++];
				got.set(
					`${first} then ${second} (${same ? 'same root' : 'another root'})`,
					await first_then(first, second, same)
				);
			}
		})
	);
	const wrong: string[] = [];
	for (const [first, second, same] of jobs) {
		const key = `${first} then ${second} (${same ? 'same root' : 'another root'})`;
		const want = same ? ['ok', 'ok'] : ['ok', ['refused', ONE_ROOT]];
		if (JSON.stringify(got.get(key)) !== JSON.stringify(want))
			wrong.push(`${key}: ${JSON.stringify(got.get(key))}`);
	}
	assert.deepEqual(wrong, []);
});

test('config root: one root reached through a symbolic link and by its real path is the same root; another root, or a folder inside the root, is still refused', () => {
	const top = temp_dir('hb-one-root-link-');
	mkdirSync(join(top, 'real'));
	mkdirSync(join(top, 'other'));
	mkdirSync(join(top, 'real', 'sub'));
	symlinkSync(join(top, 'real'), join(top, 'link'), 'dir');
	const script = `import { claim_root } from ${SRC('loader/one-root.ts')};
const s = (f) => { try { f(); return 'ok'; } catch (e) { return ['refused', String(e.message)]; } };
const top = ${JSON.stringify(top)};
console.log(JSON.stringify([
	s(() => claim_root(top + '/link')),
	s(() => claim_root(top + '/real')),
	s(() => claim_root(top + '/link')),
	s(() => claim_root(top + '/other')),
	s(() => claim_root(top + '/real/sub'))
]));
`;
	const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', script], {
		encoding: 'utf8'
	});
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(JSON.parse(r.stdout.trim()), [
		'ok',
		'ok',
		'ok',
		['refused', ONE_ROOT],
		['refused', ONE_ROOT]
	]);
});

test('config root: heisenbench/transform with no root builds with the config of the folder the process is in, or the defaults with none, whatever roots other entries worked on', () => {
	const bare = temp_dir('hb-config-bare-');
	const out = call_pair(
		'transform-default',
		`import { define_env } from ${SRC('transform/env.ts')};
import { run_benches } from ${SRC('runner.ts')};`,
		`const mode = () => define_env('export const m = import.meta.env.MODE;', '/x/m.js').code.replace(/\\s+/g, ' ').trim();
	const before = mode();
	await run_benches({ files: [a.file], root: a.root, sha: null });
	const after = mode();
	process.chdir(${JSON.stringify(bare)});
	const bare = mode();
	return [before, after, bare];`
	);
	assert.deepEqual(
		JSON.parse(out),
		['export const m = "cwd" ;', 'export const m = "cwd" ;', 'export const m = "production" ;'],
		out
	);
});
