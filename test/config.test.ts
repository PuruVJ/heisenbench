import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_FILE, define_config, find_config, read_config } from '../src/config.ts';
import { alias_target } from '../src/loader/alias.ts';
import { defineConfig } from '../src/index.ts';
import { DEFAULT_ENV, build_of } from '../src/transform/env.ts';
import { temp_dir, write_files } from './helpers.ts';

const IMPORT = `import { defineConfig } from 'heisenbench';\n`;
const IMPORT_CONFIG = `import { defineConfig } from 'heisenbench/config';\n`;

test('config: the file is heisenbench.config.ts, and defineConfig hands back what it is given', () => {
	assert.equal(CONFIG_FILE, 'heisenbench.config.ts');
	const c = { importMetaEnv: { SSR: true } };
	assert.equal(defineConfig(c), c);
	assert.equal(define_config, defineConfig);
});

/** The env a run of `root` builds its code with. */
const env_at = (root: string) => build_of(find_config(root)).env;

test("config: a run's config is the nearest at or above its root, and its env is applied over the default", () => {
	const dir = temp_dir('heisenbench-config-found-');
	write_files(dir, {
		'package.json': JSON.stringify({ name: 'root' }),
		[CONFIG_FILE]: `${IMPORT}export default defineConfig({ importMetaEnv: { SSR: true, VITE_API: '/api' } });\n`,
		'packages/a/package.json': JSON.stringify({ name: 'a' }),
		'packages/b/package.json': JSON.stringify({ name: 'b' }),
		[`packages/b/${CONFIG_FILE}`]: `export default { importMetaEnv: { MODE: 'staging', N: -1, X: null } };\n`
	});
	assert.deepEqual(env_at(join(dir, 'packages/a/src')), {
		...DEFAULT_ENV,
		SSR: true,
		VITE_API: '/api'
	});
	// the nearest config wins whole: b's does not merge with the root's
	assert.deepEqual(env_at(join(dir, 'packages/b/deep')), {
		...DEFAULT_ENV,
		MODE: 'staging',
		N: -1,
		X: null
	});
});

test("config: the search stops at the git top level; a config above the repository is not the run's", () => {
	const dir = temp_dir('heisenbench-config-git-top-');
	write_files(dir, {
		[CONFIG_FILE]: `export default { importMetaEnv: { MODE: 'outside' } };\n`,
		'repo/.git/HEAD': 'ref: refs/heads/main\n',
		'repo/src/x.ts': ''
	});
	assert.equal(find_config(join(dir, 'repo/src')), null);
	assert.deepEqual(env_at(join(dir, 'repo/src')), DEFAULT_ENV);
	// a config at the top level itself is found; a worktree's or submodule's `.git` file counts
	write_files(dir, {
		[`repo/${CONFIG_FILE}`]: `export default { importMetaEnv: { MODE: 'top' } };\n`,
		'repo/sub/.git': 'gitdir: ../.git/modules/sub\n'
	});
	assert.equal(env_at(join(dir, 'repo/src')).MODE, 'top');
	assert.equal(find_config(join(dir, 'repo/sub/deep')), null);
	// outside git, up to the filesystem root
	assert.equal(env_at(join(dir, 'elsewhere')).MODE, 'outside');
});

test('config: a key the config sets wins over the default env', () => {
	const dir = temp_dir('heisenbench-config-wins-');
	write_files(dir, {
		'package.json': JSON.stringify({ name: 'p' }),
		[CONFIG_FILE]: `export default {\n\timportMetaEnv: { SSR: true, DEV: true, MODE: "test", BASE_URL: \`/app/\` }\n} satisfies object;\n`
	});
	assert.deepEqual(env_at(dir), {
		...DEFAULT_ENV,
		SSR: true,
		DEV: true,
		MODE: 'test',
		BASE_URL: '/app/'
	});
});

test('config: no config file anywhere is fine, and the env is the default', () => {
	const dir = temp_dir('heisenbench-config-none-');
	write_files(dir, { 'package.json': JSON.stringify({ name: 'p' }), 'src/x.ts': '' });
	assert.equal(read_config(dir), null);
	assert.deepEqual(env_at(join(dir, 'src')), DEFAULT_ENV);
});

test('config: an empty config and one without importMetaEnv read the default env', () => {
	const dir = temp_dir('heisenbench-config-empty-');
	write_files(dir, {
		[`a/${CONFIG_FILE}`]: `${IMPORT}export default defineConfig({});\n`,
		[`b/${CONFIG_FILE}`]: `export default {} as const;\n`
	});
	assert.deepEqual(read_config(join(dir, 'a')), {});
	assert.deepEqual(env_at(join(dir, 'a')), DEFAULT_ENV);
	assert.deepEqual(env_at(join(dir, 'b')), DEFAULT_ENV);
});

test('config: the default export is read as data, never run, and anything else fails out loud', () => {
	const dir = temp_dir('heisenbench-config-bad-');
	const cases: Array<[string, string, RegExp]> = [
		['no-default', `export const config = {};\n`, /must have a default export/],
		['not-object', `export default 1;\n`, /default export must be an object/],
		['computed', `const env = { SSR: true };\nexport default { importMetaEnv: env };\n`, /literal/],
		['call', `export default defineConfig(make());\n`, /literal/],
		['spread', `export default { ...base };\n`, /literal/],
		['unknown', `export default { importMetaENV: { SSR: true } };\n`, /unknown key importMetaENV/],
		[
			'bad-value',
			`export default { importMetaEnv: { DEV: [1] } };\n`,
			/importMetaEnv\.DEV must be a string/
		],
		['template', 'export default { importMetaEnv: { A: `${x}` } };\n', /literal/],
		['syntax', `export default {\n`, /does not parse/]
	];
	for (const [name, text, error] of cases) {
		write_files(dir, { [`${name}/${CONFIG_FILE}`]: text });
		assert.throws(() => find_config(join(dir, name)), error, name);
	}
	// it was never run: a side effect at the top level does nothing
	write_files(dir, {
		[`effect/${CONFIG_FILE}`]: `globalThis.__ran = true;\nexport default { importMetaEnv: { SSR: true } };\n`
	});
	assert.equal(env_at(join(dir, 'effect')).SSR, true);
	assert.equal((globalThis as { __ran?: boolean }).__ran, undefined);
});

test('config: the old package.json heisenbench.importMetaEnv field is refused, pointing at the config file', () => {
	const dir = temp_dir('heisenbench-config-old-field-');
	write_files(dir, {
		'package.json': JSON.stringify({ heisenbench: { importMetaEnv: { SSR: true } } })
	});
	assert.throws(() => find_config(dir), /heisenbench\.config\.ts/);
});

test('config: heisenbench/config exports defineConfig, in the source and the published exports', async () => {
	const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
		exports: Record<string, unknown>;
		publishConfig: { exports: Record<string, { types: string; default: string }> };
	};
	assert.equal(pkg.exports['./config'], './src/define-config.ts');
	assert.deepEqual(pkg.publishConfig.exports['./config'], {
		types: './dist/define-config.d.ts',
		default: './dist/define-config.js'
	});
	const entry = (await import('heisenbench/config')) as { defineConfig: typeof defineConfig };
	assert.equal(entry.defineConfig, defineConfig);
});

test('config: every key is read and checked; a bad value names its key', () => {
	const dir = temp_dir('heisenbench-config-keys-');
	write_files(dir, {
		[`ok/${CONFIG_FILE}`]: `${IMPORT_CONFIG}export default defineConfig({
	benches: ['bench/**/*.bench.ts'],
	import: ['./setup.ts'],
	alias: { '@': './src', '~lib/': '../lib/', vue: 'vue/dist/vue.esm.js' },
	conditions: ['svelte', 'browser'],
	define: { __DEV__: false, 'process.env.NODE_ENV': JSON.stringify('production'), A: '"a"', N: 1 },
	importMetaEnv: { SSR: true },
	cache: '.cache/heisenbench',
	outDir: 'reports',
	isolate: 'file',
	limits: { run: { timeoutMs: 600_000 }, 'verify-receipt': { timeoutMs: 1 } }
});\n`
	});
	assert.deepEqual(read_config(join(dir, 'ok')), {
		benches: ['bench/**/*.bench.ts'],
		import: ['./setup.ts'],
		alias: { '@': './src', '~lib/': '../lib/', vue: 'vue/dist/vue.esm.js' },
		conditions: ['svelte', 'browser'],
		// JSON.stringify of a literal is read as data: its JSON text
		define: { __DEV__: false, 'process.env.NODE_ENV': '"production"', A: '"a"', N: 1 },
		importMetaEnv: { SSR: true },
		cache: '.cache/heisenbench',
		outDir: 'reports',
		isolate: 'file',
		limits: { run: { timeoutMs: 600_000 }, 'verify-receipt': { timeoutMs: 1 } }
	});
	// the CLI's view: paths from the config's directory, package names as written
	const found = find_config(join(dir, 'ok'))!;
	assert.equal(found.file, join(dir, 'ok', CONFIG_FILE));
	assert.deepEqual(found.import, [join(dir, 'ok/setup.ts')]);
	assert.deepEqual(found.alias, {
		'@': join(dir, 'ok/src'),
		'~lib/': join(dir, 'lib'),
		vue: 'vue/dist/vue.esm.js'
	});
	assert.equal(found.cache, join(dir, 'ok/.cache/heisenbench'));
	assert.equal(found.outDir, join(dir, 'ok/reports'));
	// found from a directory below it, and none above the temp root
	assert.equal(find_config(join(dir, 'ok/a/b'))!.file, found.file);
	assert.equal(find_config(dir), null);
	const bad: Array<[string, RegExp]> = [
		[`{ benches: 'x' }`, /benches must be an array of strings/],
		[`{ benches: [''] }`, /benches must be an array of strings/],
		[`{ import: [1] }`, /import must be an array of strings/],
		[`{ alias: { './x': './y' } }`, /alias: "\.\/x" is not a bare specifier/],
		[`{ alias: { x: 1 } }`, /alias\.x must be a path or a package name/],
		[`{ conditions: ['a,b'] }`, /conditions: "a,b" is not one name/],
		[`{ define: { 'a-b': 1 } }`, /define\.a-b: a key is a name or dotted names/],
		[`{ define: { 'import.meta.env.X': 1 } }`, /set import\.meta\.env with importMetaEnv/],
		[`{ define: { X: [1] } }`, /define\.X must be a string, number, boolean or null/],
		[
			`{ define: { X: '1); f(' } }`,
			/define\.X: a string value is JavaScript code, and "1\); f\(" is not one expression/
		],
		[`{ define: { X: '' } }`, /define\.X: a string value is JavaScript code/],
		[`{ define: { X: JSON.stringify(a) } }`, /literal/],
		[`{ cache: '' }`, /cache must be a path/],
		[`{ outDir: 1 }`, /outDir must be a path/],
		[`{ isolate: 'case' }`, /isolate takes 'file'/],
		[`{ limits: { runn: { timeoutMs: 1 } } }`, /limits: unknown command runn/],
		[`{ limits: { run: 5 } }`, /limits\.run must be an object/],
		[`{ limits: { run: { ms: 5 } } }`, /limits\.run: unknown key ms \(known: timeoutMs\)/],
		[`{ limits: { run: { timeoutMs: 0 } } }`, /limits\.run\.timeoutMs must be a number above 0/]
	];
	for (const [i, [body, error]] of bad.entries()) {
		write_files(dir, { [`bad${i}/${CONFIG_FILE}`]: `export default ${body};\n` });
		assert.throws(() => read_config(join(dir, `bad${i}`)), error, body);
	}
});

test('config alias: the longest key wins, whatever order the keys are written in', () => {
	const short_first = { '@': '/p/src', '@/util': '/p/lib/util', 'x/': '/p/x/', 'x/y/': '/p/xy/' };
	const long_first = { 'x/y/': '/p/xy/', 'x/': '/p/x/', '@/util': '/p/lib/util', '@': '/p/src' };
	for (const alias of [short_first, long_first]) {
		assert.equal(alias_target('@/util/sum', alias), '/p/lib/util/sum');
		assert.equal(alias_target('@/util', alias), '/p/lib/util');
		assert.equal(alias_target('@/other', alias), '/p/src/other');
		assert.equal(alias_target('x/y/z', alias), '/p/xy/z');
		assert.equal(alias_target('x/z', alias), '/p/x/z');
		assert.equal(alias_target('@scope/pkg', alias), null);
	}
});
