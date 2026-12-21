import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fn_of, load_module, measure } from './helpers.ts';
import { SIZE_TERMS, builtin_cost, load_prices } from '../src/prices.ts';
import type { SizeTerm } from '../src/prices.ts';
import { builtin_size, builtin_start, builtin_terms } from '../src/runtime/builtins.ts';

/*
 * A built-in's size is a count: what the engine reads a length as (ToLength). It is a whole number,
 * 0 or more, whatever odd value a program hands the built-in: a fraction, a negative number, NaN,
 * a numeric string, a length past 2^53.
 */

const { prices } = load_prices();
const cost = (key: string, n: number, terms: Partial<Record<SizeTerm, number>> = {}) =>
	builtin_cost(
		prices.builtins[key],
		n,
		SIZE_TERMS.map((t) => terms[t] ?? 0)
	);

const MAX_LENGTH = Number.MAX_SAFE_INTEGER;

test('randomBytes of a fractional size is charged for the whole bytes Node makes', async () => {
	const m = await load_module(`import { randomBytes } from 'node:crypto';
export function make(n: number) {
	return randomBytes(n).length;
}
`);
	let made = -1;
	const r = await measure(() => {
		made = m.make(2.9 as never) as number;
	}, true);
	assert.equal(made, 2, 'Node makes 2 bytes');
	const b = fn_of(r, 'make').builtins.find((x) => x.name === 'randomBytes')!;
	assert.equal(b.steps, cost('node:crypto.randomBytes', 2));
});

test('a join of an array-like with a negative length is charged as an empty join, never below zero', async () => {
	const m = await load_module(`export function glue() {
	return Array.prototype.join.call({ length: -100000 }, ',');
}
`);
	let out: unknown;
	const r = await measure(() => {
		out = m.glue();
	}, true);
	assert.equal(out, '', 'the engine reads the length as 0');
	const b = fn_of(r, 'glue').builtins.find((x) => x.name === 'join')!;
	assert.equal(b.steps, cost('Array.prototype.join', 0));
	assert.ok(r.totals.steps > 0, `steps: ${r.totals.steps}`);
});

test('a join of an array-like with a fractional or numeric-string length is charged for the whole elements it joins', async () => {
	const m = await load_module(`export function half() {
	return Array.prototype.join.call({ length: 2.5 }, ',');
}
export function text() {
	return Array.prototype.join.call({ length: '3' }, ',');
}
`);
	let out: unknown;
	const r = await measure(() => {
		out = m.half();
	}, true);
	assert.equal(out, ',', 'the engine joins 2 elements');
	assert.equal(
		fn_of(r, 'half').builtins.find((x) => x.name === 'join')!.steps,
		cost('Array.prototype.join', 2 + 1)
	);
	const s = await measure(() => {
		out = m.text();
	}, true);
	assert.equal(out, ',,', 'the engine joins 3 elements');
	assert.equal(
		fn_of(s, 'text').builtins.find((x) => x.name === 'join')!.steps,
		cost('Array.prototype.join', 3 + 2)
	);
});

test('a regex search from a fractional or NaN lastIndex is charged from where the engine starts', async () => {
	const m = await load_module(`export function from_half(s: string) {
	const re = /c/g;
	re.lastIndex = 2.5;
	return re.exec(s);
}
export function from_nan(s: string) {
	const re = /z/g;
	re.lastIndex = NaN;
	return re.exec(s);
}
`);
	const s = 'abcdef';
	const r = await measure(() => m.from_half(s as never), true);
	// the engine starts at 2 and matches the c there: 1 character walked
	assert.equal(
		fn_of(r, 'from_half').builtins.find((x) => x.name === 'exec')!.steps,
		cost('RegExp.prototype.exec', 1)
	);
	const q = await measure(() => m.from_nan(s as never), true);
	// the engine starts at 0 and finds nothing: the whole input walked
	assert.equal(
		fn_of(q, 'from_nan').builtins.find((x) => x.name === 'exec')!.steps,
		cost('RegExp.prototype.exec', s.length)
	);
});

test('every size reader gives a whole count of 0 or more for odd lengths and counts', () => {
	const odd: Array<[unknown, number]> = [
		[-100, 0],
		[-0.5, 0],
		[-0, 0],
		[2.9, 2],
		[NaN, 0],
		['4', 4],
		['x', 0],
		[true, 1],
		[false, 0],
		[Infinity, MAX_LENGTH],
		[-Infinity, 0]
	];
	for (const [length, want] of odd) {
		const like = { length };
		const label = `length ${String(length)}`;
		// the receiver (sized by this.length when a built-in has no size of its own)
		assert.ok(Object.is(builtin_size('Array.prototype.reverse', like, [], like), want), label);
		// the result, the first argument, the receiver plus the result
		assert.ok(Object.is(builtin_size('Array.prototype.slice', [], [], like), want), label);
		assert.ok(Object.is(builtin_size('JSON.parse', null, [like], null), want), label);
		assert.ok(Object.is(builtin_size('Array.prototype.join', like, [], ''), want), label);
		// what a built-in that changes its receiver reads before the call
		assert.ok(Object.is(builtin_start('Array.prototype.shift', like, []), want), label);
	}
	for (const [count, want] of odd.filter(([c]) => typeof c === 'number')) {
		const label = `count ${String(count)}`;
		assert.ok(Object.is(builtin_size('node:crypto.randomBytes', null, [count], null), want), label);
		const re = /a/g;
		re.lastIndex = count as number;
		assert.ok(Object.is(builtin_start('RegExp.prototype.exec', re, []), want), label);
	}
});

test('an object used as a length is read as 0, and its valueOf is not run again', () => {
	let runs = 0;
	const length = {
		valueOf() {
			runs++;
			return 3;
		}
	};
	assert.equal(builtin_size('Array.prototype.reverse', { length }, [], null), 0);
	assert.equal(builtin_size('Array.prototype.join', { length }, [], ''), 0);
	assert.equal(runs, 0);
});

test('a length past 2^53 is read as 2^53 - 1, the most the engine reads', () => {
	assert.equal(builtin_size('Array.prototype.join', { length: 2 ** 60 }, [], ''), MAX_LENGTH);
	assert.equal(builtin_start('Array.prototype.splice', { length: 2 ** 60 }, []), MAX_LENGTH);
});

test('a u regex that steps back inside a surrogate pair is charged from where the engine starts, never below zero', async () => {
	const m = await load_module(`export function find(s: string) {
	const re = /(?:)/gu;
	re.lastIndex = 1;
	return re.exec(s);
}
export function check(s: string) {
	const re = /(?:)/gu;
	re.lastIndex = 1;
	return re.test(s);
}
`);
	const s = '😀';
	let found: unknown;
	const r = await measure(() => {
		found = m.find(s as never);
	}, true);
	// lastIndex 1 is inside the pair: the engine steps back to 0 and matches nothing there
	assert.equal((found as RegExpExecArray).index, 0);
	assert.equal(
		fn_of(r, 'find').builtins.find((x) => x.name === 'exec')!.steps,
		cost('RegExp.prototype.exec', 0)
	);
	const q = await measure(() => m.check(s as never), true);
	assert.equal(
		fn_of(q, 'check').builtins.find((x) => x.name === 'test')!.steps,
		cost('RegExp.prototype.test', 0)
	);
});

test('a regex test whose own exec leaves an odd lastIndex is charged a whole size of 0 or more', async () => {
	const m = await load_module(`class Odd extends RegExp {
	end: unknown = 0;
	exec(_s: string): RegExpExecArray | null {
		this.lastIndex = this.end as number;
		return [] as unknown as RegExpExecArray;
	}
}
export function check(s: string, end: unknown) {
	const re = new Odd('b', 'g');
	re.end = end;
	re.lastIndex = 1;
	return re.test(s);
}
`);
	const s = 'abcdef';
	// what the custom exec sets, and the end the engine reads it as (cut to the input's end)
	const odd: Array<[unknown, number]> = [
		[-100000, 1],
		[2.5, 2],
		['x', 1],
		[4, 4],
		[1e9, s.length]
	];
	for (const [end, want] of odd) {
		const r = await measure(() => m.check(s as never, end as never), true);
		const b = fn_of(r, 'check').builtins.find((x) => x.name === 'test')!;
		assert.equal(b.steps, cost('RegExp.prototype.test', want - 1), `lastIndex ${String(end)}`);
		assert.ok(r.totals.steps > 0, `lastIndex ${String(end)}: steps ${r.totals.steps}`);
	}
});

test('a search position whose valueOf changes is read once by the engine, and the search is never charged below zero', async () => {
	const m = await load_module(`export function at(s: string, xs: number[]) {
	let k = 0;
	const p = {
		valueOf() {
			return k++ === 0 ? 0 : 1000;
		}
	};
	const a = s.indexOf('a', p as unknown as number);
	k = 0;
	const b = xs.indexOf(1, p as unknown as number);
	k = 0;
	const c = s.includes('a', p as unknown as number);
	k = 0;
	const d = xs.includes(1, p as unknown as number);
	return [a, b, c, d];
}
`);
	let out: unknown;
	const r = await measure(() => {
		out = m.at('abcabc' as never, [1, 2, 3] as never);
	}, true);
	assert.deepEqual(out, [0, 0, true, true], 'the engine searched from 0');
	const f = fn_of(r, 'at');
	const steps = (name: string) => f.builtins.filter((x) => x.name === name).map((x) => x.steps);
	// each search starts at 0 and finds its needle at 0: 1 character or element walked
	assert.deepEqual(steps('indexOf'), [
		cost('String.prototype.indexOf', 1),
		cost('Array.prototype.indexOf', 1)
	]);
	assert.deepEqual(steps('includes'), [
		cost('String.prototype.includes', 1),
		cost('Array.prototype.includes', 1)
	]);
});

test('a string search on an object whose text changes runs its toString once and is never charged below zero', () => {
	let runs = 0;
	const text = {
		toString() {
			return runs++ === 0 ? 'ab' : 'abcdef';
		}
	};
	// the engine reads 'ab', clamps 5 to 2, and finds '' there
	const at = String.prototype.indexOf.call(text, '', 5);
	assert.equal(at, 2);
	const n = builtin_size('String.prototype.indexOf', text, ['', 5], at);
	assert.ok(Number.isInteger(n) && n >= 0, `size ${n}`);
	assert.equal(runs, 1);
});

test('an array search whose element getter grows the array is never charged below zero', () => {
	const xs = [1, 2, 3];
	Object.defineProperty(xs, 2, {
		get() {
			for (let i = 0; i < 100; i++) xs.push(0);
			return 3;
		}
	});
	const at = xs.indexOf(3, -1);
	assert.equal(at, 2);
	// the engine started at 2 (3 - 1) and matched there
	assert.equal(builtin_size('Array.prototype.indexOf', xs, [3, -1], at), 1);
});

test('an index argument of splice, copyWithin or fill has its valueOf run once, by the engine', () => {
	let runs = 0;
	const p = {
		valueOf() {
			runs++;
			return 1;
		}
	};
	const cases: Array<[string, unknown[]]> = [
		['Array.prototype.splice', [p]],
		['Array.prototype.splice', [0, p]],
		['Array.prototype.copyWithin', [p, 0]],
		['Array.prototype.fill', [0, p]]
	];
	for (const [key, args] of cases) {
		const xs = [1, 2, 3];
		const from = builtin_start(key, xs, args);
		runs = 0;
		const name = key.split('.').pop()!;
		const result = (xs as unknown as Record<string, Function>)[name](...args);
		assert.equal(runs, 1, `${key}: the engine runs valueOf once`);
		const n = builtin_size(key, xs, args, result, from);
		assert.ok(Number.isInteger(n) && n >= 0, `${key}: size ${n}`);
		assert.equal(runs, 1, `${key}: the size code does not run it again`);
	}
});

/** The original of a priced built-in (`node:crypto.Hash.prototype.update`), or null. */
function original(key: string): Function | null {
	const parts = key.split('.');
	let at: unknown = globalThis;
	let i = 0;
	if (parts[0].startsWith('node:')) {
		at = process.getBuiltinModule(parts[0]);
		i = 1;
	}
	for (; i < parts.length && at != null; i++) at = (at as Record<string, unknown>)[parts[i]];
	return typeof at === 'function' ? at : null;
}

test('every priced built-in, called on odd values, is sized a whole count of 0 or more without running user code again', () => {
	let sizing = false;
	const reruns: string[] = [];
	let label = '';
	/** A value whose valueOf and toString give one thing on their first run, another after. */
	const changing = () => {
		let k = 0;
		const ran = () => {
			if (sizing) reruns.push(label);
			return k++ === 0;
		};
		return {
			valueOf: () => (ran() ? 0 : 1000),
			toString: () => (ran() ? 'ab' : 'abcdefgh')
		};
	};
	/** A regex whose own exec leaves `end` as its lastIndex. */
	const odd_exec = (end: unknown) => {
		const re = /b/g;
		re.exec = function () {
			if (sizing) reruns.push(label);
			this.lastIndex = end as number;
			return [] as unknown as RegExpExecArray;
		};
		return re;
	};
	/** A global regex whose `global` is a getter of its own: the engine reads its real flags. */
	const own_global = () => {
		const re = /b/g;
		Object.defineProperty(re, 'global', {
			get() {
				if (sizing) reruns.push(label);
				return true;
			}
		});
		return re;
	};
	const at = (re: RegExp, i: unknown) => {
		re.lastIndex = i as number;
		return re;
	};
	const crypto = process.getBuiltinModule('node:crypto');
	const values: Array<() => unknown> = [
		() => undefined,
		() => null,
		() => -3,
		() => -0.5,
		() => 2.5,
		() => NaN,
		() => Infinity,
		() => -Infinity,
		() => '2',
		() => 'b',
		() => '',
		() => true,
		() => 'sha256',
		() => (x: unknown) => x,
		changing,
		() => ({ length: -5 }),
		() => ({ length: 2.5 }),
		() => ({ length: '3' }),
		() => [1, 'b', NaN],
		() => ({ a: 1 })
	];
	const few = [values[2], values[4], values[5], values[9], values[13], values[14]];
	const texts = [() => 'a😀b😀c', () => 'abcabc'];
	const regexes = [
		() => at(/(?:)/gu, 1),
		() => at(/b/y, 2.5),
		() => at(/b/g, NaN),
		() => at(/(?:)/u, 1),
		() => odd_exec(-100000),
		() => odd_exec(2.5),
		() => odd_exec('x'),
		() => odd_exec(1e9),
		() => at(own_global(), 2)
	];
	/** The receivers worth trying for a built-in: its own kind, and odd values. */
	const receivers_of = (key: string): Array<() => unknown> =>
		key.startsWith('Array.prototype.') || key.startsWith('String.prototype.')
			? [...values, ...texts]
			: key.startsWith('RegExp.prototype.')
				? [...regexes, changing, () => ({ exec: () => null })]
				: key.startsWith('Map.prototype.')
					? [() => new Map([[1, 2]])]
					: key.startsWith('Set.prototype.')
						? [() => new Set([1])]
						: key.startsWith('node:crypto.Hash.')
							? [() => crypto.createHash('sha256')]
							: key.startsWith('node:crypto.Hmac.')
								? [() => crypto.createHmac('sha256', 'k')]
								: key.startsWith('Crypto.prototype.')
									? [() => globalThis.crypto]
									: [() => undefined];
	const arg_lists: Array<Array<() => unknown>> = [[]];
	for (const a of values) arg_lists.push([a]);
	for (const a of few) for (const b of values) arg_lists.push([a, b]);
	for (const a of few.slice(2)) for (const b of few) for (const c of few) arg_lists.push([a, b, c]);
	/** One valid call for built-ins that throw on every odd value, so each key is sized at least once. */
	const valid_of = (key: string): Array<Array<() => unknown>> =>
		key === 'URL'
			? [[() => 'https://a.b/c?d=e']]
			: key === 'node:crypto.createHmac'
				? [[() => 'sha256', () => 'k']]
				: key === 'node:crypto.hash'
					? [[() => 'sha256', () => 'abc']]
					: key === 'node:crypto.timingSafeEqual'
						? [[() => Buffer.from('ab'), () => Buffer.from('ab')]]
						: key === 'Crypto.prototype.getRandomValues'
							? [[() => new Uint8Array(4)]]
							: [];
	const { prices } = load_prices();
	let sized = 0;
	const unsized: string[] = [];
	for (const [key, price] of Object.entries(prices.builtins)) {
		const f = original(key);
		if (f === null) {
			unsized.push(`${key} (no function)`);
			continue;
		}
		const before = sized;
		for (const make_self of receivers_of(key)) {
			for (const make_args of [...arg_lists, ...valid_of(key)]) {
				const self = make_self();
				const args = make_args.map((m) => m());
				label = key;
				sizing = true;
				const from = builtin_start(key, self, args);
				sizing = false;
				let result: unknown;
				try {
					result = price.construct ? Reflect.construct(f, args) : Reflect.apply(f, self, args);
				} catch {
					continue;
				}
				sizing = true;
				const n = builtin_size(key, self, args, result, from);
				sizing = false;
				// Terms are checked for whole counts of 0 or more, but not for running user code:
				// `replaced()` still does (issue #73).
				const terms = builtin_terms(key, self, args, result) ?? [];
				for (const [what, v] of [
					['start', from],
					['size', n],
					...terms.map((t, i) => [SIZE_TERMS[i], t] as const)
				] as const) {
					if (!Number.isInteger(v) || v < 0) {
						assert.fail(`${key}: ${what} ${v} on ${String(self)} (${args.map(String).join(', ')})`);
					}
				}
				sized++;
			}
		}
		if (sized === before) unsized.push(key);
	}
	assert.ok(sized > 1000, `sized ${sized} calls`);
	// @why a key whose every call throws was skipped silently before (test: this one)
	assert.deepEqual(unsized, [], 'priced built-ins no call reached');
	assert.deepEqual([...new Set(reruns)], [], 'user code the size code ran again');
});
