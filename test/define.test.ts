import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SourceMapInput } from '@jridgewell/trace-mapping';
import { DEFAULT_ENV, define_env } from '../src/transform/env.ts';
import { define_text } from '../src/transform/define.ts';

/*
 * The config's `define` (transform/define.ts): a global read becomes its literal, nothing else
 * does. Each case is the code, the define, and what the code must become.
 */

const D = {
	__DEV__: false,
	'process.env.NODE_ENV': '"production"',
	'a.b': 1,
	a: '"whole"'
} as const;

function defined(
	code: string,
	define: Record<string, string | number | boolean | null> = D
): string {
	return define_env(code, '/x/m.js', null, DEFAULT_ENV, define).code;
}

test('define: a global read of a name or a dotted name is its literal, padded so no column moves', () => {
	assert.equal(defined('if (__DEV__) f();'), 'if (false  ) f();');
	// the literal, then spaces to the length of what it replaced
	const pad = (read: string, lit: string): string => lit + ' '.repeat(read.length - lit.length);
	for (const read of ['process.env.NODE_ENV', "process.env['NODE_ENV']", 'process?.env?.NODE_ENV'])
		assert.equal(defined(`m = ${read};`), `m = ${pad(read, '"production"')};`, read);
	assert.equal(defined('x = typeof __DEV__;'), 'x = typeof false  ;');
	assert.equal(defined('export default __DEV__;'), 'export default false  ;');
	// numbers are parenthesized, as import.meta.env's are
	assert.equal(defined('y = a.b.toFixed();'), 'y = (1).toFixed();');
});

test('define: the longest key wins, and a shorter one still applies under a longer read', () => {
	assert.equal(defined('y = a.b;'), 'y = (1);');
	assert.equal(defined('y = a.c;'), 'y = "whole".c;');
});

test('define: names the code declares are its own, wherever that declaration is in scope', () => {
	const cases = [
		'function f(__DEV__) { return __DEV__; }',
		'const __DEV__ = 1; g(__DEV__);',
		'import { __DEV__ } from "./flags.js"; g(__DEV__);',
		'function f() { if (x) { var __DEV__ = 1; } return __DEV__; }',
		'try { h(); } catch (__DEV__) { g(__DEV__); }',
		'for (const __DEV__ of xs) g(__DEV__);',
		'const { a } = o; g(a.b);',
		'function f({ process }) { return process.env.NODE_ENV; }',
		'class __DEV__ {} g(__DEV__);',
		'g(function __DEV__() { return __DEV__; });',
		'function __DEV__() {} g(__DEV__);'
	];
	for (const code of cases) assert.equal(defined(code), code, code);
	// a declaration in one function does not hide the global in another
	assert.equal(
		defined('function f(__DEV__) { return __DEV__; }\ng(__DEV__);'),
		'function f(__DEV__) { return __DEV__; }\ng(false  );'
	);
	// a block's let ends with the block
	assert.equal(
		defined('{ let __DEV__ = 1; g(__DEV__); } g(__DEV__);'),
		'{ let __DEV__ = 1; g(__DEV__); } g(false  );'
	);
});

test('define: writes, property names, labels and export names are not reads', () => {
	const cases = [
		'__DEV__ = true;',
		'__DEV__++;',
		'({ __DEV__ } = o);',
		'[__DEV__] = o;',
		'delete process.env.NODE_ENV;',
		'process.env.NODE_ENV = "test";',
		'for (__DEV__ in o);',
		'o.__DEV__;',
		'x = { __DEV__: 1 };',
		'class K { __DEV__ = 1; __DEV__() {} }',
		'__DEV__: for (;;) break __DEV__;',
		'export { x as __DEV__ };'
	];
	for (const code of cases) assert.equal(defined(code), code, code);
});

test('define: a shorthand property keeps its name and takes the literal as its value', () => {
	assert.equal(defined('x = { __DEV__ };'), 'x = { __DEV__: false };');
	// the line count holds, and a map comes back for the longer text
	const out = define_env('x = { __DEV__ };\ny();', '/x/m.js', null, DEFAULT_ENV, D);
	assert.equal(out.code.split('\n').length, 2);
	assert.ok(out.map !== null);
});

test('define: with no define, or no defined name in the code, the code comes back as it was', () => {
	const code = 'if (__DEV__) f(process.env.NODE_ENV);';
	const map: SourceMapInput = { version: 3, sources: [], names: [], mappings: '' };
	const none = define_env(code, '/x/m.js', map, DEFAULT_ENV, {});
	assert.equal(none.code, code);
	assert.equal(none.map, map);
	const other = define_env('g(1);', '/x/m.js', map, DEFAULT_ENV, D);
	assert.equal(other.code, 'g(1);');
	assert.equal(other.map, map);
});

test('define and import.meta.env apply in one pass', () => {
	assert.equal(
		defined('if (import.meta.env.DEV || __DEV__) f();'),
		'if (false               || false  ) f();'
	);
});

test('define: a string value is JavaScript code, as in a bundler; a name, a property read or a literal stays bare, anything else is one value in parentheses', () => {
	const d = {
		STR: '"production"',
		SQ: "'x'",
		NAME: 'production',
		READ: 'globalThis.flag',
		SUM: '1 + 2',
		OBJ: '{ a: 1 }',
		CALL: 'f()',
		NUM: 7,
		NEG: -1,
		NUL: null
	};
	assert.equal(defined('m = STR;', d), 'm = "production";');
	assert.equal(defined('m = SQ;', d), "m = 'x';");
	// `'production'` is a read of the global `production`, as Vite and esbuild read it
	assert.equal(defined('m = NAME;', d), 'm = production;');
	assert.equal(defined('m = READ;', d), 'm = globalThis.flag;');
	assert.equal(defined('m = 2 * SUM;', d), 'm = 2 * (1 + 2);');
	assert.equal(defined('OBJ;', d), '({ a: 1 });');
	assert.equal(defined('new CALL;', d), 'new (f());');
	assert.equal(defined('m = NUM.toFixed();', d), 'm = (7).toFixed();');
	assert.equal(defined('m = NEG;', d), 'm = (-1);');
	assert.equal(defined('m = NUL;', d), 'm = null;');
	// one expression or none: nothing can end the statement it lands in
	for (const bad of ['', '  ', '1); f(', '1) + (2', 'a b', 'let x = 1', '"a" // c', '1;2'])
		assert.equal(define_text(bad), null, JSON.stringify(bad));
});
