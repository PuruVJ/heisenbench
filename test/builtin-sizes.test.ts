import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fn_of, load_module, measure } from './helpers.ts';
import { SIZE_TERMS, builtin_cost, load_prices } from '../src/prices.ts';
import type { SizeTerm } from '../src/prices.ts';
import { builtin_size, builtin_start } from '../src/runtime/builtins.ts';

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
