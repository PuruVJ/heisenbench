import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fn_of, load_module, measure, temp_dir, write_files } from './helpers.ts';
import { array_bytes } from '../src/layout.ts';
import { builtin_cost, load_prices } from '../src/prices.ts';
import { createHash, createHmac, hash, randomBytes, randomUUID } from 'node:crypto';
import { BUILTIN_RESULTS, UNSIZED_RESULTS, result_bytes } from '../src/runtime/builtins.ts';
import type { CaseReport, FunctionReport } from '../src/report.ts';

/*
 * A built-in that hands back a value the program already has (a value stored in a Map, an element
 * of an array, a reduce accumulator) makes nothing new: its result is counted where it was made,
 * never again at the built-in.
 */

const { prices } = load_prices();

/** What the built-ins of `f` were charged for their results: [name, allocations, bytes]. */
const charged = (f: FunctionReport) => f.builtins.map((b) => [b.name, b.allocations, b.bytes]);

const STORED: Array<[string, () => unknown]> = [
	['an array', () => Array.from({ length: 16 }, (_, i) => i)],
	['a string', () => 'a stored string, longer than a key'],
	['an object', () => ({ a: 1, b: [2, 3] })]
];

test('a Map get hands back the stored value: no new allocation, no bytes', async () => {
	const m = await load_module(`export function read(m: Map<number, unknown>): unknown {
	return m.get(1);
}
`);
	for (const [what, make] of STORED) {
		const stored = make();
		const map = new Map([[1, stored]]);
		let got: unknown;
		const r: CaseReport = await measure(() => {
			got = m.read(map as never);
		}, true);
		assert.equal(got, stored, `${what}: the same value back`);
		const f = fn_of(r, 'read');
		// the get is still priced (the wrapper ran): only its result is free
		assert.deepEqual(
			f.builtins.map((b) => [b.name, b.calls, b.steps]),
			[['get', 1, builtin_cost(prices.builtins['Map.prototype.get'], 0)]],
			what
		);
		assert.deepEqual(charged(f), [['get', 0, 0]], `${what}: the get made nothing`);
		assert.equal(f.allocations, 0, what);
		assert.equal(f.bytes, 0, what);
	}
});

test('a WeakMap get hands back the stored value: no new allocation, no bytes', async () => {
	const m =
		await load_module(`export function read(m: WeakMap<object, unknown>, k: object): unknown {
	return m.get(k);
}
`);
	for (const [what, make] of STORED) {
		const stored = make();
		const key = {};
		const map = new WeakMap([[key, stored]]);
		let got: unknown;
		const r = await measure(() => {
			got = m.read(map as never, key as never);
		}, true);
		assert.equal(got, stored, `${what}: the same value back`);
		const f = fn_of(r, 'read');
		assert.ok(
			f.builtins.every((b) => b.allocations === 0 && b.bytes === 0),
			`${what}: ${JSON.stringify(charged(f))}`
		);
		assert.equal(f.allocations, 0, what);
		assert.equal(f.bytes, 0, what);
	}
});

test('Array find hands back an element: no new allocation, no bytes', async () => {
	const m = await load_module(`export function pick(xs: unknown[], n: number): unknown {
	return xs.find((x) => (x as { length: number }).length === n);
}
`);
	const rows = [Array.from({ length: 3 }, () => 0), Array.from({ length: 64 }, () => 0)];
	const words = ['ab', 'a word of some length'];
	for (const [what, xs, n] of [
		['an array element', rows, 64],
		['a string element', words, words[1].length]
	] as const) {
		let got: unknown;
		const r = await measure(() => {
			got = m.pick(xs as never, n as never);
		}, true);
		assert.equal(got, (xs as readonly unknown[])[1], `${what}: the element itself`);
		const f = fn_of(r, 'pick');
		assert.deepEqual(charged(f), [['find', 0, 0]], what);
		// the callback is the one allocation: the element was made before the call
		assert.deepEqual(
			f.sites.map((s) => [s.kind, s.count]),
			[['closure', 1]],
			what
		);
		assert.equal(f.allocations, 1, what);
	}
});

test('a reduce accumulator is counted once, where it is made, not again by reduce', async () => {
	const m = await load_module(`export function collect(xs: number[]): number[] {
	return xs.reduce((acc, x) => {
		acc.push(x);
		return acc;
	}, [] as number[]);
}
export function text(xs: string[]): string {
	return xs.reduce((s, x) => s + x, '');
}
export function backwards(xs: string[]): string {
	return xs.reduceRight((s, x) => s + x, '');
}
`);
	const xs = Array.from({ length: 50 }, (_, i) => i);
	const r = await measure(() => m.collect(xs as never), true);
	const f = fn_of(r, 'collect');
	assert.deepEqual(charged(f), [['reduce', 0, 0]], 'reduce made nothing');
	// the callback and the `[]` literal the accumulator starts as: each made once, by the code
	assert.deepEqual(
		f.sites.map((s) => [s.kind, s.count]),
		[
			['closure', 1],
			['array', 1]
		]
	);
	assert.equal(f.allocations, 2, 'every allocation is a site of the code');

	const words = Array.from({ length: 50 }, (_, i) => `word${i}`);
	const r2 = await measure(() => m.text(words as never), true);
	const t = fn_of(r2, 'text');
	assert.deepEqual(charged(t), [['reduce', 0, 0]], 'reduce made nothing');
	// the callback is the one allocation. reduce charges nothing for the string it hands back, and
	// `s + x` of two variables is not an allocation site yet, so the joins are counted nowhere
	assert.deepEqual(
		t.sites.map((s) => [s.kind, s.count]),
		[['closure', 1]]
	);
	assert.equal(t.allocations, 1, 'every allocation is a site of the code');

	const r3 = await measure(() => m.backwards(words as never), true);
	const b = fn_of(r3, 'backwards');
	assert.deepEqual(charged(b), [['reduceRight', 0, 0]], 'reduceRight made nothing');
	assert.equal(b.allocations, 1, 'the callback, made by the code');
});

test('a built-in that makes a new value is still charged for it, after a get', async () => {
	const m = await load_module(`export function copy(m: Map<number, number[]>): number[] {
	return m.get(1)!.slice();
}
`);
	const stored = Array.from({ length: 16 }, (_, i) => i);
	const r = await measure(() => m.copy(new Map([[1, stored]]) as never), true);
	const f = fn_of(r, 'copy');
	const by = Object.fromEntries(f.builtins.map((b) => [b.name, [b.allocations, b.bytes]]));
	assert.deepEqual(by, { get: [0, 0], slice: [1, array_bytes(16)] });
});

test('every priced built-in says whether it makes its result, and only priced ones do', () => {
	const priced = Object.keys(prices.builtins).sort();
	assert.deepEqual(Object.keys(BUILTIN_RESULTS).sort(), priced);
});

test('a built-in that hands back a value is charged nothing for it, whatever its shape', () => {
	const stored = ['a stored string', [1, 2, 3], { a: 1 }, 'x'.repeat(4096)];
	for (const [key, kind] of Object.entries(BUILTIN_RESULTS)) {
		if (kind === 'new') continue;
		for (const v of stored) assert.equal(result_bytes(key, {}, [0], v), 0, `${key} -> ${typeof v}`);
	}
	// the same shapes from a built-in that makes them are charged
	assert.equal(result_bytes('Array.prototype.slice', [], [], [1, 2, 3]), array_bytes(3));
	assert.ok(result_bytes('Array.prototype.join', [], [], 'a stored string') > 0);
});

test('a built-in a custom price file adds, but the table does not know, is still charged for what it returns', () => {
	// the table cannot say what an unlisted built-in returns: its result keeps the estimate from
	// its shape (it may overcharge, never a silent zero)
	const dir = temp_dir('heisenbench-unlisted-');
	const prices = JSON.parse(
		readFileSync(fileURLToPath(new URL('../prices.json', import.meta.url)), 'utf8')
	) as { builtins: Record<string, unknown> };
	assert.equal(BUILTIN_RESULTS['Array.prototype.toReversed'], undefined, 'not in the table');
	prices.builtins['Array.prototype.toReversed'] = prices.builtins['Array.prototype.toSorted'];
	const helpers = pathToFileURL(fileURLToPath(new URL('./helpers.ts', import.meta.url))).href;
	write_files(dir, {
		'prices.json': JSON.stringify(prices),
		'child.ts': `import { fn_of, load_module, measure } from ${JSON.stringify(helpers)};
const m = await load_module(\`export function flip(xs: number[]): number[] {
	return xs.toReversed();
}
\`);
const xs = Array.from({ length: 64 }, (_, i) => i);
const r = await measure(() => m.flip(xs as never), true);
const f = fn_of(r, 'flip');
console.log(JSON.stringify(f.builtins.map((b) => [b.name, b.calls, b.allocations, b.bytes])));
`
	});
	const r = spawnSync(process.execPath, [join(dir, 'child.ts')], {
		cwd: dir,
		encoding: 'utf8',
		env: { ...process.env, HEISENBENCH_PRICES: join(dir, 'prices.json') }
	});
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(JSON.parse(r.stdout), [['toReversed', 1, 1, array_bytes(64)]]);
});

/** A sample call of a built-in: what `result_bytes` is given (the receiver, the arguments, the result). */
type Sample = [self: unknown, args: unknown[], result: unknown];
const on = (self: unknown, f: Function, ...args: unknown[]): Sample => [
	self,
	args,
	Reflect.apply(f, self, args)
];

/** One call of each `new` built-in, made the way code calls it, its result made by the call. */
const SAMPLES: Record<string, () => Sample> = {
	'Array.prototype.toSorted': () => on([3, 1, 2], Array.prototype.toSorted),
	'Array.prototype.slice': () => on([1, 2, 3], Array.prototype.slice, 1),
	'Array.prototype.splice': () => on([1, 2, 3], Array.prototype.splice, 0, 1),
	'Array.prototype.map': () => on([1, 2, 3], Array.prototype.map, (x: number) => x * 2),
	'Array.prototype.filter': () => on([1, 2, 3], Array.prototype.filter, (x: number) => x > 1),
	'Array.prototype.flatMap': () => on([1, 2], Array.prototype.flatMap, (x: number) => [x, x]),
	'Array.prototype.flat': () => on([[1], [2]], Array.prototype.flat),
	'Array.prototype.join': () => on(['a', 'b'], Array.prototype.join, '-'),
	'Array.prototype.concat': () => on([1], Array.prototype.concat, [2]),
	'Array.from': () => on(Array, Array.from, new Set([1, 2])),
	'String.prototype.split': () => on('a,b,c', String.prototype.split, ','),
	'String.prototype.slice': () => on('a string', String.prototype.slice, 2),
	'String.prototype.substring': () => on('a string', String.prototype.substring, 2),
	'String.prototype.replace': () => on('a string', String.prototype.replace, 'a', 'one'),
	'String.prototype.replaceAll': () => on('a string', String.prototype.replaceAll, 's', 'S'),
	'String.prototype.trim': () => on('  a string  ', String.prototype.trim),
	'String.prototype.toLowerCase': () => on('A String', String.prototype.toLowerCase),
	'String.prototype.toUpperCase': () => on('A String', String.prototype.toUpperCase),
	'String.prototype.repeat': () => on('ab', String.prototype.repeat, 3),
	'String.prototype.padStart': () => on('ab', String.prototype.padStart, 6),
	'String.prototype.padEnd': () => on('ab', String.prototype.padEnd, 6),
	'String.prototype.match': () => on('a string', String.prototype.match, /s(t)r/),
	'String.prototype.matchAll': () => on('a string', String.prototype.matchAll, /s/g),
	'RegExp.prototype.exec': () => on(/s(t)r/, RegExp.prototype.exec, 'a string'),
	'JSON.stringify': () => on(JSON, JSON.stringify, { a: [1, 2] }),
	'JSON.parse': () => on(JSON, JSON.parse, '{"a":[1,2]}'),
	structuredClone: () => on(globalThis, structuredClone, { a: [1, 2] }),
	'Object.keys': () => on(Object, Object.keys, { a: 1, b: 2 }),
	'Object.values': () => on(Object, Object.values, { a: 1, b: 2 }),
	'Object.entries': () => on(Object, Object.entries, { a: 1, b: 2 }),
	'Object.fromEntries': () => on(Object, Object.fromEntries, [['a', 1]]),
	URL: () => [undefined, ['https://example.com/a'], new URL('https://example.com/a')],
	'node:crypto.createHmac': () => on(undefined, createHmac, 'sha256', 'key'),
	'node:crypto.Hmac.prototype.digest': () => {
		const h = createHmac('sha256', 'key').update('data');
		return on(h, h.digest, 'hex');
	},
	'node:crypto.createHash': () => on(undefined, createHash, 'sha256'),
	'node:crypto.Hash.prototype.digest': () => {
		const h = createHash('sha256').update('data');
		return on(h, h.digest, 'hex');
	},
	'node:crypto.hash': () => on(undefined, hash, 'sha256', 'data'),
	'node:crypto.randomBytes': () => on(undefined, randomBytes, 16),
	'node:crypto.randomUUID': () => on(undefined, randomUUID),
	'Crypto.prototype.randomUUID': () => on(crypto, crypto.randomUUID)
};

test('every built-in that makes its result is charged for it, except the few not sized yet', () => {
	const made = Object.keys(BUILTIN_RESULTS).filter((k) => BUILTIN_RESULTS[k] === 'new');
	for (const key of made) assert.ok(key in SAMPLES, `${key}: makes its result, needs a sample`);
	// change this list only on purpose: sizing one of them takes it off (and this test says so)
	assert.deepEqual([...UNSIZED_RESULTS].sort(), [
		'String.prototype.matchAll',
		'URL',
		'node:crypto.createHash',
		'node:crypto.createHmac',
		'node:crypto.randomBytes'
	]);
	// every sampled built-in, whatever the table says now: one flipped to `existing` charges 0
	for (const key of Object.keys(SAMPLES)) {
		const [self, args, result] = SAMPLES[key]();
		assert.notEqual(result, self, `${key}: the sample makes a new result`);
		assert.notEqual(result, args[0], `${key}: the sample makes a new result`);
		const bytes = result_bytes(key, self, args, result);
		if (UNSIZED_RESULTS.includes(key)) assert.equal(bytes, 0, `${key} is sized now: unlist it`);
		else assert.ok(bytes > 0, `${key}: makes its result, charged ${bytes} bytes`);
	}
});
