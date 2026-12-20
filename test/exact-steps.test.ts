import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load_prices } from '../src/prices.ts';
import type { Prices } from '../src/prices.ts';
import { builtin_terms_cost, price_units } from '../src/units.ts';
import { Runtime } from '../src/runtime/index.ts';

/*
 * A count is exact in any order only while every price is a multiple of 1/64 and every sum stays
 * below 2^41 steps (prices.ts EXACT_STEPS). Past either, a sum rounds and the total depends on the
 * order of the adds; Heisenbench must refuse it, never round it quietly.
 */

const base = (): Prices => structuredClone(load_prices().prices);

function price_file(edit: (p: Prices) => void): string {
	const p = base();
	edit(p);
	const file = join(mkdtempSync(join(tmpdir(), 'heisenbench-exact-')), 'prices.json');
	writeFileSync(file, JSON.stringify(p));
	return file;
}

test('a price file with an op price off the 1/64 grid is refused, naming the key', () => {
	const file = price_file((p) => {
		p.ops.arith = 0.1;
	});
	assert.throws(
		() => load_prices(file),
		/^Error: heisenbench: .*ops\.arith is 0\.1, not a multiple of 1\/64/
	);
});

test('a price file with a built-in price on 1/128 is refused, naming the key', () => {
	const file = price_file((p) => {
		p.builtins['String.prototype.split'].terms = { parts: 1 / 128 };
	});
	assert.throws(
		() => load_prices(file),
		/builtins\.String\.prototype\.split\.terms\.parts is 0\.0078125/
	);
});

test('a price file with a negative price is refused, naming the key', () => {
	const file = price_file((p) => {
		p.dynamic.string_char = -0.25;
	});
	assert.throws(() => load_prices(file), /heisenbench: .*dynamic\.string_char is -0\.25/);
});

test('a price file on the grid still loads', () => {
	const file = price_file((p) => {
		p.ops.arith = 1 / 64;
	});
	assert.equal(load_prices(file).prices.ops.arith, 1 / 64);
});

test('a total past 2^41 steps is refused, not rounded by the order of the units', () => {
	const prices = base();
	// two orders of the same units: in doubles 2^53 + 1 + 1 is 2^53, but 1 + 1 + 2^53 is 2^53 + 2
	const big = { arith: 2 ** 53, compare: 1, logical: 1 };
	const small_first = { compare: 1, logical: 1, arith: 2 ** 53 };
	assert.throws(() => price_units(big, prices), /heisenbench: .*2\^47/);
	assert.throws(() => price_units(small_first, prices), /heisenbench: .*2\^47/);
	// units that are exact, whose steps are not: 2^42 steps
	assert.throws(() => price_units({ arith: 2 ** 42, compare: 1 }, prices), /heisenbench: .*2\^41/);
});

test('an n^2 price with a huge n is refused once its steps pass 2^41', () => {
	const prices = base();
	prices.builtins['Test.square'] = { model: 'n2', base: 1, k: 1 };
	// one call of size 2^21: 2^42 steps
	const n = 2 ** 21;
	assert.throws(
		() => price_units({ 'bi.Test.square.calls': 1, 'bi.Test.square.n2': n * n }, prices),
		/heisenbench: .*2\^41/
	);
	assert.throws(
		() => builtin_terms_cost(prices.builtins['Test.square'], [1, n, 0, n * n]),
		/heisenbench: .*2\^41/
	);
	// just below the bound it still counts, exactly
	const m = 2 ** 20;
	assert.equal(
		price_units({ 'bi.Test.square.calls': 1, 'bi.Test.square.n2': m * m }, prices),
		2 ** 40 + 1
	);
});

test('a unit off the 1/64 grid is refused even when its steps land on the grid', () => {
	const prices = base();
	// 64 * 1/8192 = 1/128: looks like a fine amount of steps, but the unit itself was not exact
	prices.ops.import = 64;
	assert.throws(() => price_units({ import: 1 / 8192 }, prices), /heisenbench: unit import/);
});

test('a runtime given a price off the grid refuses it, naming the key', () => {
	const prices = base();
	prices.ops.call = 4.1;
	assert.throws(() => new Runtime(prices), /heisenbench: the prices given: ops\.call is 4\.1/);
});

test('a run whose total is past 2^41 steps or off the grid is refused at its snapshot', () => {
	const rt = new Runtime();
	rt.s[0] = 2 ** 42;
	assert.throws(() => rt.snapshot(), /heisenbench: the run came to .* steps, past/);
	rt.reset();
	rt.s[0] = 0.1;
	assert.throws(() => rt.snapshot(), /heisenbench: the run came to 0\.1 steps, not a multiple/);
	rt.reset();
	rt.s[0] = 2 ** 40 + 1 / 4096;
	assert.equal(rt.snapshot().steps, 2 ** 40 + 1 / 4096);
});
