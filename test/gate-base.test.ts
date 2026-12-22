import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { path_from_top } from '../src/coverage/base.ts';

/* The pure path work of the gate's base (src/coverage/base.ts). */

test('path_from_top: a file at the top has no leading slash, and one below the globs folder keeps its folders', () => {
	const from = join('/', 'r');
	assert.equal(path_from_top(from, '', join(from, 'x.ts')), 'x.ts');
	assert.equal(path_from_top(from, 'apps', join(from, 'src', 'x.ts')), 'apps/src/x.ts');
	assert.equal(
		path_from_top(from, 'apps/pkg', join(from, '..', 'other', 'y.ts')),
		'apps/other/y.ts'
	);
	assert.equal(path_from_top(from, '', join(from, '..', 'out.ts')), '../out.ts');
});
