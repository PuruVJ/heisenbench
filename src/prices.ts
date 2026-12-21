import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import default_prices from '../prices.json' with { type: 'json' };

/** Every op kind the transform prices. A block's ops vector is indexed by this list. */
export const OP_KINDS = [
	'call',
	'new',
	'prop_read',
	'prop_write',
	'arith',
	'compare',
	'logical',
	'branch',
	'assign',
	'unary',
	'update',
	'template',
	'concat',
	'iter_init',
	'iter_step',
	'forin_step',
	'await',
	'yield',
	'throw',
	'alloc',
	'alloc_word',
	// a dynamic `import()`: the loader's resolve and module-job lookup, even for a module it holds
	'import',
	// a `require(…)` call: the CommonJS loader's resolve and cache lookup
	'require'
] as const;

export type OpKind = (typeof OP_KINDS)[number];

export const OP_INDEX: Record<OpKind, number> = Object.fromEntries(
	OP_KINDS.map((k, i) => [k, i])
) as Record<OpKind, number>;

export type BuiltinModel = 'const' | 'n' | 'n_log_n' | 'n2';

/**
 * The sizes beside n that drive a built-in's work, each priced linearly (`terms`). One list for
 * every built-in; which ones a built-in has is in runtime/builtins.ts (SIZE_OF_TERMS):
 *
 *   parts      strings a `split` cuts
 *   matches    matches a `replace`, `replaceAll` or global `match` finds
 *   callbacks  calls a built-in makes into the code (a `replace` callback, `Array.from`'s mapFn)
 *   values     values `JSON.parse` builds or `JSON.stringify` visits
 *   items      elements a `join` turns into text (the ones that are not strings already)
 *   wide_keys  keys of an object past the first WIDE_OBJECT_KEYS (`Object.keys`, `entries`,
 *              `values`, `assign`): V8 keeps a wider object as a dictionary, and reads each
 *              of its keys about ten times slower. Both costs are linear in the keys.
 *
 * The order is fixed: it is the order of the runtime's unit slots (units.ts BUILTIN_TERMS).
 */
export const SIZE_TERMS = [
	'parts',
	'matches',
	'callbacks',
	'values',
	'items',
	'wide_keys'
] as const;

/**
 * Keys an object has before `wide_keys` counts them. V8 turns an object into a dictionary past
 * about 20 keys added one by one and past about 100 from a literal or `JSON.parse`; 32 sits
 * between the two (a count must not depend on how V8 built the object).
 */
export const WIDE_OBJECT_KEYS = 32;

export type SizeTerm = (typeof SIZE_TERMS)[number];

export interface BuiltinPrice {
	model: BuiltinModel;
	base: number;
	k: number;
	/** A constructor (`new URL(…)`): its wrapper constructs, and `new` sites are priced too. */
	construct?: boolean;
	/** Steps per unit of each size term (`{ "parts": 48 }`): `base + k f(n) + sum terms[t] * t`. */
	terms?: Partial<Record<SizeTerm, number>>;
}

export interface Prices {
	version: number;
	ops: Record<OpKind, number>;
	dynamic: {
		spread_key: number;
		spread_element: number;
		string_char: number;
		rest_element: number;
		arguments_element: number;
	};
	builtins: Record<string, BuiltinPrice>;
	/**
	 * Joins (`a + b`, `s += x`, template literals) whose result has at least this many characters
	 * make a cons string and cost no characters; shorter ones are copied and cost `string_char` per
	 * character. Absent: V8's own threshold (layout.ts CONS_MIN). `null`: every join is copied and
	 * charged for its whole result, the pricing before cons strings (a candidate price file can
	 * bring it back, e.g. to check that `heisenbench audit` flags it).
	 */
	cons_min?: number | null;
}

function hash_of(prices: Prices): string {
	return createHash('sha256').update(JSON.stringify(prices)).digest('hex').slice(0, 16);
}

/**
 * Count with another price file: `HEISENBENCH_PRICES=<file>` replaces prices.json in this process
 * and every process it starts (the transform, the runtime and the report all read it from here).
 * For a calibration candidate or a price under audit; reports record its hash like any other.
 */
export const PRICES_ENV = 'HEISENBENCH_PRICES';

/*
 * Why a count is exact, in any order. Every price is a multiple of 1/64 (PRICE_GRID). Every unit
 * a price multiplies is a whole number, or a multiple of 1/64 (`n_log_n`). So every priced amount
 * is a multiple of 1/4096 (STEP_GRID). A double holds every multiple of 1/4096 below 2^41
 * (EXACT_STEPS) exactly, so adding such amounts never rounds while each sum stays below 2^41: the
 * total is the same in any order, and a recount from units equals the runtime's count to the bit.
 * Past that grid or that bound, a sum rounds, and the total depends on the order of the adds.
 * Nothing rounds quietly: a price off the grid is refused when the price file is read
 * (check_prices), and a sum off the grid or past the bound throws (exact_steps).
 */

/** Every price is a multiple of 1/PRICE_GRID. */
export const PRICE_GRID = 64;

/** Every priced amount (a price times a unit) and every sum of them is a multiple of 1/STEP_GRID. */
export const STEP_GRID = PRICE_GRID * PRICE_GRID;

/** Sums of steps on STEP_GRID are exact while they stay below this (2^53 / STEP_GRID = 2^41). */
export const EXACT_STEPS = 2 ** 53 / STEP_GRID;

/** Whether `v` is a multiple of 1/STEP_GRID below EXACT_STEPS: a sum of such values never rounds. */
export function is_exact_steps(v: number): boolean {
	// @why `v * STEP_GRID` is exact (a power of two), so this tests v itself (test: exact-steps.test.ts › a total past 2^41 steps is refused, not rounded by the order of the units)
	return Math.abs(v) < EXACT_STEPS && Number.isInteger(v * STEP_GRID);
}

/**
 * `v`, when it is an exact number of steps (is_exact_steps); otherwise a `heisenbench: ` error
 * naming `what`. Call it on every priced amount and every running sum of them.
 */
export function exact_steps(v: number, what: string): number {
	if (is_exact_steps(v)) return v;
	throw new Error(
		`heisenbench: ${what} came to ${v} steps, ${
			Number.isFinite(v) && Math.abs(v) >= EXACT_STEPS
				? `past ${EXACT_STEPS} (2^41), the most steps a sum can hold exactly`
				: `not a multiple of 1/${STEP_GRID}`
		}: a sum there can round, and the total could depend on the order it was added up in`
	);
}

/**
 * `v`, when it is a unit a price can multiply exactly: a multiple of 1/64 (a count, or a sum of
 * `n_log_n`) below 2^47, so a double holds it exactly. Otherwise a `heisenbench: ` error naming
 * `what`: a price times an inexact unit could land back on the grid and hide the rounding.
 */
export function exact_units(v: number, what: string): number {
	if (Math.abs(v) < 2 ** 53 / PRICE_GRID && Number.isInteger(v * PRICE_GRID)) return v;
	throw new Error(
		`heisenbench: ${what} is ${v}, not a multiple of 1/${PRICE_GRID} below 2^47: its steps would not be exact`
	);
}

function check_price(v: unknown, key: string, source: string): void {
	if (typeof v !== 'number' || !Number.isFinite(v) || v < 0)
		throw new Error(
			`heisenbench: ${source}: ${key} is ${String(v)}; a price is a number 0 or more`
		);
	if (v >= EXACT_STEPS || !Number.isInteger(v * PRICE_GRID))
		throw new Error(
			`heisenbench: ${source}: ${key} is ${v}, not a multiple of 1/${PRICE_GRID} below 2^41; ` +
				`steps add up exactly in any order only on that grid (try ${Math.round(Math.min(v, EXACT_STEPS - 1) * PRICE_GRID) / PRICE_GRID})`
		);
}

/**
 * Refuse a price file whose prices the counts cannot add up exactly (see EXACT_STEPS): every op,
 * dynamic and built-in price (`base`, `k`, each of `terms`) must be a multiple of 1/64, 0 or more,
 * below 2^41. The error names `source` and the key. Returns `prices`.
 */
export function check_prices(prices: Prices, source: string): Prices {
	for (const [k, v] of Object.entries(prices.ops ?? {})) check_price(v, `ops.${k}`, source);
	for (const [k, v] of Object.entries(prices.dynamic ?? {})) check_price(v, `dynamic.${k}`, source);
	for (const [key, p] of Object.entries(prices.builtins ?? {})) {
		check_price(p.base, `builtins.${key}.base`, source);
		check_price(p.k, `builtins.${key}.k`, source);
		for (const [t, v] of Object.entries(p.terms ?? {}))
			check_price(v, `builtins.${key}.terms.${t}`, source);
	}
	return prices;
}

function read_prices(path: string | URL): { prices: Prices; hash: string } {
	const prices = JSON.parse(readFileSync(path, 'utf8')) as Prices;
	check_prices(prices, String(path));
	return { prices, hash: hash_of(prices) };
}

// `globalThis.process`: the runtime is also bundled into pages (app layer), which have no process.
const override = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
	?.env?.[PRICES_ENV];

/**
 * The versioned price file (a JSON import, so a bundled runtime carries it along), or the
 * override. Read on first use, so a bad override is refused where the command can report it.
 */
let DEFAULT: { prices: Prices; hash: string } | null = null;

/**
 * The default prices, or another price file (e.g. a calibration candidate). Either is refused
 * with a `heisenbench: ` error naming the key when a price is off the exact grid (check_prices).
 */
export function load_prices(path?: string | URL): { prices: Prices; hash: string } {
	if (path) return read_prices(path);
	DEFAULT ??= override
		? read_prices(override)
		: {
				prices: check_prices(default_prices as Prices, 'prices.json'),
				hash: hash_of(default_prices as Prices)
			};
	return DEFAULT;
}

/** Price vector aligned with OP_KINDS. */
export function op_price_vector(prices: Prices): Float64Array {
	const v = new Float64Array(OP_KINDS.length);
	for (let i = 0; i < OP_KINDS.length; i++) v[i] = prices.ops[OP_KINDS[i]] ?? 0;
	return v;
}

/**
 * n log2 n (n itself up to 1), to the nearest 1/64: a binary fraction, so a price (also a multiple
 * of 1/64) times it is a multiple of 1/4096, and a sum of those is exact in any order below 2^41
 * (EXACT_STEPS; a recount from units equals the runtime's count to the bit).
 */
export function n_log_n(n: number): number {
	return n > 1 ? Math.round(n * Math.log2(n) * 64) / 64 : n;
}

/**
 * Steps of one call of size `n`; `sizes` are its size terms, aligned with SIZE_TERMS (absent: 0).
 * The model's term comes first, then the size terms in SIZE_TERMS order: the order the units
 * reprice them in (units.ts), so a recount gives the same number.
 */
export function builtin_cost(p: BuiltinPrice, n: number, sizes?: ArrayLike<number> | null): number {
	let cost: number;
	switch (p.model) {
		case 'const':
			cost = p.base;
			break;
		case 'n':
			cost = p.base + p.k * n;
			break;
		case 'n_log_n':
			cost = p.base + p.k * n_log_n(n);
			break;
		case 'n2':
			cost = p.base + p.k * n * n;
			break;
	}
	const t = p.terms;
	if (t && sizes) {
		for (let i = 0; i < SIZE_TERMS.length; i++) {
			const per = t[SIZE_TERMS[i]];
			if (per !== undefined && sizes[i]) cost += per * sizes[i];
		}
	}
	return cost;
}

/**
 * The method or function name a call site must use for a priced built-in to be attributed to it:
 * `Array.prototype.sort` -> `sort`, `JSON.parse` -> `parse`, `structuredClone` -> `structuredClone`,
 * `node:crypto.createHmac` -> `createHmac` (a key that starts with a `node:` module names that
 * module's export: builtins.ts `resolve_owner`), `URL` -> `URL` (a constructor: `new URL(…)`).
 */
export function builtin_call_name(key: string): string {
	const dot = key.lastIndexOf('.');
	return dot === -1 ? key : key.slice(dot + 1);
}

/** Sorted, de-duplicated call names; a name's id is its index here (shared by transform and runtime). */
export function builtin_names(prices: Prices): string[] {
	return [...new Set(Object.keys(prices.builtins).map(builtin_call_name))].sort();
}
