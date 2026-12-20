import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fn_of, load_module, loader_root, measure, write_files } from './helpers.ts';
import { SIZE_TERMS, builtin_cost, load_prices } from '../src/prices.ts';
import type { SizeTerm } from '../src/prices.ts';

const { prices } = load_prices();
const cost = (key: string, n: number, terms: Partial<Record<SizeTerm, number>> = {}) =>
	builtin_cost(
		prices.builtins[key],
		n,
		SIZE_TERMS.map((t) => terms[t] ?? 0)
	);

test('built-ins are priced by size and charged to their call line', async () => {
	const m = await load_module(`export function sorter(xs: number[]) {
	const c = xs.slice();
	c.sort((a, b) => a - b);
	return c.join(',');
}
`);
	const xs = [5, 3, 8, 1, 9, 2, 7, 4];
	let joined = '';
	const r = await measure(() => {
		joined = m.sorter(xs as never) as string;
	}, true);
	const f = fn_of(r, 'sorter');
	const by = new Map(f.builtins.map((b) => [b.name, b]));
	assert.deepEqual(
		f.builtins.map((b) => [b.name, b.line, b.calls]),
		[
			['slice', 2, 1],
			['sort', 3, 1],
			['join', 4, 1]
		]
	);
	assert.equal(by.get('slice')!.steps, cost('Array.prototype.slice', 8));
	assert.equal(by.get('sort')!.steps, cost('Array.prototype.sort', 8));
	assert.equal(
		by.get('join')!.steps,
		cost('Array.prototype.join', 8 + joined.length, { items: 8 })
	);
	assert.ok(fn_of(r, 'sorter > sort:0').calls > 0, 'the comparator is counted as code');
	const line3 = f.lines.find((l) => l.line === 3)!;
	assert.ok(line3.steps >= cost('Array.prototype.sort', 8));
});

test('size terms: what a built-in cuts, matches, calls back, builds and converts is kept per call', async () => {
	const m = await load_module(`export function terms(s: string, xs: number[]) {
	const parts = s.split(',');
	const all = s.replace(/,/g, ';');
	const one = s.replace(',', ';');
	const called = s.replaceAll(',', (c) => c + c);
	const found = s.match(/,/g);
	const joined = xs.join('-');
	const tree = JSON.parse('{"a":[1,2,{"b":"c"}]}');
	const text = JSON.stringify({ a: [1, 2] });
	const mapped = Array.from(xs, (x) => x * 2);
	const copied = Array.from(xs);
	return [parts, all, one, called, found, joined, tree, text, mapped, copied];
}
`);
	const r = await measure(() => m.terms('a,b,c,d' as never, [1, 2, 3] as never), true);
	const u = fn_of(r, 'terms').units!;
	const term = (key: string, t: string) => u[`bi.${key}.${t}`] ?? 0;
	assert.equal(term('String.prototype.split', 'parts'), 4);
	assert.equal(
		term('String.prototype.replace', 'matches'),
		3 + 1,
		'a global regex: 3; a string: once'
	);
	assert.equal(term('String.prototype.replace', 'callbacks'), 0);
	assert.equal(term('String.prototype.replaceAll', 'matches'), 3);
	assert.equal(term('String.prototype.replaceAll', 'callbacks'), 3);
	assert.equal(term('String.prototype.match', 'matches'), 3);
	assert.equal(term('Array.prototype.join', 'items'), 3);
	// the object, the array, two numbers, the inner object and its string
	assert.equal(term('JSON.parse', 'values'), 6);
	assert.equal(term('JSON.stringify', 'values'), 4);
	assert.equal(term('Array.from', 'callbacks'), 3, 'the mapFn, not the copy');
});

test('calls from uninstrumented code are free; nested built-ins are charged once', async () => {
	const m = await load_module(`export function rep(s: string) {
	return s.replace(/a/g, 'b');
}
export function indirect(xs: number[]) {
	const map = Array.prototype.map;
	return map.call(xs, (x: number) => x + 1);
}
`);
	const free = await measure(() => {
		[3, 1, 2].sort();
		JSON.stringify({ a: 1 });
	}, true);
	assert.equal(free.totals.steps, 0);

	const r = await measure(() => m.rep('banana' as never), true);
	const f = fn_of(r, 'rep');
	assert.deepEqual(
		f.builtins.map((b) => b.name),
		['replace'],
		'RegExp exec inside replace is not charged again'
	);

	const r2 = await measure(() => m.indirect([1, 2, 3] as never), true);
	const g = fn_of(r2, 'indirect');
	const via_call = g.builtins.find((b) => b.name === 'map');
	assert.equal(via_call?.line, 6, '`map.call(...)` is a site of map');
	assert.equal(via_call?.steps, cost('Array.prototype.map', 3));
});

test('built-ins that uncounted code calls are never charged, whatever counted code called it', async () => {
	const dir = loader_root();
	// `.bench.` files are not instrumented: this one stands for a dependency.
	write_files(dir, {
		'uncounted.bench.ts': `export class Box {
	m = new Map([['a', 1]]);
	s = 'abcdef';
	get(k: string) { return this.m.get(k); }
	slice(n: number) { return this.s.slice(n); }
}
export function work(xs: number[]) { return xs.slice(1).join('-'); }
`
	});
	const m = await load_module(`import { Box, work } from './uncounted.bench.ts';
export function calls(xs: number[]) {
	const box = new Box();
	const a = box.get('a');
	const b = box.slice(2);
	const c = work(xs);
	const u = new URL('https://example.test/p?og=a:b&x=1');
	return [a, b, c, u.searchParams.getAll('og').length];
}
export function chained(o: { box?: Box; s?: string }) {
	return [o?.box.get('a'), o?.box.slice(1), o.s?.slice(1)];
}
export async function waits(s: string, n: Promise<number>) {
	return s.slice(await n);
}
class Cache extends Map<string, number> {
	get(k: string) { return super.get(k); }
}
export function inherits() {
	const c = new Cache([['k', 1]]);
	return c.get('k');
}
export function build(depth: number, m: Map<number, unknown>): Map<number, unknown> {
	if (depth > 0) m.set(depth, build(depth - 1, new Map()));
	return m;
}
`);
	const r = await measure(() => m.calls([1, 2, 3] as never), true);
	assert.deepEqual(
		fn_of(r, 'calls').builtins.map((b) => [b.name, b.calls]),
		[['URL', 1]],
		'Box methods and work() are free; the URL the counted code makes is priced (prices v5)'
	);

	const { Box } = (await import(pathToFileURL(join(dir, 'uncounted.bench.ts')).href)) as {
		Box: new () => unknown;
	};
	const r3 = await measure(() => m.chained({ box: new Box(), s: 'abc' } as never), true);
	assert.deepEqual(
		fn_of(r3, 'chained').builtins.map((b) => [b.name, b.calls]),
		[['slice', 1]],
		'in an optional chain only the real String slice on `o.s` is charged'
	);

	const r4 = await measure(() => m.waits('abcdef' as never, Promise.resolve(2) as never), true);
	assert.deepEqual(
		fn_of(r4, 'waits').builtins.map((b) => [b.name, b.line, b.calls]),
		[['slice', 14, 1]],
		'a site with an await in its arguments is still charged'
	);

	const r5 = await measure(() => m.inherits(), true);
	assert.deepEqual(
		fn_of(r5, 'Cache > get').builtins.map((b) => [b.name, b.calls]),
		[['get', 1]],
		'`super.get` is charged to the counted method that made it'
	);

	const r6 = await measure(() => m.build(5 as never, new Map() as never), true);
	assert.deepEqual(
		fn_of(r6, 'build').builtins.map((b) => [b.name, b.calls]),
		[['set', 5]],
		'a site reached again inside its own arguments charges every call'
	);
});

test('Map and Set operations cost a constant; the runtime never charges itself', async () => {
	const m = await load_module(`export async function cache(keys: string[]) {
	const m = new Map<string, number>();
	for (const k of keys) {
		if (!m.has(k)) m.set(k, k.length);
		await null;
	}
	return m.get(keys[0]);
}
`);
	const r = await measure(() => m.cache(['a', 'b', 'a'] as never), true);
	const f = fn_of(r, 'cache');
	const calls = Object.fromEntries(f.builtins.map((b) => [b.name, b.calls]));
	assert.deepEqual(calls, { has: 3, set: 2, get: 1 });
	assert.equal(r.totals.steps, f.self_steps);
});

test('a search is priced by what it walks: an indexOf scanner stays linear', async () => {
	const m = await load_module(`export function tags(html: string): number {
	let n = 0;
	for (let at = html.indexOf('<'); at !== -1; at = html.indexOf('<', at + 1)) n++;
	return n;
}
export function has(html: string): boolean {
	return html.includes('</body>', 4);
}
`);
	const { base, k } = prices.builtins['String.prototype.indexOf'];
	for (const n of [100, 1000]) {
		const r = await measure(() => m.tags('<a>xx'.repeat(n) as never), true);
		const charged = fn_of(r, 'tags').builtins.reduce((s, b) => s + b.steps, 0);
		// n + 1 searches that together walk the string once (5n characters), not n times
		assert.equal(charged, (n + 1) * base + k * 5 * n);
	}

	const t = await load_module(`const TOKEN = /<\\/?b>/g;
export function tokens(html: string): number {
	let n = 0;
	TOKEN.lastIndex = 0;
	while (TOKEN.exec(html)) n++;
	return n;
}
`);
	const re = prices.builtins['RegExp.prototype.exec'];
	for (const n of [100, 1000]) {
		const r = await measure(() => t.tokens('<b>xx</b>'.repeat(n) as never), true);
		const charged = fn_of(r, 'tokens').builtins.reduce((s, b) => s + b.steps, 0);
		// 2n matches and a final miss, together walking the input once (9n characters)
		assert.equal(
			charged,
			builtin_cost(re, 0) * (2 * n + 1) + (builtin_cost(re, 9 * n) - builtin_cost(re, 0))
		);
	}

	const r = await measure(() => m.has('<html><body></body></html>' as never), true);
	const includes = fn_of(r, 'has').builtins[0];
	assert.equal(includes.steps, cost('String.prototype.includes', 12 - 4 + 7));
});

test('Object.keys, values, entries and assign are linear in the keys: a wide object is no square', async () => {
	const m = await load_module(`export function walk(o: Record<string, number>) {
	const k = Object.keys(o);
	const v = Object.values(o);
	const e = Object.entries(o);
	const c = Object.assign({}, o);
	return [k, v, e, c];
}
`);
	const charged = async (n: number) => {
		const o: Record<string, number> = {};
		for (let i = 0; i < n; i++) o['k' + i] = i;
		const r = await measure(() => m.walk(o as never), true);
		const f = fn_of(r, 'walk');
		const by = Object.fromEntries(f.builtins.map((b) => [b.name, b.steps]));
		assert.equal(f.units!['bi.Object.keys.wide_keys'] ?? 0, Math.max(0, n - 32));
		return by as Record<'keys' | 'values' | 'entries' | 'assign', number>;
	};
	const at_1k = await charged(1_000);
	const at_10k = await charged(10_000);
	const at_100k = await charged(100_000);
	for (const name of ['keys', 'values', 'entries', 'assign'] as const) {
		// ten times the keys, about ten times the steps (a square would be a hundred)
		for (const [small, big] of [
			[at_1k, at_10k],
			[at_10k, at_100k]
		]) {
			const ratio = big[name] / small[name];
			assert.ok(ratio > 9 && ratio < 11, `${name}: x${ratio.toFixed(2)} for ten times the keys`);
		}
	}
	// a small object, in V8's fast mode, is cheap per key; its keys count as wide past 32
	const small = await charged(8);
	assert.equal(small.keys, cost('Object.keys', 8));
	assert.equal(at_1k.keys, cost('Object.keys', 1_000, { wide_keys: 1_000 - 32 }));
});

test("node:crypto's exports, a constructor and a dynamic import() are priced as their time is", async () => {
	const m =
		await load_module(`import { createHash, createHmac, createSecretKey } from 'node:crypto';
const key = createSecretKey(Buffer.from('a secret of the test, 32 bytes!!'));
export function sign(text: string) {
	const a = createHmac('sha256', key).update(text).digest('hex');
	const b = createHmac('sha256', 'a string key').update(text).digest('hex');
	const h = createHash('sha1').update(text).digest('hex');
	return [a, b, h];
}
export function urls(base: URL) {
	const u = new URL('./a.js', base);
	return [u.href, u instanceof URL, URL.canParse('x:')];
}
export async function load(spec: string) {
	return (await import(spec)).x;
}
`);
	const text = 'id=abc&props=e30';
	const r = await measure(() => m.sign(text as never), true);
	const f = fn_of(r, 'sign');
	const charged = (name: string) => f.builtins.filter((b) => b.name === name);
	// (a string key makes a key object in Node for that call: n = 1)
	assert.deepEqual(
		charged('createHmac').map((b) => b.steps),
		[cost('node:crypto.createHmac', 0), cost('node:crypto.createHmac', 1)]
	);
	assert.equal(
		charged('update').reduce((n, b) => n + b.steps, 0),
		2 * cost('node:crypto.Hmac.prototype.update', text.length) +
			cost('node:crypto.Hash.prototype.update', text.length)
	);
	assert.equal(
		charged('digest').reduce((n, b) => n + b.steps, 0),
		2 * cost('node:crypto.Hmac.prototype.digest', 0) + cost('node:crypto.Hash.prototype.digest', 0)
	);
	assert.equal(charged('createHash')[0]!.steps, cost('node:crypto.createHash', 0));

	const base = new URL('https://app.test/docs/x');
	let out: unknown[] = [];
	const u = await measure(() => {
		out = m.urls(base as never) as unknown[];
	}, true);
	assert.deepEqual(
		out,
		['https://app.test/docs/a.js', true, true],
		'the wrapper constructs a real URL'
	);
	// (n: the input's characters; a base given as a URL object is parsed already)
	assert.equal(
		fn_of(u, 'urls').builtins.find((b) => b.name === 'URL')!.steps,
		cost('URL', './a.js'.length)
	);

	const dep = pathToFileURL(join(loader_root(), 'dep-import.ts')).href;
	write_files(loader_root(), { 'dep-import.ts': 'export const x = 7;' });
	await import(dep);
	const i = await measure(() => m.load(dep as never), true);
	const g = fn_of(i, 'load');
	assert.equal(g.units?.import ?? 0, 1, 'the import() is one op of its own');
	assert.ok(g.self_steps >= prices.ops.import, 'and costs what the loader takes');
});

test('a require() is one op of its own, priced as the CommonJS loader takes', async () => {
	const dir = loader_root();
	write_files(dir, { 'dep-require.cjs': 'module.exports = { x: 7 };' });
	const m = await load_module(
		`exports.load = function load() { return require('./dep-require.cjs').x; };\n`,
		'.cjs'
	);
	m.load();
	const r = await measure(() => m.load(), true);
	const f = fn_of(r, 'load');
	assert.equal(f.units?.require ?? 0, 1);
	assert.ok(f.self_steps >= prices.ops.require);
});

test('a splice at the front costs more as the tail it moves grows; a same-size replacement does not', async () => {
	const m = await load_module(`export function front(xs: number[]) {
	xs.splice(0, 0, 42);
	return xs;
}
export function drop_first(xs: number[]) {
	return xs.splice(0, 1);
}
export function swap(xs: number[]) {
	return xs.splice(xs.length >> 1, 1, 42);
}
export function append(xs: number[]) {
	xs.splice(xs.length, 0, 42);
	return xs;
}
export function truncate(xs: number[]) {
	return xs.splice(4);
}
export function drop_last(xs: number[]) {
	return xs.splice(-1, 1);
}
export function bare(xs: number[]) {
	return xs.splice();
}
export function negative_count(xs: number[]) {
	return xs.splice(0, -1);
}
export function past_end(xs: number[]) {
	return xs.splice(xs.length - 2, 3, 7, 8, 9);
}
`);
	const charged = async (
		name:
			| 'front'
			| 'drop_first'
			| 'swap'
			| 'append'
			| 'truncate'
			| 'drop_last'
			| 'bare'
			| 'negative_count'
			| 'past_end',
		n: number
	) => {
		const r = await measure(() => m[name](Array.from({ length: n }, (_, i) => i) as never), true);
		return fn_of(r, name)
			.builtins.filter((b) => b.name === 'splice')
			.reduce((s, b) => s + b.steps, 0);
	};
	const sizes = [16, 10_000, 100_000];
	for (const name of ['front', 'drop_first', 'truncate'] as const) {
		// one at a time: a measure resets the one runtime every test shares
		const small = await charged(name, sizes[0]);
		const mid = await charged(name, sizes[1]);
		const big = await charged(name, sizes[2]);
		// ten times the tail, about ten times the steps
		const ratio = big / mid;
		assert.ok(small < mid && ratio > 9 && ratio < 11, `${name}: ${small}, ${mid}, ${big}`);
	}
	for (const n of sizes) {
		// the n elements after the start move up one; one is inserted
		assert.equal(await charged('front', n), cost('Array.prototype.splice', n + 1));
		// the n - 1 after it move down one; one is deleted
		assert.equal(await charged('drop_first', n), cost('Array.prototype.splice', n));
		// the n - 4 past the start are deleted; nothing is left to move
		assert.equal(await charged('truncate', n), cost('Array.prototype.splice', n - 4));
		// one deleted, one inserted in its place: nothing moves, whatever the length
		assert.equal(await charged('swap', n), cost('Array.prototype.splice', 2));
		// nothing after the end to move
		assert.equal(await charged('append', n), cost('Array.prototype.splice', 1));
		// a negative start counts back from the end: the last one is deleted, nothing moves
		assert.equal(await charged('drop_last', n), cost('Array.prototype.splice', 1));
		// no arguments: nothing deleted, nothing moves
		assert.equal(await charged('bare', n), cost('Array.prototype.splice', 0));
		// a negative delete count deletes nothing, so nothing moves
		assert.equal(await charged('negative_count', n), cost('Array.prototype.splice', 0));
		// a delete count past the end deletes only the 2 there; 3 inserted; nothing after to move
		assert.equal(await charged('past_end', n), cost('Array.prototype.splice', 5));
	}
});

test('shift, unshift and copyWithin are priced by the elements they move; a fill by the ones it fills', async () => {
	const m = await load_module(`export function take(xs: number[]) {
	return xs.shift();
}
export function put(xs: number[]) {
	return xs.unshift(1, 2);
}
export function slide(xs: number[]) {
	return xs.copyWithin(0, 1);
}
export function head(xs: number[]) {
	return xs.fill(0, 0, 4);
}
export function put_none(xs: number[]) {
	return xs.unshift();
}
export function last_slot(xs: number[]) {
	return xs.copyWithin(xs.length - 1, 0);
}
export function tail(xs: number[]) {
	return xs.fill(0, xs.length - 10);
}
`);
	type Name = 'take' | 'put' | 'slide' | 'head' | 'put_none' | 'last_slot' | 'tail';
	const builtin: Record<Name, string> = {
		take: 'shift',
		put: 'unshift',
		slide: 'copyWithin',
		head: 'fill',
		put_none: 'unshift',
		last_slot: 'copyWithin',
		tail: 'fill'
	};
	const charged = async (name: Name, n: number) => {
		const r = await measure(() => m[name](Array.from({ length: n }, (_, i) => i) as never), true);
		return fn_of(r, name)
			.builtins.filter((b) => b.name === builtin[name])
			.reduce((s, b) => s + b.steps, 0);
	};
	const sizes = [16, 10_000, 100_000];
	for (const name of ['take', 'put', 'slide'] as const) {
		// one at a time: a measure resets the one runtime every test shares
		const small = await charged(name, sizes[0]);
		const mid = await charged(name, sizes[1]);
		const big = await charged(name, sizes[2]);
		const ratio = big / mid;
		assert.ok(small < mid && ratio > 9 && ratio < 11, `${name}: ${small}, ${mid}, ${big}`);
	}
	for (const n of sizes) {
		// the n - 1 after the first move down; one is taken
		assert.equal(await charged('take', n), cost('Array.prototype.shift', n));
		// the n there move up two; two are inserted
		assert.equal(await charged('put', n), cost('Array.prototype.unshift', n + 2));
		// n - 1 copied one place down
		assert.equal(await charged('slide', n), cost('Array.prototype.copyWithin', n - 1));
		// four filled, whatever the length
		assert.equal(await charged('head', n), cost('Array.prototype.fill', 4));
		// no arguments: nothing moves
		assert.equal(await charged('put_none', n), cost('Array.prototype.unshift', 0));
		// only one fits after the target, whatever the length
		assert.equal(await charged('last_slot', n), cost('Array.prototype.copyWithin', 1));
		// the last ten filled, from the start given
		assert.equal(await charged('tail', n), cost('Array.prototype.fill', 10));
	}
});
