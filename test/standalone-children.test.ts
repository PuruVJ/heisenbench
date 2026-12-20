import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	ALIAS_ENV,
	BUILD_ENV,
	CONDITIONS_ENV,
	set_internal_env
} from '../src/loader/internal-env.ts';
import { names_loader } from '../src/loader/conditions-env.ts';
import { child_env } from '../src/proc.ts';
import { count_tree } from '../src/receipt/count.ts';
import { standalone_options } from '../src/upstream/index.ts';
import { temp_dir, write_files } from './helpers.ts';

/*
 * Children that work on no root of the command's get none of its build settings: a receipt
 * counts a published tarball in a scratch tree, and upstream's reproduction is a script anyone
 * runs with plain `node`. Each test runs with a command's settings set in this process, as the
 * CLI sets them (MODE 'CMD', `__CMD__` defined, a condition and an alias).
 */

const COMMAND = JSON.stringify({ env: { MODE: 'CMD' }, define: { __CMD__: '1' } });

/** `body` (awaited) with the command's settings set; cleared after. */
async function with_command<T>(body: () => T | Promise<T>): Promise<T> {
	set_internal_env(BUILD_ENV, COMMAND);
	set_internal_env(CONDITIONS_ENV, 'cmd-condition');
	set_internal_env(ALIAS_ENV, JSON.stringify({ '@cmd': './cmd' }));
	try {
		return await body();
	} finally {
		set_internal_env(BUILD_ENV, undefined);
		set_internal_env(CONDITIONS_ENV, undefined);
		set_internal_env(ALIAS_ENV, undefined);
	}
}

test("receipt: the listing child and every recount build the scratch tree with its own build settings (MODE, define), not the command's", async () => {
	const root = temp_dir('hb-receipt-standalone-');
	write_files(root, {
		'package.json': JSON.stringify({ private: true, type: 'module' }),
		'lib.js': `export function mode() {\n\treturn import.meta.env.MODE + ':' + typeof __CMD__;\n}\n`,
		'reads.bench.js': `import { bench } from 'heisenbench/bench';
import { mode } from './lib.js';

// on load too: the listing child only loads the file
if (mode() !== 'production:undefined') throw new Error('another build: ' + mode());

bench('reads the build', () => {
	const m = mode();
	if (m !== 'production:undefined') throw new Error('another build: ' + m);
	return m.length;
});
`
	});
	const got = await with_command(() =>
		count_tree({
			root,
			files: ['reads.bench.js'],
			work: temp_dir('hb-receipt-standalone-work-'),
			jobs: 1
		})
	);
	assert.deepEqual(got.failed, []);
	assert.deepEqual(
		got.cases.map((c) => c.name),
		['reads the build']
	);
});

test("upstream: the reproduction script and its own run start with none of the command's build settings, conditions or alias", async () => {
	const dir = temp_dir('hb-upstream-standalone-');
	const env = await with_command(() =>
		child_env(standalone_options(dir, { ...process.env, NODE_OPTIONS: '--max-old-space-size=64' }))
	);
	assert.equal(env[BUILD_ENV], undefined);
	assert.equal(env[CONDITIONS_ENV], undefined);
	assert.equal(env[ALIAS_ENV], undefined);
	assert.equal(names_loader(env.NODE_OPTIONS), false, String(env.NODE_OPTIONS));
	// the project's own flags are left out too
	assert.equal(env.NODE_OPTIONS, undefined);
});
