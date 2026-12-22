import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HeisenbenchError, affected } from '../src/index.ts';
import type { AffectedBench, AffectedReason, AffectedResult } from '../src/index.ts';
import { compute_affected } from '../src/affected/index.ts';
import type { AffectedInput } from '../src/affected/index.ts';
import { imports_of } from '../src/affected/parse.ts';
import { ConfigError } from '../src/usage.ts';
import { temp_dir, write_files } from './helpers.ts';

/*
 * `heisenbench affected` (affected/): which benches and workspace packages a change between two
 * commits reaches, and why. Each test builds a small repository, commits the base, commits the
 * change, and reads the answer.
 */

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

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

function commit(dir: string, files: Record<string, string>, remove: string[] = []): string {
	write_files(dir, files);
	for (const f of remove) rmSync(join(dir, f), { recursive: true });
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '--allow-empty', '-m', 'c');
	return git(dir, 'rev-parse', 'HEAD');
}

/** A repository with `base` committed; `change` committed on top unless null. */
function repo(
	base: Record<string, string>,
	change: Record<string, string> | null = null,
	remove: string[] = []
): string {
	const dir = temp_dir('heisenbench-affected-');
	git(dir, 'init', '-q', '-b', 'main');
	commit(dir, base);
	if (change !== null || remove.length > 0) commit(dir, change ?? {}, remove);
	return dir;
}

/** The input for `dir`, its benches `bench/*.bench.ts` given inline unless the test gives others. */
function input(
	dir: string,
	o: Partial<Omit<AffectedInput, 'inline'>> & NonNullable<AffectedInput['inline']> = {}
): AffectedInput {
	const { benches = ['bench/*.bench.ts'], alias, conditions, ...rest } = o;
	return {
		dir,
		base: 'HEAD~1',
		head: 'HEAD',
		inline: {
			benches,
			...(alias !== undefined && { alias }),
			...(conditions !== undefined && { conditions })
		},
		...rest
	};
}

function bench(r: AffectedResult, file: string): AffectedBench {
	const b = r.benches.find((x) => x.file === file);
	assert.ok(b, `no bench ${file} in ${JSON.stringify(r.benches.map((x) => x.file))}`);
	return b;
}

function states(r: AffectedResult): Record<string, string> {
	return Object.fromEntries(r.benches.map((b) => [b.file, b.state]));
}

const PKG = JSON.stringify({ name: 'app', type: 'module' });

test('a changed file reaches the bench that imports it, with the shortest chain; a bench that does not stays unaffected', () => {
	const dir = repo(
		{
			'package.json': PKG,
			'src/a.ts': 'export const a = 1;\n',
			'src/b.ts': "import { a } from './a.ts';\nexport const b = a;\n",
			'src/c.ts':
				"import { b } from './b.ts';\nimport { a } from './a.ts';\nexport const c = a + b;\n",
			'src/other.ts': 'export const o = 1;\n',
			'bench/one.bench.ts': "import { c } from '../src/c.ts';\n",
			'bench/two.bench.ts': "import { o } from '../src/other.ts';\n"
		},
		{ 'src/a.ts': 'export const a = 2;\n' }
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(states(r), {
		'bench/one.bench.ts': 'affected',
		'bench/two.bench.ts': 'unaffected'
	});
	assert.deepEqual(bench(r, 'bench/one.bench.ts').reasons, [
		{
			kind: 'imports',
			chain: ['bench/one.bench.ts', 'src/c.ts', 'src/a.ts'],
			file: 'src/a.ts',
			status: 'modified',
			side: 'head'
		}
	]);
	assert.deepEqual(r.changes, [{ path: 'src/a.ts', status: 'modified' }]);
	assert.equal(r.complete, true);
	assert.equal(r.schema, 'heisenbench-affected/1');
});

test('a bench file that changed is affected by itself, with a chain of one', () => {
	const dir = repo(
		{ 'package.json': PKG, 'bench/one.bench.ts': 'export {};\n' },
		{ 'bench/one.bench.ts': 'export const x = 1;\n' }
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(bench(r, 'bench/one.bench.ts').reasons, [
		{
			kind: 'changed',
			chain: ['bench/one.bench.ts'],
			file: 'bench/one.bench.ts',
			status: 'modified',
			side: 'head'
		}
	]);
});

test('a deleted file reaches the bench through the merge base graph', () => {
	const dir = repo(
		{
			'package.json': PKG,
			'src/old.ts': 'export const o = 1;\n',
			'src/a.ts': "export * from './old.ts';\n",
			'bench/one.bench.ts': "import '../src/a.ts';\n"
		},
		null,
		['src/old.ts']
	);
	const r = compute_affected(input(dir));
	const b = bench(r, 'bench/one.bench.ts');
	assert.equal(b.state, 'affected');
	assert.deepEqual(b.reasons, [
		{
			kind: 'imports',
			chain: ['bench/one.bench.ts', 'src/a.ts', 'src/old.ts'],
			file: 'src/old.ts',
			status: 'deleted',
			side: 'base'
		}
	]);
});

test('a renamed file names where it came from, and a bench renamed is not removed', () => {
	const dir = repo(
		{
			'package.json': PKG,
			'src/a.ts': 'export const a = 1;\n'.repeat(20),
			'bench/one.bench.ts': "import '../src/a.ts';\n".repeat(5)
		},
		{
			'src/z.ts': 'export const a = 1;\n'.repeat(20),
			'bench/one.bench.ts': "import '../src/z.ts';\n".repeat(5)
		},
		['src/a.ts']
	);
	const r = compute_affected(input(dir));
	assert.ok(
		r.changes.some((c) => c.status === 'renamed' && c.from === 'src/a.ts' && c.path === 'src/z.ts')
	);
	const reasons = bench(r, 'bench/one.bench.ts').reasons;
	assert.ok(
		reasons.some(
			(x) => x.kind === 'imports' && x.file === 'src/z.ts' && 'from' in x && x.from === 'src/a.ts'
		)
	);

	const moved = repo(
		{ 'package.json': PKG, 'bench/a.bench.ts': 'export const x = 1;\n'.repeat(20) },
		{ 'bench/b.bench.ts': 'export const x = 1;\n'.repeat(20) },
		['bench/a.bench.ts']
	);
	const m = compute_affected(input(moved));
	assert.deepEqual(states(m), { 'bench/b.bench.ts': 'affected' });
});

test('a bench file the head deleted is removed', () => {
	const dir = repo(
		{ 'package.json': PKG, 'bench/a.bench.ts': 'export {};\n', 'bench/b.bench.ts': 'export {};\n' },
		null,
		['bench/a.bench.ts']
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(bench(r, 'bench/a.bench.ts'), {
		file: 'bench/a.bench.ts',
		state: 'removed',
		reasons: [
			{
				kind: 'changed',
				chain: ['bench/a.bench.ts'],
				file: 'bench/a.bench.ts',
				status: 'deleted',
				side: 'base'
			}
		]
	});
	assert.equal(bench(r, 'bench/b.bench.ts').state, 'unaffected');
});

test('imports resolve as run resolves them: x.js names x.ts, no extension names x.ts or x/index.ts, and the config alias', () => {
	const dir = repo(
		{
			'package.json': PKG,
			'src/js.ts': 'export {};\n',
			'src/bare.ts': 'export {};\n',
			'src/dir/index.ts': 'export {};\n',
			'lib/aliased.ts': 'export {};\n',
			'bench/js.bench.ts': "import '../src/js.js';\n",
			'bench/bare.bench.ts': "import '../src/bare';\n",
			'bench/dir.bench.ts': "import '../src/dir';\n",
			'bench/alias.bench.ts': "import '@lib/aliased.ts';\n"
		},
		{
			'src/js.ts': 'export const x = 1;\n',
			'src/bare.ts': 'export const x = 1;\n',
			'src/dir/index.ts': 'export const x = 1;\n',
			'lib/aliased.ts': 'export const x = 1;\n'
		}
	);
	const r = compute_affected(input(dir, { alias: { '@lib': join(dir, 'lib') } }));
	assert.deepEqual(states(r), {
		'bench/alias.bench.ts': 'affected',
		'bench/bare.bench.ts': 'affected',
		'bench/dir.bench.ts': 'affected',
		'bench/js.bench.ts': 'affected'
	});
	assert.deepEqual(bench(r, 'bench/alias.bench.ts').reasons[0]!.chain, [
		'bench/alias.bench.ts',
		'lib/aliased.ts'
	]);
});

test('an import type never reaches the bench; an import with a type specifier does', () => {
	const dir = repo(
		{
			'package.json': PKG,
			'src/t.ts': 'export type T = number;\n',
			'src/u.ts': 'export type U = number;\n',
			'bench/type.bench.ts':
				"import type { T } from '../src/t.ts';\nexport type { U } from '../src/u.ts';\n",
			'bench/mixed.bench.ts': "import { type T } from '../src/t.ts';\n"
		},
		{ 'src/t.ts': 'export type T = string;\n', 'src/u.ts': 'export type U = string;\n' }
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(states(r), {
		'bench/mixed.bench.ts': 'affected',
		'bench/type.bench.ts': 'unaffected'
	});
});

test('a computed import() or require() and an import of no file make a bench unknown, with the file and line; a change that reaches it wins', () => {
	const dir = repo(
		{
			'package.json': PKG,
			'src/load.ts':
				'export const f = (x: string) => import(x);\nexport const g = (x: string) => require(x);\n',
			'src/gone.ts': "\n\nimport './missing.ts';\n",
			'src/a.ts': 'export {};\n',
			'bench/computed.bench.ts': "import '../src/load.ts';\n",
			'bench/missing.bench.ts': "import '../src/gone.ts';\n",
			'bench/both.bench.ts': "import '../src/load.ts';\nimport '../src/a.ts';\n"
		},
		{ 'src/a.ts': 'export const x = 1;\n' }
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(states(r), {
		'bench/both.bench.ts': 'affected',
		'bench/computed.bench.ts': 'unknown',
		'bench/missing.bench.ts': 'unknown'
	});
	assert.deepEqual(bench(r, 'bench/computed.bench.ts').reasons, [
		{
			kind: 'unknown',
			chain: ['bench/computed.bench.ts', 'src/load.ts'],
			file: 'src/load.ts',
			line: 1,
			why: 'an import() of a computed path'
		},
		{
			kind: 'unknown',
			chain: ['bench/computed.bench.ts', 'src/load.ts'],
			file: 'src/load.ts',
			line: 2,
			why: 'a require() of a computed path'
		}
	]);
	const missing = bench(r, 'bench/missing.bench.ts').reasons[0] as Extract<
		AffectedReason,
		{ kind: 'unknown' }
	>;
	assert.equal(missing.file, 'src/gone.ts');
	assert.equal(missing.line, 3);
	assert.match(missing.why, /names no file/);
	assert.equal(r.complete, false);
});

test('a changed file no import reaches is unreached, makes the answer incomplete, and changes no bench', () => {
	const dir = repo(
		{
			'package.json': PKG,
			'src/a.ts': 'export {};\n',
			'bench/one.bench.ts': "import '../src/a.ts';\n",
			'fixtures/data.txt': 'one\n'
		},
		{ 'README.md': '# hi\n', 'fixtures/data.txt': 'two\n' }
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(states(r), { 'bench/one.bench.ts': 'unaffected' });
	assert.deepEqual(r.unreached, [
		{ path: 'README.md', why: 'no static import reaches it; a runtime file read is not seen' },
		{
			path: 'fixtures/data.txt',
			why: 'no static import reaches it; a runtime file read is not seen'
		}
	]);
	assert.equal(r.complete, false);
	assert.deepEqual(
		r.packages.map((p) => p.state),
		['unaffected']
	);
});

test('workspace packages: an import of a package reaches its source through exports, a built entry reaches the whole package, and each package says whether it is reached', () => {
	const dir = repo(
		{
			'package.json': JSON.stringify({ name: 'root', private: true }),
			'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
			'packages/lib/package.json': JSON.stringify({
				name: '@w/lib',
				exports: { '.': './src/index.ts' }
			}),
			'packages/lib/src/index.ts': "export * from './x.ts';\n",
			'packages/lib/src/x.ts': 'export const x = 1;\n',
			'packages/built/package.json': JSON.stringify({
				name: '@w/built',
				exports: { '.': { import: './dist/index.js' } }
			}),
			'packages/built/src/y.ts': 'export const y = 1;\n',
			'packages/other/package.json': JSON.stringify({ name: '@w/other' }),
			'packages/other/index.js': 'export {};\n',
			'bench/lib.bench.ts': "import '@w/lib';\n",
			'bench/built.bench.ts': "import '@w/built';\n"
		},
		{
			'packages/lib/src/x.ts': 'export const x = 2;\n',
			'packages/built/src/y.ts': 'export const y = 2;\n'
		}
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(bench(r, 'bench/lib.bench.ts').reasons, [
		{
			kind: 'imports',
			chain: ['bench/lib.bench.ts', 'packages/lib/src/index.ts', 'packages/lib/src/x.ts'],
			file: 'packages/lib/src/x.ts',
			status: 'modified',
			side: 'head'
		}
	]);
	assert.deepEqual(bench(r, 'bench/built.bench.ts').reasons[0]!.chain, [
		'bench/built.bench.ts',
		'packages/built/',
		'packages/built/src/y.ts'
	]);
	assert.deepEqual(
		r.packages.map((p) => [p.name, p.dir, p.state]),
		[
			['root', '', 'affected'],
			['@w/built', 'packages/built', 'affected'],
			['@w/lib', 'packages/lib', 'affected'],
			['@w/other', 'packages/other', 'unaffected']
		]
	);
});

test('package.json: a dependency version reaches the files that import it, a script change reaches nothing and is not unreached', () => {
	const pkg = (lodash: string, scripts: string) =>
		JSON.stringify({
			name: 'app',
			dependencies: { lodash, other: '1.0.0' },
			scripts: { t: scripts }
		});
	const dir = repo(
		{
			'package.json': pkg('1.0.0', 'a'),
			'bench/lodash.bench.ts': "import 'lodash';\n",
			'bench/other.bench.ts': "import 'other';\n"
		},
		{ 'package.json': pkg('2.0.0', 'b') }
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(states(r), {
		'bench/lodash.bench.ts': 'affected',
		'bench/other.bench.ts': 'unaffected'
	});
	assert.deepEqual(bench(r, 'bench/lodash.bench.ts').reasons, [
		{
			kind: 'manifest',
			chain: ['bench/lodash.bench.ts'],
			manifest: 'package.json',
			fields: ['dependencies.lodash']
		}
	]);
	assert.deepEqual(r.unreached, []);
	assert.equal(r.complete, true);
});

test('package.json: a changed exports field reaches every file under it, and an import it sends elsewhere names both targets', () => {
	const dir = repo(
		{
			'package.json': JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
			'packages/lib/package.json': JSON.stringify({ name: '@w/lib', exports: './src/a.ts' }),
			'packages/lib/src/a.ts': 'export {};\n',
			'packages/lib/src/b.ts': 'export {};\n',
			'bench/lib.bench.ts': "import '@w/lib';\n"
		},
		{ 'packages/lib/package.json': JSON.stringify({ name: '@w/lib', exports: './src/b.ts' }) }
	);
	const r = compute_affected(input(dir));
	const reasons = bench(r, 'bench/lib.bench.ts').reasons;
	assert.ok(
		reasons.some(
			(x) =>
				x.kind === 'resolution' &&
				x.file === 'bench/lib.bench.ts' &&
				x.base === 'packages/lib/src/a.ts' &&
				x.head === 'packages/lib/src/b.ts'
		),
		JSON.stringify(reasons)
	);
	assert.ok(
		reasons.some(
			(x) =>
				x.kind === 'manifest' &&
				x.manifest === 'packages/lib/package.json' &&
				x.fields.includes('exports')
		),
		JSON.stringify(reasons)
	);
});

test('package.json: a changed spec for a workspace package reaches the files that import it from another package', () => {
	const root = (spec: string) =>
		JSON.stringify({
			name: 'root',
			private: true,
			workspaces: ['packages/*'],
			dependencies: { '@w/lib': spec }
		});
	const dir = repo(
		{
			'package.json': root('workspace:*'),
			'packages/lib/package.json': JSON.stringify({ name: '@w/lib', exports: './src/a.ts' }),
			'packages/lib/src/a.ts': 'export {};\n',
			'bench/lib.bench.ts': "import '@w/lib';\n",
			'bench/none.bench.ts': 'export {};\n'
		},
		{ 'package.json': root('2.0.0') }
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(states(r), {
		'bench/lib.bench.ts': 'affected',
		'bench/none.bench.ts': 'unaffected'
	});
	assert.deepEqual(bench(r, 'bench/lib.bench.ts').reasons, [
		{
			kind: 'manifest',
			chain: ['bench/lib.bench.ts'],
			manifest: 'package.json',
			fields: ['dependencies.@w/lib']
		}
	]);
});

test('an import of a file that changed itself gets no resolution reason on top of its changed reason', () => {
	const pkg = (to: string) => JSON.stringify({ name: '@w/lib', exports: to });
	const dir = repo(
		{
			'package.json': JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
			'packages/lib/package.json': pkg('./src/a.ts'),
			'packages/lib/src/a.ts': 'export {};\n',
			'packages/lib/src/b.ts': 'export {};\n',
			'bench/lib.bench.ts': "import '@w/lib';\n"
		},
		{
			'packages/lib/package.json': pkg('./src/b.ts'),
			'bench/lib.bench.ts': "import '@w/lib';\nexport {};\n"
		}
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(
		bench(r, 'bench/lib.bench.ts').reasons.map((x) => x.kind),
		['changed', 'manifest']
	);
});

test('a changed lockfile reaches every bench that imports a registry package (coarse), and no other', () => {
	const dir = repo(
		{
			'package.json': JSON.stringify({ name: 'app', dependencies: { lodash: '1' } }),
			'pnpm-lock.yaml': 'a: 1\n',
			'src/own.ts': 'export {};\n',
			'bench/reg.bench.ts': "import '../src/uses.ts';\n",
			'src/uses.ts': "import 'lodash';\nimport 'node:fs';\n",
			'bench/own.bench.ts': "import '../src/own.ts';\nimport 'node:path';\n"
		},
		{ 'pnpm-lock.yaml': 'a: 2\n' }
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(states(r), {
		'bench/own.bench.ts': 'unaffected',
		'bench/reg.bench.ts': 'affected'
	});
	assert.deepEqual(bench(r, 'bench/reg.bench.ts').reasons, [
		{
			kind: 'lockfile',
			chain: ['bench/reg.bench.ts', 'src/uses.ts'],
			lockfile: 'pnpm-lock.yaml',
			package: 'lodash',
			rule: 'coarse'
		}
	]);
	assert.deepEqual(r.unreached, []);
});

test('the config file or a preload it names changed: every bench is affected', () => {
	const dir = repo(
		{
			'package.json': PKG,
			'heisenbench.config.ts': "export default { benches: ['bench/*.bench.ts'] };\n",
			'setup.ts': 'export {};\n',
			'bench/a.bench.ts': 'export {};\n'
		},
		{
			'heisenbench.config.ts':
				"export default { benches: ['bench/*.bench.ts'], import: ['./setup.ts'] };\n",
			'setup.ts': 'export const x = 1;\n'
		}
	);
	const r = compute_affected({ dir, base: 'HEAD~1', head: 'HEAD' });
	assert.deepEqual(bench(r, 'bench/a.bench.ts').reasons, [
		{
			kind: 'imports',
			chain: ['bench/a.bench.ts', 'setup.ts'],
			file: 'setup.ts',
			status: 'modified',
			side: 'head'
		},
		{ kind: 'config', chain: ['bench/a.bench.ts'], file: 'heisenbench.config.ts' }
	]);
	assert.deepEqual(r.unreached, []);
});

test('the change is from the merge base: what the base branch did since is not in it', () => {
	const dir = repo({
		'package.json': PKG,
		'src/a.ts': 'export {};\n',
		'src/b.ts': 'export {};\n',
		'bench/a.bench.ts': "import '../src/a.ts';\n",
		'bench/b.bench.ts': "import '../src/b.ts';\n"
	});
	git(dir, 'checkout', '-q', '-b', 'feature');
	commit(dir, { 'src/a.ts': 'export const a = 1;\n' });
	git(dir, 'checkout', '-q', 'main');
	commit(dir, { 'src/b.ts': 'export const b = 1;\n' });
	const r = compute_affected(input(dir, { base: 'main', head: 'feature' }));
	assert.deepEqual(states(r), { 'bench/a.bench.ts': 'affected', 'bench/b.bench.ts': 'unaffected' });
	assert.equal(r.mergeBase, git(dir, 'merge-base', 'main', 'feature'));
	assert.equal(r.base.sha, git(dir, 'rev-parse', 'main'));
});

test('reads Svelte script blocks, require() and export-from, each with its line', () => {
	const svelte = imports_of(
		'c.svelte',
		'<div></div>\n<script lang="ts">\n  import a from "./a.ts";\n  import type B from "./b.ts";\n</script>\n<script context="module">\nimport("./c.js");\n</script>\n'
	);
	assert.deepEqual(svelte, {
		imports: [
			{ specifier: './a.ts', line: 3, kind: 'import' },
			{ specifier: './c.js', line: 7, kind: 'import' }
		],
		blind: []
	});
	const js = imports_of('x.cjs', "const a = require('./a');\nmodule.exports = require(`./b`);\n");
	assert.deepEqual(js.imports, [
		{ specifier: './a', line: 1, kind: 'require' },
		{ specifier: './b', line: 2, kind: 'require' }
	]);
	const re = imports_of(
		'x.ts',
		"export * from './a.ts';\nexport { b } from './b.ts';\nconst u = new URL('./w.ts', import.meta.url);\n"
	);
	assert.deepEqual(
		re.imports.map((i) => [i.specifier, i.line]),
		[
			['./a.ts', 1],
			['./b.ts', 2],
			['./w.ts', 3]
		]
	);
	assert.deepEqual(imports_of('x.ts', 'const m = import.meta.glob("./*.ts");\n').blind, [
		{ line: 1, why: 'an import.meta.glob() of many files' }
	]);
	assert.match(imports_of('x.ts', 'export const = ;\n').blind[0]!.why, /does not parse/);
});

test('a bare import no package.json declares is unknown', () => {
	const dir = repo(
		{ 'package.json': PKG, 'bench/a.bench.ts': "import 'undeclared';\n" },
		{ 'other.ts': 'export {};\n' }
	);
	const r = compute_affected(input(dir));
	const b = bench(r, 'bench/a.bench.ts');
	assert.equal(b.state, 'unknown');
	assert.match(
		(b.reasons[0] as Extract<AffectedReason, { kind: 'unknown' }>).why,
		/undeclared is declared in no package\.json/
	);
});

function cli(args: string[], cwd: string) {
	const r = spawnSync(process.execPath, [CLI, ...args], {
		cwd,
		encoding: 'utf8',
		timeout: 120_000
	});
	return { code: r.status, out: r.stdout, err: r.stderr };
}

const CONFIG = "export default { benches: ['bench/*.bench.ts'] };\n";

test('heisenbench affected: exit 0 with an unknown bench; --json and --out are the same JSON, byte for byte across fresh processes, and affected() resolves with it', async () => {
	const dir = repo(
		{
			'package.json': PKG,
			'heisenbench.config.ts': CONFIG,
			'src/a.ts': 'export {};\n',
			'bench/a.bench.ts': "import '../src/a.ts';\n",
			'bench/b.bench.ts': 'import(globalThis.x);\n'
		},
		{ 'src/a.ts': 'export const a = 1;\n' }
	);
	const one = cli(['affected', '--base', 'HEAD~1', '--json', '--out', 'one.json'], dir);
	assert.equal(one.code, 0, one.err);
	const two = cli(['affected', '--base', 'HEAD~1', '--json', '--out', 'two.json'], dir);
	assert.equal(two.code, 0, two.err);
	const file = readFileSync(join(dir, 'one.json'), 'utf8');
	assert.equal(readFileSync(join(dir, 'two.json'), 'utf8'), file);
	assert.equal(one.out, file);
	assert.equal(two.out, file);
	const api = await affected({ root: dir, base: 'HEAD~1' });
	assert.deepEqual(api, JSON.parse(file));
	assert.deepEqual(states(api), { 'bench/a.bench.ts': 'affected', 'bench/b.bench.ts': 'unknown' });

	const text = cli(['affected', '--base', 'HEAD~1'], dir);
	assert.equal(text.code, 0, text.err);
	assert.match(
		text.out,
		/^affected {3}bench\/a\.bench\.ts {2}src\/a\.ts modified, through bench\/a\.bench\.ts > src\/a\.ts$/m
	);
	assert.match(
		text.out,
		/^unknown {4}bench\/b\.bench\.ts {2}bench\/b\.bench\.ts:1: an import\(\) of a computed path$/m
	);
	assert.match(text.out, /1 of 2 benches affected, 1 unknown; .* not complete/);
});

test('affected(): inline benches and alias replace the config, from root', async () => {
	const dir = repo(
		{
			'package.json': PKG,
			'heisenbench.config.ts': CONFIG,
			'lib/x.ts': 'export {};\n',
			'other/c.bench.ts': "import '@x/x.ts';\n",
			'bench/a.bench.ts': 'export {};\n'
		},
		{ 'lib/x.ts': 'export const x = 1;\n' }
	);
	const r = await affected({
		root: dir,
		base: 'HEAD~1',
		benches: ['other/*.bench.ts'],
		alias: { '@x': './lib' }
	});
	assert.deepEqual(states(r), { 'other/c.bench.ts': 'affected' });
});

test('affected(): every refusal is a HeisenbenchError with its code', async () => {
	const code = async (p: Promise<unknown>): Promise<string> => {
		try {
			await p;
		} catch (e) {
			assert.ok(e instanceof HeisenbenchError, String(e));
			return `${e.code}: ${e.message}`;
		}
		assert.fail('resolved');
	};
	const dir = repo({ 'package.json': PKG, 'bench/a.bench.ts': 'export {};\n' }, { 'x.ts': '' });
	assert.match(
		await code(affected({ root: dir } as never)),
		/^INVALID_OPTIONS: .*base is required/
	);
	assert.match(
		await code(affected({ root: dir, base: 'HEAD~1', nope: 1 } as never)),
		/^INVALID_OPTIONS: .*unknown option nope/
	);
	assert.match(
		await code(affected({ root: dir, base: 'no-such-rev' })),
		/^INVALID_OPTIONS: .*--base no-such-rev: no such commit/
	);
	assert.match(
		await code(affected({ root: dir, base: '--output=x' })),
		/^INVALID_OPTIONS: .*not a git revision/
	);
	assert.match(
		await code(affected({ root: dir, base: 'HEAD~1', limits: { affected: { timeoutMs: 1 } } })),
		/^LIMIT_EXCEEDED: .*limits\.affected\.timeoutMs in affected options/
	);
	const ctrl = new AbortController();
	ctrl.abort();
	assert.match(
		await code(affected({ root: dir, base: 'HEAD~1', signal: ctrl.signal })),
		/^ABORTED/
	);
	const plain = temp_dir('heisenbench-affected-nogit-');
	assert.match(
		await code(affected({ root: plain, base: 'HEAD' })),
		/^INVALID_OPTIONS: .*needs a git repository/
	);

	const missing = cli(['affected'], dir);
	assert.equal(missing.code, 2);
	assert.match(missing.err, /heisenbench affected: --base <rev> is required/);
});

test('a shallow clone without the merge base says to fetch more history', () => {
	const src = repo({ 'package.json': PKG, 'a.ts': '1' }, { 'a.ts': '2' });
	commit(src, { 'a.ts': '3' });
	const clone = temp_dir('heisenbench-affected-shallow-');
	execFileSync('git', ['clone', '-q', '--depth', '1', `file://${src}`, clone], { stdio: 'ignore' });
	assert.throws(
		() => compute_affected(input(clone, { base: 'HEAD~2' })),
		/shallow clone: fetch more history/
	);
});

test('a require made by a createRequire imported from node:module is read as require; module.require, an unimported createRequire and one that cannot be read are unknown', () => {
	const r = imports_of(
		'x.ts',
		[
			"import { createRequire as cr } from 'node:module';",
			'const req = cr(import.meta.url);',
			"req('./a.cjs');",
			"module.require('./b.cjs');",
			"createRequire(import.meta.url)('./c.cjs');",
			'req(name);',
			'const r2 = req;',
			"const other = cr('/elsewhere/');",
			"other('./d.cjs');",
			'const q = require;',
			'use(createRequire(import.meta.url));',
			"require.resolve('./e.cjs');",
			"if (typeof require === 'function') {}"
		].join('\n') + '\n'
	);
	assert.deepEqual(r.imports, [
		{ specifier: 'node:module', line: 1, kind: 'import' },
		{ specifier: './a.cjs', line: 3, kind: 'require' }
	]);
	assert.deepEqual(
		r.blind.map((b) => b.line),
		[4, 5, 6, 7, 9, 10, 11]
	);

	const dir = repo(
		{
			'package.json': PKG,
			'src/x.cjs': 'module.exports = 1;\n',
			'src/y.cjs': 'module.exports = 1;\n',
			'src/m.cjs': "module.require('./y.cjs');\n",
			'bench/a.bench.ts':
				"import { createRequire } from 'node:module';\nconst req = createRequire(import.meta.url);\nreq('../src/x.cjs');\n",
			'bench/b.bench.ts': "import '../src/m.cjs';\n"
		},
		{ 'src/x.cjs': 'module.exports = 2;\n', 'src/y.cjs': 'module.exports = 2;\n' }
	);
	const c = compute_affected(input(dir));
	assert.deepEqual(states(c), { 'bench/a.bench.ts': 'affected', 'bench/b.bench.ts': 'unknown' });
	assert.deepEqual(bench(c, 'bench/b.bench.ts').reasons[0], {
		kind: 'unknown',
		chain: ['bench/b.bench.ts', 'src/m.cjs'],
		file: 'src/m.cjs',
		line: 1,
		why: 'a .require() or ._load() of a module object: what it loads is not seen'
	});
	assert.deepEqual(bench(c, 'bench/a.bench.ts').reasons[0]!.chain, [
		'bench/a.bench.ts',
		'src/x.cjs'
	]);
});

test('require resolves as Node does under the loader: ./x is x.js, then x.json, before x.ts, and never falls back to a .ts file; a package main with no extension is main.js', () => {
	const dir = repo(
		{
			'package.json': JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
			'src/x.ts': 'export {};\n',
			'src/x.js': 'module.exports = 1;\n',
			'src/data.json': '{"a":1}\n',
			'src/only.ts': 'export {};\n',
			'src/load.cts': "require('./x');\nrequire('./data');\n",
			'src/ts.cts': "require('./only');\n",
			'packages/lib/package.json': JSON.stringify({ name: '@w/lib', main: './lib/x' }),
			'packages/lib/lib/x.ts': 'export {};\n',
			'packages/lib/lib/x.js': 'export {};\n',
			'bench/req.bench.ts': "import '../src/load.cts';\n",
			'bench/ts.bench.ts': "import '../src/ts.cts';\n",
			'bench/main.bench.ts': "import '@w/lib';\n"
		},
		{
			'src/x.js': 'module.exports = 2;\n',
			'src/data.json': '{"a":2}\n',
			'packages/lib/lib/x.js': 'export const x = 2;\n'
		}
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(states(r), {
		'bench/main.bench.ts': 'affected',
		'bench/req.bench.ts': 'affected',
		'bench/ts.bench.ts': 'unknown'
	});
	assert.deepEqual(
		bench(r, 'bench/req.bench.ts').reasons.map((x) => x.chain),
		[
			['bench/req.bench.ts', 'src/load.cts', 'src/data.json'],
			['bench/req.bench.ts', 'src/load.cts', 'src/x.js']
		]
	);
	assert.deepEqual(bench(r, 'bench/main.bench.ts').reasons[0]!.chain, [
		'bench/main.bench.ts',
		'packages/lib/lib/x.js'
	]);
});

test('a symbolic link in git is followed inside the repository, for an import and for a bench; a link out of it is unknown', () => {
	const dir = temp_dir('heisenbench-affected-');
	git(dir, 'init', '-q', '-b', 'main');
	write_files(dir, {
		'package.json': PKG,
		'src/real.ts': 'export const r = 1;\n',
		'src/sbench.ts': "import './real.ts';\n",
		'bench/a.bench.ts': "import '../src/link.ts';\n",
		'bench/out.bench.ts': "import '../src/out.ts';\n"
	});
	symlinkSync('real.ts', join(dir, 'src/link.ts'));
	symlinkSync('../src/sbench.ts', join(dir, 'bench/s.bench.ts'));
	symlinkSync('../../elsewhere.ts', join(dir, 'src/out.ts'));
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'c');
	commit(dir, { 'src/real.ts': 'export const r = 2;\n' });
	const r = compute_affected(input(dir));
	assert.deepEqual(states(r), {
		'bench/a.bench.ts': 'affected',
		'bench/out.bench.ts': 'unknown',
		'bench/s.bench.ts': 'affected'
	});
	assert.deepEqual(bench(r, 'bench/a.bench.ts').reasons[0]!.chain, [
		'bench/a.bench.ts',
		'src/link.ts',
		'src/real.ts'
	]);
	assert.deepEqual(bench(r, 'bench/s.bench.ts').reasons[0]!.chain, [
		'bench/s.bench.ts',
		'src/sbench.ts',
		'src/real.ts'
	]);
	assert.equal(r.complete, false);
});

test('a dependency changed in a package.json above a package reaches the files below it that import that dependency, as the resolver finds who declares it', () => {
	const root = (lodash: string) =>
		JSON.stringify({
			name: 'root',
			private: true,
			workspaces: ['packages/*'],
			dependencies: { lodash }
		});
	const dir = repo(
		{
			'package.json': root('1.0.0'),
			'packages/a/package.json': JSON.stringify({ name: '@w/a', exports: './src/x.ts' }),
			'packages/a/src/x.ts': "import 'lodash';\n",
			'packages/b/package.json': JSON.stringify({
				name: '@w/b',
				exports: './src/y.ts',
				dependencies: { lodash: '3.0.0' }
			}),
			'packages/b/src/y.ts': "import 'lodash';\n",
			'bench/a.bench.ts': "import '@w/a';\n",
			'bench/b.bench.ts': "import '@w/b';\n"
		},
		{ 'package.json': root('2.0.0') }
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(states(r), { 'bench/a.bench.ts': 'affected', 'bench/b.bench.ts': 'unaffected' });
	assert.deepEqual(bench(r, 'bench/a.bench.ts').reasons, [
		{
			kind: 'manifest',
			chain: ['bench/a.bench.ts', 'packages/a/src/x.ts'],
			manifest: 'package.json',
			fields: ['dependencies.lodash']
		}
	]);
	assert.deepEqual(
		r.packages.map((p) => [p.dir, p.state]),
		[
			['', 'affected'],
			['packages/a', 'affected'],
			['packages/b', 'unaffected']
		]
	);
});

test('Svelte markup: an import() of a literal in a markup expression is read, and one of a computed path is unknown', () => {
	const svelte = imports_of(
		'c.svelte',
		"<script>\n  let name = './x.svelte';\n</script>\n{#await import('./Lazy.svelte') then m}<m.default />{/await}\n{#await import(name) then m}{/await}\n<style>p { color: red; }</style>\n"
	);
	assert.deepEqual(svelte.imports, [{ specifier: './Lazy.svelte', line: 4, kind: 'import' }]);
	assert.deepEqual(
		svelte.blind.map((b) => b.line),
		[5]
	);
	const dir = repo(
		{
			'package.json': PKG,
			'src/C.svelte': "{#await import('./Lazy.svelte') then m}<m.default />{/await}\n",
			'src/Lazy.svelte': '<p>a</p>\n',
			'bench/c.bench.ts': "import '../src/C.svelte';\n"
		},
		{ 'src/Lazy.svelte': '<p>b</p>\n' }
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(bench(r, 'bench/c.bench.ts').reasons[0]!.chain, [
		'bench/c.bench.ts',
		'src/C.svelte',
		'src/Lazy.svelte'
	]);
});

test('a changed code file nothing imports is unreached even when its package holds it: a load by path at runtime is not seen', () => {
	const dir = repo(
		{
			'package.json': PKG,
			'src/worker.ts': 'export {};\n',
			'bench/a.bench.ts': "new Worker('./src/worker.ts');\n"
		},
		{ 'src/worker.ts': 'export const w = 1;\n' }
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(states(r), { 'bench/a.bench.ts': 'unaffected' });
	assert.deepEqual(
		r.packages.map((p) => [p.name, p.state]),
		[['app', 'affected']]
	);
	assert.deepEqual(
		r.unreached.map((u) => u.path),
		['src/worker.ts']
	);
	assert.match(r.unreached[0]!.why, /nothing imports it/);
	assert.equal(r.complete, false);
});

test('affected(): each side reads its own commit config, never the working tree', async () => {
	const dir = repo(
		{
			'package.json': PKG,
			'heisenbench.config.ts': "export default { benches: ['bench/*.bench.ts'] };\n",
			'setup.ts': 'export {};\n',
			'bench/a.bench.ts': 'export {};\n',
			'perf/b.bench.ts': 'export {};\n'
		},
		{
			'heisenbench.config.ts':
				"export default { benches: ['perf/*.bench.ts'], import: ['./setup.ts'] };\n",
			'setup.ts': 'export const s = 1;\n'
		}
	);
	commit(dir, { 'other.txt': 'x\n' });
	// the working tree's config, never committed, names other benches and no preload
	write_files(dir, { 'heisenbench.config.ts': CONFIG });
	const r = await affected({ root: dir, base: 'HEAD~1' });
	assert.deepEqual(states(r), { 'perf/b.bench.ts': 'unaffected' });
	const p = await affected({ root: dir, base: 'HEAD~2', head: 'HEAD~1' });
	assert.deepEqual(states(p), { 'bench/a.bench.ts': 'removed', 'perf/b.bench.ts': 'affected' });
	assert.ok(
		bench(p, 'perf/b.bench.ts').reasons.some(
			(x) => x.kind === 'imports' && x.chain.join(' ') === 'perf/b.bench.ts setup.ts'
		),
		JSON.stringify(bench(p, 'perf/b.bench.ts').reasons)
	);
});

test('affected(): a config that cannot be read at a commit is INVALID_CONFIG, naming the commit', async () => {
	const dir = repo(
		{
			'package.json': PKG,
			'heisenbench.config.ts': 'export default { nope: 1 };\n',
			'bench/a.bench.ts': 'export {};\n'
		},
		{ 'heisenbench.config.ts': CONFIG }
	);
	const base = git(dir, 'rev-parse', 'HEAD~1');
	await assert.rejects(
		affected({ root: dir, base: 'HEAD~1' }),
		(e: unknown) =>
			e instanceof HeisenbenchError &&
			e.code === 'INVALID_CONFIG' &&
			e.message.includes(`heisenbench.config.ts at ${base.slice(0, 12)}`) &&
			/unknown key nope/.test(e.message)
	);
});

test('package.json: overrides, resolutions and pnpm.overrides reach the files that import a registry package, and no other', () => {
	const pkg = (v: string) =>
		JSON.stringify({
			name: 'app',
			dependencies: { lodash: '1' },
			overrides: { lodash: v },
			resolutions: { lodash: v },
			pnpm: { overrides: { lodash: v } }
		});
	const dir = repo(
		{
			'package.json': pkg('1.0.0'),
			'bench/reg.bench.ts': "import 'lodash';\n",
			'bench/own.bench.ts': 'export {};\n'
		},
		{ 'package.json': pkg('1.0.1') }
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(states(r), {
		'bench/own.bench.ts': 'unaffected',
		'bench/reg.bench.ts': 'affected'
	});
	assert.deepEqual(bench(r, 'bench/reg.bench.ts').reasons, [
		{
			kind: 'manifest',
			chain: ['bench/reg.bench.ts'],
			manifest: 'package.json',
			fields: ['overrides', 'resolutions', 'pnpm.overrides']
		}
	]);
});

test('pnpm-workspace.yaml: a key other than packages (a catalog) reaches the files that import a registry package, and no other', () => {
	const dir = repo(
		{
			'package.json': JSON.stringify({
				name: 'root',
				private: true,
				dependencies: { lodash: '1' }
			}),
			'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\ncatalog:\n  lodash: 1.0.0\n",
			'bench/reg.bench.ts': "import 'lodash';\n",
			'bench/own.bench.ts': 'export {};\n'
		},
		{ 'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\ncatalog:\n  lodash: 2.0.0\n" }
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(states(r), {
		'bench/own.bench.ts': 'unaffected',
		'bench/reg.bench.ts': 'affected'
	});
	assert.deepEqual(bench(r, 'bench/reg.bench.ts').reasons, [
		{
			kind: 'manifest',
			chain: ['bench/reg.bench.ts'],
			manifest: 'pnpm-workspace.yaml',
			fields: ['catalog']
		}
	]);
	assert.deepEqual(r.unreached, []);
});

test('a .vue file a bench imports makes it unknown: its imports are not read', () => {
	const dir = repo(
		{
			'package.json': PKG,
			'src/C.vue': '<script setup>import "./x.ts";</script>\n',
			'bench/v.bench.ts': "import '../src/C.vue';\n"
		},
		{ 'other.ts': 'export {};\n' }
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(bench(r, 'bench/v.bench.ts'), {
		file: 'bench/v.bench.ts',
		state: 'unknown',
		reasons: [
			{
				kind: 'unknown',
				chain: ['bench/v.bench.ts', 'src/C.vue'],
				file: 'src/C.vue',
				line: 1,
				why: 'the imports of a .vue file are not read'
			}
		]
	});
});

test('a shallow clone with both commits but not their merge base says to fetch more history', () => {
	const src = repo({ 'package.json': PKG, 'a.ts': '1' });
	git(src, 'checkout', '-q', '-b', 'feature');
	commit(src, { 'a.ts': '2' });
	commit(src, { 'a.ts': '3' });
	git(src, 'checkout', '-q', 'main');
	commit(src, { 'b.ts': '1' });
	commit(src, { 'b.ts': '2' });
	const clone = temp_dir('heisenbench-affected-shallow-');
	execFileSync(
		'git',
		['clone', '-q', '--depth', '1', '--branch', 'feature', `file://${src}`, clone],
		{ stdio: 'ignore' }
	);
	execFileSync('git', ['fetch', '-q', '--depth', '1', 'origin', 'main:main'], {
		cwd: clone,
		stdio: 'ignore'
	});
	assert.throws(
		() => compute_affected(input(clone, { base: 'main', head: 'feature' })),
		/no merge base in the history fetched \(this is a shallow clone: fetch more history/
	);
});

test('complete is false when only a package is unknown, every bench seen', () => {
	const dir = repo(
		{
			'package.json': JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
			'packages/lib/package.json': JSON.stringify({ name: '@w/lib', exports: './src/x.ts' }),
			'packages/lib/src/x.ts': 'export const x = 1;\n',
			'packages/dyn/package.json': JSON.stringify({ name: '@w/dyn' }),
			'packages/dyn/index.js': 'import(globalThis.x);\n',
			'bench/lib.bench.ts': "import '@w/lib';\n"
		},
		{ 'packages/lib/src/x.ts': 'export const x = 2;\n' }
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(states(r), { 'bench/lib.bench.ts': 'affected' });
	assert.equal(r.packages.find((p) => p.dir === 'packages/dyn')!.state, 'unknown');
	assert.deepEqual(r.unreached, []);
	assert.equal(r.complete, false);
});

test('a changed lockfile does not count a workspace package imported by name as a registry package', () => {
	const dir = repo(
		{
			'package.json': JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
			'pnpm-lock.yaml': 'a: 1\n',
			'packages/lib/package.json': JSON.stringify({ name: '@w/lib', exports: './src/x.ts' }),
			'packages/lib/src/x.ts': 'export {};\n',
			'bench/lib.bench.ts': "import '@w/lib';\n"
		},
		{ 'pnpm-lock.yaml': 'a: 2\n' }
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(states(r), { 'bench/lib.bench.ts': 'unaffected' });
	assert.deepEqual(r.unreached, []);
	assert.equal(r.complete, true);
});

test('unreached says why: a code file outside every package nothing imports, and a file read at runtime', () => {
	const dir = repo(
		{ 'bench/a.bench.ts': 'export {};\n', 'tools/x.ts': 'export {};\n', 'data.txt': '1\n' },
		{ 'tools/x.ts': 'export const x = 1;\n', 'data.txt': '2\n' }
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(r.unreached, [
		{ path: 'data.txt', why: 'no static import reaches it; a runtime file read is not seen' },
		{ path: 'tools/x.ts', why: 'no bench and no package imports it' }
	]);
	assert.equal(r.complete, false);
});

test('a workspace package the head no longer has is removed, with its package.json deletion', () => {
	const dir = repo(
		{
			'package.json': JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
			'packages/old/package.json': JSON.stringify({ name: '@w/old' }),
			'packages/old/index.js': 'export {};\n',
			'bench/a.bench.ts': 'export {};\n'
		},
		null,
		['packages/old']
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(
		r.packages.find((p) => p.dir === 'packages/old'),
		{
			name: '@w/old',
			dir: 'packages/old',
			state: 'removed',
			reasons: [
				{
					kind: 'changed',
					chain: ['packages/old/package.json'],
					file: 'packages/old/package.json',
					status: 'deleted',
					side: 'base'
				}
			]
		}
	);
	assert.deepEqual(
		r.packages.map((p) => p.dir),
		['', 'packages/old']
	);
});

test('a preload the commit config names that is no file in the commit makes every bench unknown', () => {
	const dir = repo(
		{
			'package.json': PKG,
			'heisenbench.config.ts': CONFIG,
			'bench/a.bench.ts': 'export {};\n'
		},
		{
			'heisenbench.config.ts':
				"export default { benches: ['bench/*.bench.ts'], import: ['./missing.ts'] };\n"
		}
	);
	commit(dir, { 'bench/b.bench.ts': 'export {};\n' });
	const r = compute_affected({ dir, base: 'HEAD~1', head: 'HEAD' });
	assert.deepEqual(states(r), { 'bench/a.bench.ts': 'unknown', 'bench/b.bench.ts': 'affected' });
	assert.deepEqual(bench(r, 'bench/a.bench.ts').reasons, [
		{
			kind: 'unknown',
			chain: ['bench/a.bench.ts', 'missing.ts'],
			file: 'missing.ts',
			line: 1,
			why: 'a preload the config names, which is no file in this commit'
		}
	]);
});

test('every require form that is not a direct call of a literal is unknown, with its line; require.resolve, typeof require and require.main === module stay quiet; a renamed or destructured createRequire is read', () => {
	const blind_forms = [
		"require.call(null, './a.cjs');",
		"require.apply(null, ['./a.cjs']);",
		'const rb = require.bind(null);',
		"require.main.require('./a.cjs');",
		'const mr = module.require;',
		"process.mainModule.require('./a.cjs');",
		"module.parent.require('./a.cjs');",
		"createRequire(import.meta.url).call(null, './a.cjs');",
		"require[name]('./a.cjs');",
		'const cr2 = m.createRequire;',
		"Module._load('./a.cjs');",
		'f(createRequire);'
	];
	const quiet = [
		"require.resolve('./q.cjs');",
		"require.resolve.paths('./q.cjs');",
		"if (typeof require === 'function') {}",
		'if (require.main === module) {}',
		'const o = { require: 1 }; o.require;',
		'function own(require) { return 1; }'
	];
	const head = [
		"import * as m from 'node:module';",
		"import Module from 'node:module';",
		"const { createRequire: cr } = await import('node:module');",
		"cr(import.meta.url)('./a.cjs');",
		"const { createRequire: cr3 } = require('module');",
		"cr3(__filename)('./b.cjs');",
		"m.createRequire(import.meta.url)('./c.cjs');"
	];
	const r = imports_of('x.ts', [...head, ...quiet, ...blind_forms].join('\n') + '\n');
	assert.deepEqual(r.imports, [
		{ specifier: 'node:module', line: 1, kind: 'import' },
		{ specifier: 'node:module', line: 2, kind: 'import' },
		{ specifier: 'node:module', line: 3, kind: 'import' },
		{ specifier: './a.cjs', line: 4, kind: 'require' },
		{ specifier: 'module', line: 5, kind: 'require' },
		{ specifier: './b.cjs', line: 6, kind: 'require' },
		{ specifier: './c.cjs', line: 7, kind: 'require' }
	]);
	const first = head.length + quiet.length + 1;
	assert.deepEqual(
		r.blind.map((b) => b.line),
		blind_forms.map((_, i) => first + i),
		JSON.stringify(r.blind)
	);

	// the reviewer's cases: a bench loads lib/a.cjs, which requires lib/b.cjs; only b.cjs changed
	const loads: Record<string, string> = {
		call: "require.call(null, '../lib/a.cjs');\n",
		bind: "const r = require.bind(null);\nr('../lib/a.cjs');\n",
		cr: "const { createRequire: cr } = await import('node:module');\ncr(import.meta.url)('../lib/a.cjs');\n",
		main: "require.main.require('../lib/a.cjs');\n",
		mreq: "const r = module.require;\nr('../lib/a.cjs');\n"
	};
	const base: Record<string, string> = {
		'package.json': PKG,
		'lib/a.cjs': "require('./b.cjs');\n",
		'lib/b.cjs': 'module.exports = 1;\n'
	};
	for (const [k, v] of Object.entries(loads)) base[`bench/${k}.bench.ts`] = v;
	const dir = repo(base, { 'lib/b.cjs': 'module.exports = 2;\n' });
	const c = compute_affected(input(dir));
	assert.deepEqual(states(c), {
		'bench/bind.bench.ts': 'unknown',
		'bench/call.bench.ts': 'unknown',
		'bench/cr.bench.ts': 'affected',
		'bench/main.bench.ts': 'unknown',
		'bench/mreq.bench.ts': 'unknown'
	});
	for (const b of ['bind', 'call', 'main', 'mreq']) {
		const why = bench(c, `bench/${b}.bench.ts`).reasons[0]!;
		assert.ok(why.kind === 'unknown' && why.file === `bench/${b}.bench.ts`, JSON.stringify(why));
	}
	assert.equal(c.complete, false);
});

test('a preload outside the repository is unknown under a path the same on every machine, and says it is outside the repository', () => {
	const dir = repo(
		{ 'package.json': PKG, 'heisenbench.config.ts': CONFIG, 'bench/a.bench.ts': 'export {};\n' },
		{
			'heisenbench.config.ts':
				"export default { benches: ['bench/*.bench.ts'], import: ['/opt/outside/pre.ts', '../up.ts'] };\n"
		}
	);
	commit(dir, { 'other.txt': 'x\n' });
	const r = compute_affected({ dir, base: 'HEAD~1', head: 'HEAD' });
	const why = 'a preload the config names, outside the repository';
	assert.deepEqual(bench(r, 'bench/a.bench.ts').reasons, [
		{ kind: 'unknown', chain: ['bench/a.bench.ts', '../up.ts'], file: '../up.ts', line: 1, why },
		{
			kind: 'unknown',
			chain: ['bench/a.bench.ts', '/opt/outside/pre.ts'],
			file: '/opt/outside/pre.ts',
			line: 1,
			why
		}
	]);
	const json = JSON.stringify(r);
	assert.ok(!json.includes(realpathSync(dir)) && !json.includes(dir), json);
});

test('require of ./x next to x.js and x.json is x.js', () => {
	const dir = repo(
		{
			'package.json': PKG,
			'src/x.js': 'module.exports = 1;\n',
			'src/x.json': '{"a":1}\n',
			'src/load.cts': "require('./x');\n",
			'bench/a.bench.ts': "import '../src/load.cts';\n"
		},
		{ 'src/x.js': 'module.exports = 2;\n' }
	);
	const r = compute_affected(input(dir));
	assert.deepEqual(states(r), { 'bench/a.bench.ts': 'affected' });
	assert.deepEqual(bench(r, 'bench/a.bench.ts').reasons[0]!.chain, [
		'bench/a.bench.ts',
		'src/load.cts',
		'src/x.js'
	]);
	assert.equal(r.complete, true);
});

test('a config above the root gives bench globs from its own directory', () => {
	const dir = repo(
		{
			'package.json': PKG,
			'heisenbench.config.ts': "export default { benches: ['app/bench/*.bench.ts'] };\n",
			'app/bench/a.bench.ts': 'export {};\n'
		},
		{ 'app/bench/a.bench.ts': 'export const a = 1;\n' }
	);
	const r = compute_affected({ dir: join(dir, 'app'), base: 'HEAD~1', head: 'HEAD' });
	assert.equal(r.root, 'app');
	assert.deepEqual(states(r), { 'app/bench/a.bench.ts': 'affected' });
});

test('a config file that is a symbolic link is read from the file it names in the commit; a link to no file is INVALID_CONFIG', () => {
	const dir = temp_dir('heisenbench-affected-');
	git(dir, 'init', '-q', '-b', 'main');
	write_files(dir, {
		'package.json': PKG,
		'config/real.ts': "export default { benches: ['perf/*.bench.ts'] };\n",
		'perf/a.bench.ts': 'export {};\n'
	});
	symlinkSync('config/real.ts', join(dir, 'heisenbench.config.ts'));
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'c');
	commit(dir, { 'perf/a.bench.ts': 'export const a = 1;\n' });
	const r = compute_affected({ dir, base: 'HEAD~1', head: 'HEAD' });
	assert.deepEqual(states(r), { 'perf/a.bench.ts': 'affected' });

	commit(dir, {}, ['config/real.ts']);
	assert.throws(
		() => compute_affected({ dir, base: 'HEAD~1', head: 'HEAD' }),
		(e: unknown) =>
			e instanceof ConfigError &&
			/is a symbolic link to config\/real\.ts, which is no file/.test(e.message)
	);
});

test('node:module bound by require or import() is the module namespace: Module._load, a computed key and Module.prototype.require are unknown; a comparison, typeof createRequire and a name in a type load nothing', () => {
	const quiet = [
		'if (require !== undefined) {}',
		"if (typeof createRequire === 'function') {}",
		'type R = typeof require;',
		'let q: typeof module.require;'
	];
	const blind_forms = [
		"M._load('./a.cjs');",
		"N._load('./a.cjs');",
		'N[k];',
		"Mod.prototype.require.call(module, './a.cjs');",
		"module.constructor._load('./a.cjs');"
	];
	const head = [
		"const M = require('node:module');",
		"const N = await import('module');",
		"import * as Mod from 'node:module';"
	];
	const r = imports_of('x.ts', [...head, ...quiet, ...blind_forms].join('\n') + '\n');
	const first = head.length + quiet.length + 1;
	assert.deepEqual(
		r.blind.map((b) => b.line),
		blind_forms.map((_, i) => first + i),
		JSON.stringify(r.blind)
	);
});

test('a preload a config in a subdirectory names outside the repository is named from the top of the repository', () => {
	const dir = repo(
		{
			'package.json': PKG,
			'app/heisenbench.config.ts': CONFIG,
			'app/bench/a.bench.ts': 'export {};\n'
		},
		{
			'app/heisenbench.config.ts':
				"export default { benches: ['bench/*.bench.ts'], import: ['../../up.ts'] };\n"
		}
	);
	commit(dir, { 'other.txt': 'x\n' });
	const r = compute_affected({
		dir: join(dir, 'app'),
		base: 'HEAD~1',
		head: 'HEAD'
	});
	assert.deepEqual(bench(r, 'app/bench/a.bench.ts').reasons, [
		{
			kind: 'unknown',
			chain: ['app/bench/a.bench.ts', '../up.ts'],
			file: '../up.ts',
			line: 1,
			why: 'a preload the config names, outside the repository'
		}
	]);
});

/**
 * Bench bodies that reach lib/a.cjs (which requires lib/b.cjs) in a form the require reader does
 * not read (some only in CommonJS, some only in an ES module). Each must make its bench unknown:
 * the round 3 review's cases, then other ways to reach the module loader or run code made from a
 * string.
 */
const HIDDEN_LOADS: Record<string, string> = {
	'module-import-load': "import { Module } from 'node:module';\nModule._load('../lib/a.cjs');\n",
	'module-require-load': "require('module')._load('../lib/a.cjs');\n",
	'module-require-class-load': "require('module').Module._load('../lib/a.cjs');\n",
	'builtin-load': "process.getBuiltinModule('module')._load('../lib/a.cjs');\n",
	'import-default-load':
		"const m = await import('node:module');\nm.default._load('../lib/a.cjs');\n",
	'named-load': "import { _load } from 'node:module';\n_load('../lib/a.cjs');\n",
	'prototype-require':
		"import { Module } from 'node:module';\nModule.prototype.require.call(module, '../lib/a.cjs');\n",
	'builtin-key':
		"const k = 'createRequire';\nprocess.getBuiltinModule('module')[k](import.meta.url)('../lib/a.cjs');\n",
	'require-key': "const k = 'createRequire';\nrequire('module')[k](__filename)('../lib/a.cjs');\n",
	'pattern-key':
		"const k = 'createRequire';\nconst { [k]: cr } = require('module');\ncr(__filename)('../lib/a.cjs');\n",
	'main-value': "const m = require.main;\nm.require('../lib/a.cjs');\n",
	'cache-value': "Object.values(require.cache)[0].require('../lib/a.cjs');\n",
	'module-alias': "const mm = module;\nmm.require('../lib/a.cjs');\n",
	'module-pattern': "const { require: r } = module;\nr('../lib/a.cjs');\n",
	'process-pattern': "const { mainModule } = process;\nmainModule.require('../lib/a.cjs');\n",
	'global-process': "globalThis.process.mainModule.require('../lib/a.cjs');\n",
	'eval-code': 'eval("require(\'../lib/a.cjs\')");\n',
	'eval-value': "eval('require')('../lib/a.cjs');\n",
	'indirect-eval': '(0, eval)("process.mainModule.require(\'../lib/a.cjs\')");\n',
	'new-function': 'new Function("return require(\'../lib/a.cjs\')")();\n',
	'constructor-chain':
		'({}).constructor.constructor("return process")().mainModule.require(\'../lib/a.cjs\');\n',
	'process-chain':
		"const p = process.once('exit', () => {});\nconst { mainModule: mm } = p;\nconst { require: r } = mm;\nr('../lib/a.cjs');\n",
	'global-key': "const k = 'process';\nglobalThis[k].getBuiltinModule('module');\n",
	vm: "import vm from 'node:vm';\nvm.runInThisContext(\"process.mainModule.require('../lib/a.cjs')\");\n",
	arguments: "const r = arguments[1];\nr('../lib/a.cjs');\n",
	'module-reexport': "export { Module } from 'node:module';\n",
	'loose-maker': "const k = { createRequire };\nk.createRequire(import.meta.url)('../lib/a.cjs');\n"
};

/** The line of each HIDDEN_LOADS body the bench's unknown reason names. */
const HIDDEN_LINES: Record<string, number> = {
	'module-import-load': 1,
	'module-require-load': 1,
	'module-require-class-load': 1,
	'builtin-load': 1,
	'import-default-load': 2,
	'named-load': 1,
	'prototype-require': 1,
	'builtin-key': 2,
	'require-key': 2,
	'pattern-key': 2,
	'main-value': 1,
	'cache-value': 1,
	'module-alias': 1,
	'module-pattern': 1,
	'process-pattern': 1,
	'global-process': 1,
	'eval-code': 1,
	'eval-value': 1,
	'indirect-eval': 1,
	'new-function': 1,
	'constructor-chain': 1,
	'process-chain': 1,
	'global-key': 2,
	vm: 1,
	arguments: 1,
	'module-reexport': 1,
	'loose-maker': 1
};

test('the require reader is an allow list: every form it does not read as require, or know loads nothing, makes the bench unknown with the file and line', () => {
	const base: Record<string, string> = {
		'package.json': PKG,
		'lib/a.cjs': "require('./b.cjs');\n",
		'lib/b.cjs': 'module.exports = 1;\n'
	};
	for (const [k, v] of Object.entries(HIDDEN_LOADS)) base[`bench/${k}.bench.ts`] = v;
	// a bench that imports lib/a.cjs, so the change is reached and only the unknowns make the
	// answer incomplete
	base['bench/direct.bench.ts'] = "import '../lib/a.cjs';\n";
	const dir = repo(base, { 'lib/b.cjs': 'module.exports = 2;\n' });
	const c = compute_affected(input(dir));
	const wrong = Object.keys(HIDDEN_LOADS).filter((k) => {
		const b = bench(c, `bench/${k}.bench.ts`);
		const why = b.reasons[0];
		return !(
			b.state === 'unknown' &&
			why?.kind === 'unknown' &&
			why.file === b.file &&
			why.line === HIDDEN_LINES[k]
		);
	});
	assert.deepEqual(wrong, []);
	assert.equal(bench(c, 'bench/direct.bench.ts').state, 'affected');
	assert.deepEqual(c.unreached, []);
	assert.equal(c.complete, false);
	// each one names the line of the load it cannot read
	for (const [k, v] of Object.entries(HIDDEN_LOADS)) {
		const r = imports_of(`bench/${k}.bench.ts`, v);
		assert.ok(r.blind.length > 0, `${k}: ${JSON.stringify(r)}`);
	}
});

test('the require reader reads a direct call of require and of a proven createRequire, and keeps quiet only on forms that load nothing', () => {
	const read = [
		"require('./a.cjs');",
		'require(`./b.cjs`);',
		"require?.('./c.cjs');",
		"import { createRequire } from 'node:module';",
		'const req = createRequire(import.meta.url);',
		"req('./d.cjs');",
		"import * as m from 'node:module';",
		"m.createRequire(import.meta.url)('./e.cjs');",
		"require('module').createRequire(__filename)('./f.cjs');",
		"const { createRequire: cr } = await import('node:module');",
		"cr(import.meta.url)('./g.cjs');"
	];
	const quiet = [
		"if (typeof require === 'function') {}",
		"require.resolve('./q.cjs');",
		"require.resolve.paths('./q.cjs');",
		'if (require.main === module) {}',
		"if (typeof require.cache === 'object') {}",
		'module.exports = { a: 1 };',
		'module.exports.b = 2;',
		'exports.c = 3;',
		"if (typeof module !== 'undefined') {}",
		'const e = process.env.HOME; process.exitCode = 1; process.stdout.write(e);',
		"process.on('exit', () => {});",
		'const { env, argv } = process;',
		"if (typeof process === 'object') {}",
		'globalThis.__sink = 1;',
		'if (x instanceof Function) {}',
		'const n = x.constructor.name;',
		'function f() { return arguments[0]; }',
		"require('module');",
		"const rs = createRequire('/elsewhere/').resolve('x');",
		'if (a instanceof b.constructor) {}',
		'Foo.prototype.constructor = Foo;',
		'for (const module of list) use(module.id);',
		'function g(process, global) { return [process.mainModule, global.process]; }',
		'function h() { if (x) { var eval = 1; } return eval; }',
		'try {} catch (Function) { Function(1); }',
		'const arrow = (require) => require(name);'
	];
	const r = imports_of('x.ts', [...read, ...quiet].join('\n') + '\n');
	assert.deepEqual(
		r.imports
			.filter((i) => i.kind === 'require' && i.specifier.startsWith('./'))
			.map((i) => i.specifier),
		['./a.cjs', './b.cjs', './c.cjs', './d.cjs', './e.cjs', './f.cjs', './g.cjs']
	);
	assert.deepEqual(r.blind, []);
});

test('the require reader makes unknown each use of the loader roots it does not allow, one line each', () => {
	const head = [
		"import { createRequire } from 'node:module';",
		'const req = createRequire(import.meta.url);',
		'declare const process: { mainModule: unknown };'
	];
	const blind_forms = [
		'delete require.cache[k];',
		'const c = require.cache;',
		'const fm = require.main.filename;',
		'const ex = require.extensions;',
		"module.require('./a.cjs');",
		'const p = module.parent;',
		"config.require('x');",
		"loader._load('x');",
		'const env = process;',
		'process.binding("fs");',
		"process.on('exit', () => {}).on('x', () => {});",
		'const { mainModule, ...rest } = process;',
		'f(module);',
		'const g = req;',
		"createRequire('/elsewhere/')('./x.cjs');",
		'const own = createRequire(import.meta.url).main;',
		'const t = globalThis.require;',
		'Function.prototype.constructor("1");',
		"x.constructor('1');",
		"import { isBuiltin } from 'node:module';",
		'export { createRequire };',
		'const mk = createRequire;',
		"x.require.call(null, './a.cjs');",
		"obj.createRequire(import.meta.url)('./x.cjs');",
		"x.constructor.call(null, '1');",
		'{ const module = 1; } module.id;',
		"import('node:module').then((m) => m.Module._load('./a.cjs'));",
		"const M2 = req('module');",
		"const mk2 = require('module').createRequire;",
		'const { mainModule: mm2 } = process;',
		"const gp = globalThis.process.getBuiltinModule('vm');",
		"(() => arguments[1])()('x');",
		"let F; F = fn.constructor; F('1');"
	];
	const r = imports_of('x.ts', [...head, ...blind_forms].join('\n') + '\n');
	const first = head.length + 1;
	assert.deepEqual(
		r.blind.map((b) => b.line),
		blind_forms.map((_, i) => first + i),
		JSON.stringify(r.blind)
	);
	// a createRequire that is not proven, or from another path, reads nothing
	assert.deepEqual(
		r.imports.filter((i) => i.specifier.startsWith('.')),
		[],
		JSON.stringify(r.imports)
	);
});

test('in CommonJS a top-level var or function named require, module, exports, __filename or __dirname is the module wrapper binding, not a local; in an ES module it is a local', () => {
	const text = [
		'var require;',
		"require('./a.cjs');",
		'if (false) { var module; }',
		'const mm = module;',
		'function exports() {}',
		'var __filename, __dirname;'
	].join('\n');
	for (const file of ['x.cjs', 'x.cts', 'x.js', 'x.ts']) {
		const r = imports_of(file, text + '\n');
		assert.deepEqual(
			r.imports.map((i) => i.specifier),
			['./a.cjs'],
			`${file}: ${JSON.stringify(r)}`
		);
		assert.deepEqual(
			r.blind.map((b) => b.line),
			[4],
			`${file}: ${JSON.stringify(r)}`
		);
	}
	for (const file of ['x.mjs', 'x.mts']) {
		const r = imports_of(file, text + '\n');
		assert.deepEqual(r, { imports: [], blind: [] }, file);
	}
	// a Svelte <script> is an ES module
	assert.deepEqual(imports_of('c.svelte', `<script>\n${text}\n</script>\n`), {
		imports: [],
		blind: []
	});
	// a function declaration at the top is the wrapper's name too
	const fn = "function require() {}\nrequire('./c.cjs');\n";
	assert.deepEqual(
		imports_of('f.cjs', fn).imports.map((i) => i.specifier),
		['./c.cjs']
	);
	assert.deepEqual(imports_of('f.mjs', fn), { imports: [], blind: [] });
	// only at the top: a var in a function, or a const at the top, is a local
	const inner = [
		'function k() { var require = load; return require; }',
		'const module = make();',
		'use(module);'
	].join('\n');
	assert.deepEqual(imports_of('k.ts', inner + '\n'), { imports: [], blind: [] });
});

test('an import from node:process or process follows the rules of the global process: its data members are quiet, anything else is unknown, one line each', () => {
	const quiet = [
		"import process from 'node:process';",
		"import { env, argv } from 'node:process';",
		"import * as proc from 'process';",
		"const p2 = require('node:process');",
		"const { cwd } = require('process');",
		"const p3 = await import('node:process');",
		'const h = process.env.HOME ?? env.HOME; proc.exitCode = 1; p2.stdout.write(argv[0] + cwd());',
		"if (typeof p3 === 'object') {}",
		"require('node:process');"
	];
	const blind_forms = [
		"import { getBuiltinModule } from 'node:process';",
		"import { mainModule as mm } from 'process';",
		"process.getBuiltinModule('vm');",
		"proc.getBuiltinModule('vm');",
		'const q = p2;',
		"const { getBuiltinModule: g } = require('process');",
		"const p4 = (await import('node:process')).default;",
		"export { getBuiltinModule as gbm } from 'node:process';",
		"export * from 'process';",
		'export { p2 };',
		'const p5 = p3.mainModule;',
		"let p6; p6 = require('process');"
	];
	const r = imports_of('x.ts', [...quiet, ...blind_forms].join('\n') + '\n');
	const first = quiet.length + 1;
	assert.deepEqual(
		r.blind.map((b) => b.line),
		blind_forms.map((_, i) => first + i),
		JSON.stringify(r.blind)
	);
});

/**
 * Files that reach lib/b.cjs in a form the round 4 review found read as nothing. Each one's
 * bench must be affected (the require is read) or unknown at the line given, never unaffected.
 */
const ROUND4_PROBES: Record<
	string,
	{ body: string; state: 'affected' | 'unknown'; line?: number }
> = {
	'v1.cjs': { body: "var require;\nrequire('./b.cjs');\n", state: 'affected' },
	'v2.cjs': {
		body: "if (false) { var module; }\nconst mm = module; const r = mm.require; r('./b.cjs');\n",
		state: 'unknown',
		line: 2
	},
	'v4.mjs': {
		body: "import { getBuiltinModule } from 'node:process';\nconst { createRequire: cr } = getBuiltinModule('node:module');\ncr(import.meta.url)('./b.cjs');\n",
		state: 'unknown',
		line: 1
	},
	'v5.mjs': {
		body: "import p from 'node:process';\np.getBuiltinModule('vm').runInThisContext(\"process.mainModule.require('./b.cjs')\");\n",
		state: 'unknown',
		line: 2
	},
	'v6.mjs': {
		body: "import * as p from 'process';\nconst { createRequire: cr } = p.getBuiltinModule('node:module');\ncr(import.meta.url)('./b.cjs');\n",
		state: 'unknown',
		line: 2
	},
	'v7.cjs': {
		body: "const p = require('node:process');\nconst { createRequire: cr } = p.getBuiltinModule('module');\ncr(__filename)('./b.cjs');\n",
		state: 'unknown',
		line: 2
	},
	'v8.cjs': {
		body: "const { getBuiltinModule: g } = require('process');\nconst { createRequire: cr } = g('module');\ncr(__filename)('./b.cjs');\n",
		state: 'unknown',
		line: 1
	},
	'v9.mjs': {
		body: "const p = (await import('node:process')).default;\nconst { createRequire: cr } = p.getBuiltinModule('module');\ncr(import.meta.url)('./b.cjs');\n",
		state: 'unknown',
		line: 1
	},
	'g1.cjs': {
		body: "globalThis.process.getBuiltinModule('vm').runInThisContext(\"require('./b.cjs')\");\n",
		state: 'unknown',
		line: 1
	},
	'g2.cjs': { body: "(() => arguments[1])()('./b.cjs');\n", state: 'unknown', line: 1 },
	'g3.cjs': {
		body: 'let F;\nF = (() => 0).constructor;\nF("return this.process.mainModule.require(\'./b.cjs\')")();\n',
		state: 'unknown',
		line: 2
	}
};

test('the round 4 forms reach lib/b.cjs and are never unaffected: a CommonJS top-level var require or module, node:process imports, globalThis.process, an arrow arguments and a constructor assigned', () => {
	const base: Record<string, string> = {
		'package.json': PKG,
		'lib/b.cjs': 'module.exports = 1;\n',
		// imports b.cjs itself, so the change is reached and nothing is unreached
		'bench/direct.bench.ts': "import '../lib/b.cjs';\n"
	};
	for (const [k, p] of Object.entries(ROUND4_PROBES)) {
		base[`lib/${k}`] = p.body;
		base[`bench/${k}.bench.ts`] = `import '../lib/${k}';\n`;
	}
	const dir = repo(base, { 'lib/b.cjs': 'module.exports = 2;\n' });
	const c = compute_affected(input(dir));
	assert.equal(bench(c, 'bench/direct.bench.ts').state, 'affected');
	assert.deepEqual(c.unreached, []);
	const wrong = Object.entries(ROUND4_PROBES).flatMap(([k, p]) => {
		const b = bench(c, `bench/${k}.bench.ts`);
		const why = b.reasons[0];
		const ok =
			p.state === 'affected'
				? b.state === 'affected'
				: b.state === 'unknown' &&
					why?.kind === 'unknown' &&
					why.file === `lib/${k}` &&
					why.line === p.line;
		return ok ? [] : [`${k}: ${b.state} ${JSON.stringify(b.reasons)}`];
	});
	assert.deepEqual(wrong, []);
});

test('an exported declaration of a loader is unknown like export { name }: a createRequire result, process or node:module bound by require or import(), a createRequire pattern, and a function or class named for a loader', () => {
	const head = [
		"import { createRequire } from 'node:module';",
		'const require = createRequire(import.meta.url);'
	];
	const quiet = [
		'export const x = 1;',
		'export const { env } = process;',
		'export declare const window: unknown;',
		'export type T = typeof require;',
		'export function f() {}'
	];
	const blind_forms = [
		'export const req = createRequire(import.meta.url);',
		'export let other = 1, req2 = createRequire(import.meta.url);',
		"export var p = require('process');",
		"export const p2 = await import('node:process');",
		"export const M = require('module');",
		"export const M2 = await import('node:module');",
		"export const { createRequire: cr } = await import('node:module');",
		'export function module() {}',
		'export class process {}',
		'export default req;'
	];
	const r = imports_of('x.ts', [...head, ...quiet, ...blind_forms].join('\n') + '\n');
	const first = head.length + quiet.length + 1;
	assert.deepEqual(
		r.blind.map((b) => b.line),
		blind_forms.map((_, i) => first + i),
		JSON.stringify(r.blind)
	);
});

test('a TypeScript export = of a loader is unknown, with its line', () => {
	const cts = imports_of(
		'x.cts',
		"const { createRequire } = require('node:module');\nconst req = createRequire(__filename);\nexport = req;\n"
	);
	assert.deepEqual(
		cts.blind.map((b) => b.line),
		[3],
		JSON.stringify(cts.blind)
	);
	const ts = imports_of('x.ts', 'const x = 1;\nexport = process;\n');
	assert.deepEqual(
		ts.blind.map((b) => b.line),
		[2],
		JSON.stringify(ts.blind)
	);
});

/**
 * Pairs of files: `lib/e*` exports a loader, `lib/u*` imports it and loads lib/b.cjs through it.
 * Each `u*` bench must be unknown at the line of the export in `e*`, never unaffected.
 */
const EXPORT_PROBES: Record<string, { exporter: string; user: string; line: number }> = {
	'1.mjs': {
		exporter:
			"import { createRequire } from 'node:module';\nexport const req = createRequire(import.meta.url);\n",
		user: "import { req } from './e1.mjs';\nreq('./b.cjs');\n",
		line: 2
	},
	'2.ts': {
		exporter:
			"import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nexport const p = require('process');\n",
		user: "import { p } from './e2.ts';\nconst { createRequire: cr } = p.getBuiltinModule('module');\ncr(import.meta.url)('./b.cjs');\n",
		line: 3
	},
	'3.mjs': {
		exporter: "export const p = await import('node:process');\n",
		user: "import { p } from './e3.mjs';\nconst { createRequire: cr } = p.default.getBuiltinModule('module');\ncr(import.meta.url)('./b.cjs');\n",
		line: 1
	},
	'4.ts': {
		exporter:
			"import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nexport const M = require('module');\n",
		user: "import { M } from './e4.ts';\nconst { createRequire: cr } = M;\ncr(import.meta.url)('./b.cjs');\n",
		line: 3
	},
	'5.mjs': {
		exporter: "export const { createRequire: cr } = await import('node:module');\n",
		user: "import { cr } from './e5.mjs';\ncr(import.meta.url)('./b.cjs');\n",
		line: 1
	},
	'6.mjs': {
		exporter:
			"import { createRequire } from 'node:module';\nexport default createRequire(import.meta.url);\n",
		user: "import req from './e6.mjs';\nreq('./b.cjs');\n",
		line: 2
	},
	'7.cts': {
		exporter:
			"const { createRequire } = require('node:module');\nconst req = createRequire(__filename);\nexport = req;\n",
		user: "const req = require('./e7.cts');\nreq('./b.cjs');\n",
		line: 3
	},
	'8.cts': {
		exporter: 'const x = 1;\nexport = process;\n',
		user: "const p = require('./e8.cts');\nconst { createRequire: cr } = p.getBuiltinModule('module');\ncr(__filename)('./b.cjs');\n",
		line: 2
	},
	'9.cts': {
		exporter:
			"const { createRequire } = require('node:module');\nconst req = createRequire(__filename);\nexport = <any>req;\n",
		user: "const req = require('./e9.cts');\nreq('./b.cjs');\n",
		line: 3
	},
	'10.ts': {
		exporter: "import * as nm from 'node:module';\nexport import cr = nm.createRequire;\n",
		user: "import { cr } from './e10.ts';\ncr(import.meta.url)('./b.cjs');\n",
		line: 2
	},
	'11.ts': {
		exporter: "import * as nm from 'node:module';\nexport import m2 = nm;\n",
		user: "import { m2 } from './e11.ts';\nconst { createRequire: cr } = m2;\ncr(import.meta.url)('./b.cjs');\n",
		line: 2
	},
	'12.ts': {
		exporter:
			"import { createRequire } from 'node:module';\nconst req = createRequire(import.meta.url);\nexport const r = <any>req;\n",
		user: "import { r } from './e12.ts';\nr('./b.cjs');\n",
		line: 3
	},
	'13.ts': {
		exporter:
			"import { createRequire } from 'node:module';\nconst req = createRequire(import.meta.url);\nexport const r = req<any>;\n",
		user: "import { r } from './e13.ts';\nr('./b.cjs');\n",
		line: 3
	}
};

test('a bench that loads lib/b.cjs through a loader another file exports is never unaffected: each export form is unknown at its line', () => {
	const base: Record<string, string> = {
		'package.json': PKG,
		'lib/b.cjs': 'module.exports = 1;\n',
		// imports b.cjs itself, so the change is reached and nothing is unreached
		'bench/direct.bench.ts': "import '../lib/b.cjs';\n"
	};
	for (const [k, p] of Object.entries(EXPORT_PROBES)) {
		base[`lib/e${k}`] = p.exporter;
		base[`lib/u${k}`] = p.user;
		base[`bench/u${k}.bench.ts`] = `import '../lib/u${k}';\n`;
	}
	const dir = repo(base, { 'lib/b.cjs': 'module.exports = 2;\n' });
	const c = compute_affected(input(dir));
	assert.equal(bench(c, 'bench/direct.bench.ts').state, 'affected');
	assert.deepEqual(c.unreached, []);
	const wrong = Object.entries(EXPORT_PROBES).flatMap(([k, p]) => {
		const b = bench(c, `bench/u${k}.bench.ts`);
		const why = b.reasons[0];
		const ok =
			b.state === 'unknown' &&
			why?.kind === 'unknown' &&
			why.file === `lib/e${k}` &&
			why.line === p.line;
		return ok ? [] : [`${k}: ${b.state} ${JSON.stringify(b.reasons)}`];
	});
	assert.deepEqual(wrong, []);
});

test('an exported declaration over several lines is unknown at the line of the declarator that binds the loader', () => {
	const r = imports_of(
		'x.mjs',
		"import { createRequire } from 'node:module';\nexport const a = 1,\n\tb = 2,\n\treq = createRequire(import.meta.url);\n"
	);
	assert.deepEqual(
		r.blind.map((b) => b.line),
		[4],
		JSON.stringify(r.blind)
	);
});

test('a loader under a TypeScript value node is unknown, one line each: <T>x, x<T>, x as T, import x = a.b, import x = a, an enum member value, export = <T>x', () => {
	const head = [
		"import { createRequire } from 'node:module';",
		"import * as nm from 'node:module';",
		'const req = createRequire(import.meta.url);'
	];
	const blind_forms = [
		'const r1 = <any>req;',
		'const r2 = req<any>;',
		'const r3 = <any>require;',
		'const r4 = require<any>;',
		'const r5 = req as any;',
		'const r7 = req!;',
		'const r8 = req satisfies unknown;',
		'import mm = nm.a.b;',
		'export const r6 = <any>req;',
		'import cr = nm.createRequire;',
		'import m2 = nm;',
		'export import cr2 = nm.createRequire;',
		'export import m3 = nm;',
		'enum E { A = req }'
	];
	const r = imports_of('x.ts', [...head, ...blind_forms].join('\n') + '\n');
	const first = head.length + 1;
	assert.deepEqual(
		r.blind.map((b) => b.line),
		blind_forms.map((_, i) => first + i),
		JSON.stringify(r.blind)
	);
	const cts = imports_of(
		'x.cts',
		"const { createRequire } = require('node:module');\nconst req = createRequire(__filename);\nexport = <any>req;\n"
	);
	assert.deepEqual(
		cts.blind.map((b) => b.line),
		[3],
		JSON.stringify(cts.blind)
	);
	// an exported import = binds a name, like any exported declaration
	const named = imports_of('x.ts', 'export import process = Foo.bar;\n');
	assert.deepEqual(
		named.blind.map((b) => b.line),
		[1],
		JSON.stringify(named.blind)
	);
});

test('a loader name only in a type, a key or a parameter loads nothing: each TypeScript node that holds only types stays quiet', () => {
	const head = [
		"import { createRequire } from 'node:module';",
		'const req = createRequire(import.meta.url);'
	];
	const quiet = [
		'let t1: req;',
		'let t2: typeof req;',
		"let t3: import('x').req;",
		'let t4: req.x;',
		'let t5: typeof req.main;',
		'function g(req: unknown): req is string { return true; }',
		'type Q1 = { req: 1 };',
		'type Q2 = { req(): void };',
		'type Q3 = { [req: string]: 1 };',
		"type Q4 = { [req in 'a']: 1 };",
		'type Q5 = [req: 1];',
		'type Q6<req> = 1;',
		'interface Q7 extends req {}',
		'class Q8 implements req {}',
		'abstract class Q9 { abstract req(): void }',
		'abstract class Q10 { abstract req: 1 }',
		'abstract class Q11 { abstract accessor req: 1 }',
		'class Q12 { accessor req = 1 }',
		'class Q13 { constructor(private req: 1) {} }',
		'type Q14 = (req: 1) => void;',
		'declare function q15(req: 1): void;',
		'enum Q16 { req = 1 }',
		'namespace Q17.req {}',
		'import q18 = Foo.require;'
	];
	const r = imports_of('x.ts', [...head, ...quiet].join('\n') + '\n');
	assert.deepEqual(r.blind, []);
});

/**
 * Files that load lib/b.cjs themselves through a TypeScript wrapper or an import =. Each one's
 * bench must be affected (the require is read) or unknown at the line given, never unaffected.
 */
const TS_PROBES: Record<string, { body: string; state: 'affected' | 'unknown'; line?: number }> = {
	'p1.cts': { body: "const r = <any>require;\nr('./b.cjs');\n", state: 'unknown', line: 1 },
	'p2.cts': { body: "const r = require<any>;\nr('./b.cjs');\n", state: 'unknown', line: 1 },
	'p3.ts': {
		body: "import * as nm from 'node:module';\nimport cr = nm.createRequire;\ncr(import.meta.url)('./b.cjs');\n",
		state: 'unknown',
		line: 2
	},
	'p4.ts': {
		body: "import * as nm from 'node:module';\nimport m2 = nm;\nconst { createRequire: cr } = m2;\ncr(import.meta.url)('./b.cjs');\n",
		state: 'unknown',
		line: 2
	},
	'p5.mjs': {
		body: "import { createRequire } from 'node:module';\nconst req = createRequire?.(import.meta.url);\nreq('./b.cjs');\n",
		state: 'affected'
	}
};

test('a file that loads lib/b.cjs through a TypeScript wrapper, an import = or an optional createRequire call is never unaffected', () => {
	const base: Record<string, string> = {
		'package.json': PKG,
		'lib/b.cjs': 'module.exports = 1;\n',
		// imports b.cjs itself, so the change is reached and nothing is unreached
		'bench/direct.bench.ts': "import '../lib/b.cjs';\n"
	};
	for (const [k, p] of Object.entries(TS_PROBES)) {
		base[`lib/${k}`] = p.body;
		base[`bench/${k}.bench.ts`] = `import '../lib/${k}';\n`;
	}
	const dir = repo(base, { 'lib/b.cjs': 'module.exports = 2;\n' });
	const c = compute_affected(input(dir));
	assert.equal(bench(c, 'bench/direct.bench.ts').state, 'affected');
	assert.deepEqual(c.unreached, []);
	const wrong = Object.entries(TS_PROBES).flatMap(([k, p]) => {
		const b = bench(c, `bench/${k}.bench.ts`);
		const why = b.reasons[0];
		const ok =
			p.state === 'affected'
				? b.state === 'affected'
				: b.state === 'unknown' &&
					why?.kind === 'unknown' &&
					why.file === `lib/${k}` &&
					why.line === p.line;
		return ok ? [] : [`${k}: ${b.state} ${JSON.stringify(b.reasons)}`];
	});
	assert.deepEqual(wrong, []);
});

test('a direct call of a require function through <T>x or x<T> is read as require', () => {
	const r = imports_of(
		'x.ts',
		"import { createRequire } from 'node:module';\nconst req = createRequire(import.meta.url);\n(<any>req)('./a.cjs');\n(req<any>)('./b.cjs');\nconst req2 = <any>createRequire(import.meta.url);\nreq2('./c.cjs');\n"
	);
	assert.deepEqual(r.blind, []);
	assert.deepEqual(
		r.imports.filter((i) => i.kind === 'require').map((i) => [i.specifier, i.line]),
		[
			['./a.cjs', 3],
			['./b.cjs', 4],
			['./c.cjs', 6]
		]
	);
});
