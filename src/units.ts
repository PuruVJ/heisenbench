import { OP_KINDS, SIZE_TERMS, builtin_cost, exact_steps, exact_units } from './prices.ts';
import type { OpKind, Prices, SizeTerm } from './prices.ts';
import type { SiteKind } from './meta.ts';

/*
 * Units: what a run did, before it is priced. Steps are units times prices; a report keeps the
 * units next to the steps (per function, per line, per block) so a price change can recount both
 * sides of a comparison exactly, without running anything again (recount.ts).
 *
 * Keys, all counts per run:
 *   <op kind>            ops executed (`call`, `prop_read`, ...), block count * the block's ops
 *   dyn.<price>          dynamic size units: characters built, keys spread, elements spread...
 *   bi.<key>.calls       calls of a priced built-in (`bi.Array.prototype.sort.calls`)
 *   bi.<key>.n           sum of its sizes; `.nlogn` sum of n log2 n; `.n2` sum of n^2
 *   bi.<key>.<term>      sum of a size term (prices.ts SIZE_TERMS: `.parts` of a split...)
 *
 * The built-in size terms cover every price model (const, n, n log n, n^2), so a calibration
 * that changes a built-in's model recounts exactly too. The size terms are kept for every
 * built-in that has them, priced or not, so a price that adds one recounts exactly, and the
 * audit can test one a price leaves out. Reports from before size terms were kept say so
 * (`Report.unit_terms` absent): they cannot be recounted with a price that uses one.
 */

export type Units = Record<string, number>;

export type DynamicPrice = keyof Prices['dynamic'];

/** The dynamic price that sizes each kind of dynamic site (null: the site has no size cost). */
export const DYNAMIC_PRICE: Record<SiteKind, DynamicPrice | null> = {
	string: 'string_char',
	spread_object: 'spread_key',
	spread_array: 'spread_element',
	spread_args: 'spread_element',
	rest: 'rest_element',
	arguments: 'arguments_element',
	object: null,
	array: null,
	closure: null,
	class: null,
	new: null,
	regexp: null,
	bound: null,
	promise: null,
	generator: null
};

export const BUILTIN_TERMS = ['calls', 'n', 'nlogn', 'n2', ...SIZE_TERMS] as const;

/** Where the size terms start in BUILTIN_TERMS (and in the runtime's slots of a built-in). */
export const SIZE_TERM_OFFSET = 4;

export function add_unit(u: Units, key: string, v: number): void {
	if (v !== 0) u[key] = (u[key] ?? 0) + v;
}

export function add_units(into: Units, from: Units, times = 1): void {
	for (const k of Object.keys(from)) add_unit(into, k, from[k] * times);
}

/**
 * Steps of a set of units under a price file: a count, exact in any order of the units. Every
 * priced amount and every running sum is checked (prices.ts EXACT_STEPS): a unit or a total that
 * would round throws a `heisenbench: ` error instead of giving a total that depends on the order.
 * A unit no price multiplies (a price of 0, n^2 under an `n` price) adds nothing and is not checked.
 */
export function price_units(u: Units, prices: Prices): number {
	return sum_units(u, prices, true);
}

/**
 * Steps of units that are not a count (units per call, a difference of two cases): an estimate,
 * not checked for exactness, since such units are fractions. Never use it for a reported count.
 */
export function estimate_units(u: Units, prices: Prices): number {
	return sum_units(u, prices, false);
}

function sum_units(u: Units, prices: Prices, exact: boolean): number {
	const add = (steps: number, v: number, k: string): number => {
		if (!exact) return steps + v;
		exact_steps(v, `the steps of ${k}`);
		return exact_steps(steps + v, 'a sum of units');
	};
	// @why a unit no price multiplies adds nothing, so it is never checked: the runtime keeps n^2 for
	// every built-in, and one 12-million character slice keeps 1.44e14, past 2^47 (test:
	// exact-steps.test.ts › a built-in size whose square passes 2^47 still counts when its price does
	// not use the square)
	const unit = (v: number, price: number, k: string): number =>
		exact && price !== 0 ? exact_units(v, `unit ${k}`) : v;
	let steps = 0;
	const builtins = new Map<string, number[]>();
	for (const k of Object.keys(u)) {
		if (k.startsWith('dyn.')) {
			const price = prices.dynamic[k.slice(4) as DynamicPrice] ?? 0;
			if (price !== 0) steps = add(steps, unit(u[k], price, k) * price, k);
		} else if (k.startsWith('bi.')) {
			const dot = k.lastIndexOf('.');
			const key = k.slice(3, dot);
			const term = BUILTIN_TERMS.indexOf(k.slice(dot + 1) as (typeof BUILTIN_TERMS)[number]);
			if (term < 0) continue;
			let t = builtins.get(key);
			if (!t) builtins.set(key, (t = Array.from({ length: BUILTIN_TERMS.length }, () => 0)));
			const p = prices.builtins[key];
			t[term] = unit(t[term] + u[k], p ? term_price(p, term) : 0, k);
		} else {
			const price = prices.ops[k as OpKind] ?? 0;
			if (price !== 0) steps = add(steps, unit(u[k], price, k) * price, k);
		}
	}
	for (const [key, t] of builtins) {
		const p = prices.builtins[key];
		if (!p) continue;
		steps = add(steps, exact ? builtin_terms_cost(p, t, key) : loose_terms_cost(p, t), `bi.${key}`);
	}
	return Math.round(steps * 1e6) / 1e6;
}

/**
 * What a price multiplies term `i` of BUILTIN_TERMS by (0: the term adds nothing): `base` for the
 * calls, `k` for the model's own term, the size term's price for the rest.
 */
function term_price(p: Prices['builtins'][string], i: number): number {
	switch (BUILTIN_TERMS[i]) {
		case 'calls':
			return p.base;
		case 'n':
			return p.model === 'n' ? p.k : 0;
		case 'nlogn':
			return p.model === 'n_log_n' ? p.k : 0;
		case 'n2':
			return p.model === 'n2' ? p.k : 0;
		default:
			return p.terms?.[BUILTIN_TERMS[i] as SizeTerm] ?? 0;
	}
}

/**
 * Cost of `calls` calls with the given size sums (aligned with BUILTIN_TERMS): linear in the sums
 * for every model and every size term. Every product and running sum is checked like
 * price_units: an amount that would round throws, naming `key` (the built-in).
 */
export function builtin_terms_cost(
	p: Prices['builtins'][string],
	t: number[],
	key = 'a built-in'
): number {
	for (let i = 0; i < t.length; i++)
		if (term_price(p, i) !== 0) exact_units(t[i], `${key} ${BUILTIN_TERMS[i] ?? i}`);
	return terms_cost(p, t, (v, what) => exact_steps(v, `${key} ${what}`));
}

function loose_terms_cost(p: Prices['builtins'][string], t: number[]): number {
	return terms_cost(p, t, (v) => v);
}

function terms_cost(
	p: Prices['builtins'][string],
	t: number[],
	check: (v: number, what: string) => number
): number {
	const [calls, n, nlogn, n2] = t;
	let cost: number;
	switch (p.model) {
		case 'const':
			cost = check(calls * check(builtin_cost(p, 0), 'base'), 'calls * base');
			break;
		case 'n':
			cost = check(check(calls * p.base, 'calls * base') + check(p.k * n, 'k * n'), 'cost');
			break;
		case 'n_log_n':
			cost = check(
				check(calls * p.base, 'calls * base') + check(p.k * nlogn, 'k * n log n'),
				'cost'
			);
			break;
		case 'n2':
			cost = check(check(calls * p.base, 'calls * base') + check(p.k * n2, 'k * n^2'), 'cost');
			break;
	}
	if (p.terms) {
		for (let i = 0; i < SIZE_TERMS.length; i++) {
			const per = p.terms[SIZE_TERMS[i]];
			const v = t[SIZE_TERM_OFFSET + i] ?? 0;
			if (per !== undefined && v)
				cost = check(cost + check(per * v, `${SIZE_TERMS[i]} term`), 'cost');
		}
	}
	return cost;
}

/** The size terms a price uses (`parts`...): a report that kept none of them cannot be recounted with it. */
export function priced_size_terms(prices: Prices): Set<string> {
	const out = new Set<string>();
	for (const p of Object.values(prices.builtins))
		for (const t of Object.keys(p.terms ?? {})) out.add(t);
	return out;
}

/** Sparse op units of an ops vector aligned with OP_KINDS, times `count`. */
export function op_units(ops: readonly number[], count = 1): Units {
	const u: Units = {};
	for (let i = 0; i < ops.length; i++) if (ops[i] !== 0) u[OP_KINDS[i]] = ops[i] * count;
	return u;
}
