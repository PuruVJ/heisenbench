import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load_prices } from '../src/prices.ts';
import type { Prices } from '../src/prices.ts';
import { builtin_terms_cost, price_units } from '../src/units.ts';
import { Runtime } from '../src/runtime/index.ts';
import { Determinism } from '../src/runtime/determinism.ts';
import { run_case } from '../src/runner.ts';
import { Measurer } from '../src/growth/measure.ts';
import type { BenchCase } from '../src/bench.ts';
import { builtins, rt } from './helpers.ts';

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

/*
 * Each guard below is caught by its own test: the bound itself (2^41 refused, one step under
 * counted), a sum of amounts that are each fine, and the checks no other path repeats.
 */

const ones = (): Prices => {
	const p = base();
	p.ops.arith = 1;
	p.ops.compare = 1;
	return p;
};

test('a total of exactly 2^41 steps is refused, and one step less still counts', () => {
	const prices = ones();
	assert.throws(() => price_units({ arith: 2 ** 41 }, prices), /heisenbench: .*past 2199023255552/);
	assert.equal(price_units({ arith: 2 ** 41 - 1 }, prices), 2 ** 41 - 1);
});

test('a price of exactly 2^41 is refused when the price file is read', () => {
	const file = price_file((p) => {
		p.ops.arith = 2 ** 41;
	});
	assert.throws(
		() => load_prices(file),
		/heisenbench: .*ops\.arith is 2199023255552, not a multiple/
	);
	const under = price_file((p) => {
		p.ops.arith = 2 ** 41 - 1 / 64;
	});
	assert.equal(load_prices(under).prices.ops.arith, 2 ** 41 - 1 / 64);
});

test('amounts that are each under 2^41 steps but add up past it are refused', () => {
	assert.throws(
		() => price_units({ arith: 2 ** 40, compare: 2 ** 40 }, ones()),
		/heisenbench: a sum of units came to 2199023255552 steps, past/
	);
});

test('an amount off the step grid is refused even when adding it rounds back onto the grid', () => {
	// price_units takes prices as given: 1/128 * 1/64 is 1/8192, and 2^40 + 1/8192 rounds to 2^40
	const prices = ones();
	prices.ops.import = 1 / 128;
	assert.throws(
		() => price_units({ arith: 2 ** 40, import: 1 / 64 }, prices),
		/heisenbench: the steps of import came to 0\.0001220703125 steps, not a multiple of 1\/4096/
	);
});

test("a built-in's size term that takes its cost past 2^41 steps is refused", () => {
	const p = { model: 'n' as const, base: 0, k: 1, terms: { parts: 1 } };
	// k * n and parts * parts are each 2^40; their sum is 2^41
	const t = [1, 2 ** 40, 0, 0, 2 ** 40, 0, 0, 0, 0, 0];
	assert.throws(
		() => builtin_terms_cost(p, t, 'Test.cut'),
		/heisenbench: Test\.cut cost came to 2199023255552 steps, past/
	);
	t[4] = 2 ** 40 - 1;
	assert.equal(builtin_terms_cost(p, t, 'Test.cut'), 2 ** 41 - 1);
});

test("a built-in's size off the 1/64 grid is refused even when its price lands it on the grid", () => {
	// 64 * 1/4096 is 1/64, on the grid; the size 1/4096 is not a count
	const p = { model: 'n' as const, base: 0, k: 64 };
	assert.throws(
		() => builtin_terms_cost(p, [1, 1 / 4096, 0, 0], 'Test.scan'),
		/heisenbench: Test\.scan n is 0\.000244140625, not a multiple of 1\/64/
	);
});

test('the built-in price file is checked too: a price off the grid in it is refused', () => {
	// a fresh process whose prices.json import (the same module the price loader reads) is edited first
	const json = new URL('../prices.json', import.meta.url).href;
	const loader = new URL('../src/prices.ts', import.meta.url).href;
	const code = [
		`const { default: p } = await import(${JSON.stringify(json)}, { with: { type: 'json' } });`,
		'p.ops.arith = 0.1;',
		`const { load_prices } = await import(${JSON.stringify(loader)});`,
		'try { load_prices(); console.log("loaded"); } catch (e) { console.log(e.message); }'
	].join('\n');
	const env = { ...process.env };
	delete env.HEISENBENCH_PRICES;
	const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
		encoding: 'utf8',
		env
	});
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /^heisenbench: prices\.json: ops\.arith is 0\.1, not a multiple of 1\/64/);
});

/*
 * A total that is not exact fails the case the way a throw does, and the case's teardown still
 * runs (runner.ts run_case, growth/measure.ts Measurer.once).
 */

const off_grid_case = (torn: { n: number }): BenchCase =>
	({
		name: 'off the grid',
		file: 'planted.bench.ts',
		fn: () => {
			rt.s[0] = 0.1;
		},
		teardown: () => {
			torn.n++;
		}
	}) as unknown as BenchCase;

test('a run whose total is off the grid fails its case in run_case, and teardown still runs', async () => {
	const torn = { n: 0 };
	await assert.rejects(
		run_case(off_grid_case(torn), new Determinism(), builtins),
		/heisenbench: the run came to 0\.1 steps, not a multiple/
	);
	assert.equal(torn.n, 1);
});

test('a run whose total is off the grid fails its case in a growth run, and teardown still runs', async () => {
	const torn = { n: 0 };
	await assert.rejects(
		new Measurer().once(off_grid_case(torn), {}, 'record'),
		/heisenbench: the run came to 0\.1 steps, not a multiple/
	);
	assert.equal(torn.n, 1);
});

/*
 * A unit no price multiplies adds nothing to a count, so it can never make one inexact. The
 * runtime keeps n^2 for every built-in (units.ts), priced by n^2 or not: a 12-million character
 * `slice` keeps 1.44e14, past 2^47, though its price only reads the calls.
 */

test('a built-in size whose square passes 2^47 still counts when its price does not use the square', () => {
	const prices = base();
	const n = 12_000_000;
	assert.equal(prices.builtins['String.prototype.slice'].model, 'n');
	const slice = { calls: 1, n, n2: n * n };
	assert.ok(slice.n2 >= 2 ** 47);
	const units = Object.fromEntries(
		Object.entries(slice).map(([t, v]) => [`bi.String.prototype.slice.${t}`, v])
	);
	const p = prices.builtins['String.prototype.slice'];
	assert.equal(price_units(units, prices), p.base + p.k * n);
	assert.equal(builtin_terms_cost(p, [1, n, 0, n * n], 'String.prototype.slice'), p.base + p.k * n);
	// 200 regex tests of a million characters: n^2 sums to 2e14
	const t = prices.builtins['RegExp.prototype.test'];
	assert.equal(
		price_units(
			{
				'bi.RegExp.prototype.test.calls': 200,
				'bi.RegExp.prototype.test.n': 200 * 1e6,
				'bi.RegExp.prototype.test.n2': 200 * 1e12
			},
			prices
		),
		200 * t.base + t.k * 200 * 1e6
	);
});

test('an op unit whose price is 0 is not refused, however large', () => {
	const prices = ones();
	prices.ops.import = 0;
	assert.equal(price_units({ arith: 3, import: 2 ** 60 }, prices), 3);
	assert.equal(price_units({ arith: 3, import: 1 / 8192 }, prices), 3);
});

test('a built-in size past 2^47 is still refused when its price uses it', () => {
	const square = { model: 'n2' as const, base: 0, k: 1 / 64 };
	assert.throws(
		() => builtin_terms_cost(square, [1, 0, 0, 2 ** 47], 'Test.square'),
		/heisenbench: Test\.square n2 is 140737488355328, not a multiple of 1\/64 below 2\^47/
	);
	assert.throws(
		() =>
			price_units(
				{ 'bi.Test.square.calls': 1, 'bi.Test.square.n2': 2 ** 47 },
				{
					...base(),
					builtins: { 'Test.square': square }
				}
			),
		/heisenbench: unit bi\.Test\.square\.n2 is 140737488355328, not a multiple of 1\/64 below 2\^47/
	);
	// a size off the grid in a term the price uses
	const cut = { model: 'n' as const, base: 0, k: 0, terms: { parts: 1 } };
	assert.throws(
		() => builtin_terms_cost(cut, [1, 0, 0, 0, 1 / 4096, 0, 0, 0, 0, 0], 'Test.cut'),
		/heisenbench: Test\.cut parts is 0\.000244140625, not a multiple of 1\/64/
	);
	// a fractional call count under a base, a fractional n log n under its k, and a fractional
	// dynamic unit under its price: each product lands on the step grid, so only the unit check
	// can refuse it
	const priced = base();
	priced.builtins['Test.calls'] = { model: 'n', base: 64, k: 0 };
	priced.builtins['Test.sort'] = { model: 'n_log_n', base: 0, k: 64 };
	priced.dynamic.string_char = 64;
	for (const [k, v] of [
		['bi.Test.calls.calls', 1 / 4096],
		['bi.Test.sort.nlogn', 1 / 4096],
		['dyn.string_char', 1 / 4096]
	] as const) {
		const at = k.replace(/\./g, '\\.');
		assert.throws(
			() => price_units({ [k]: v }, priced),
			new RegExp(`heisenbench: unit ${at} is 0\\.000244140625, not a multiple of 1/64`),
			k
		);
	}
});

test('a run that slices 12 million characters reports its count (its n^2 passes 2^47)', () => {
	const dir = mkdtempSync(join(tmpdir(), 'heisenbench-square-'));
	const api = JSON.stringify(new URL('../src/bench.ts', import.meta.url).href);
	writeFileSync(
		join(dir, 'cut.ts'),
		'export const cut = (s: string): number => s.slice(1).length;\n'
	);
	writeFileSync(
		join(dir, 'cut.bench.ts'),
		`import { bench } from ${api};\nimport { cut } from './cut.ts';\n` +
			`bench('cut', ({ s }) => cut(s), { setup: () => ({ s: 'a'.repeat(12_000_000) }) });\n`
	);
	const cli = new URL('../src/cli.ts', import.meta.url).pathname;
	const env = { ...process.env };
	delete env.HEISENBENCH_PRICES;
	const r = spawnSync(
		process.execPath,
		['--no-warnings', cli, 'run', 'cut.bench.ts', '--root', dir, '--out', 'r.json'],
		{ cwd: dir, encoding: 'utf8', env }
	);
	assert.equal(r.status, 0, r.stderr);
	const report = JSON.parse(readFileSync(join(dir, 'r.json'), 'utf8')) as {
		cases: Array<{
			error?: string | null;
			functions: Array<{ builtins: Array<{ name: string }> }>;
		}>;
	};
	assert.equal(report.cases[0].error ?? null, null);
	const named = report.cases[0].functions.flatMap((f) => f.builtins.map((b) => b.name));
	assert.ok(named.includes('slice'), `charged: ${named.join(', ')}`);
});
