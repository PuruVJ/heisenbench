import { SIZE_TERMS, WIDE_OBJECT_KEYS, builtin_call_name, builtin_cost } from '../prices.ts';
import type { BuiltinPrice, SizeTerm } from '../prices.ts';
import { ANY_RECEIVER } from './index.ts';
import type { Runtime } from './index.ts';
import {
	KNOWN_CONSTRUCTORS,
	array_bytes,
	match_bytes,
	object_bytes,
	string_bytes,
	substring_bytes
} from '../layout.ts';

/*
 * Size-aware prices for engine built-ins (spec 2). While the measuring window is open each priced
 * built-in is replaced by a wrapper that runs the original and charges `base + k * f(n)` steps, where
 * n is the size that drives the built-in's work (array length, string length, output length...).
 *
 * The charge goes to the call site the transform announced right before the call (`R.site_last`),
 * when that site names the same built-in and the call runs on the receiver the site announced
 * (`R.rcv`). Anything else is free: built-ins that uncounted code calls (a dependency, Node's own
 * JavaScript), whatever counted code it was called from, and built-ins called by other built-ins.
 */

/** `from`: what the built-in's START (below) read before the call, for those that have one. */
type Size = (self: unknown, args: unknown[], result: unknown, from?: number) => number;
type Start = (self: unknown, args: unknown[]) => number;

// Originals captured at load: sizing must not go through the wrappers.
const object_keys = Object.keys;
const object_has_own = Object.hasOwn;
const reflect_apply = Reflect.apply;
const reflect_construct = Reflect.construct;
const is_array = Array.isArray;

// `globalThis.process`: the runtime is also bundled into pages (app layer), which have no process.
const get_builtin_module = (
	globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }
).process?.getBuiltinModule;

/** A Node module's exports object (`node:crypto`), or null where there is none (a page). */
function node_module(id: string): Record<string, unknown> | null {
	try {
		return (get_builtin_module?.(id) as Record<string, unknown> | undefined) ?? null;
	} catch {
		return null;
	}
}

const crypto_module = node_module('node:crypto');
const KeyObject = crypto_module?.KeyObject as (abstract new () => object) | undefined;
/** `node:module`'s `syncBuiltinESMExports`: a module's named imports see a wrapper once it runs. */
const sync_builtin_exports = node_module('node:module')?.syncBuiltinESMExports as
	| (() => void)
	| undefined;

/**
 * A primitive as the engine turns it into a number (a string or a boolean converts, `'3'` is 3);
 * NaN for an object, null or undefined, which every reader below takes as 0.
 */
function number_of(v: unknown): number {
	// @why an object's valueOf ran once in the call already and may change state or give another
	// number, so it is not run again: it reads as 0 (test: builtin-sizes.test.ts › an object used as
	// a length is read as 0, and its valueOf is not run again; › a search position whose valueOf
	// changes is read once by the engine, and the search is never charged below zero)
	const t = typeof v;
	return t === 'number' ? (v as number) : t === 'string' || t === 'boolean' ? Number(v) : NaN;
}

/**
 * A primitive as the engine turns it into text; null for an object (its toString ran once in the
 * call already, and is not run again) or a symbol.
 */
function text(v: unknown): string | null {
	// @why an object's toString may give other text the second time, and a longer text put a search
	// below zero (test: builtin-sizes.test.ts › a string search on an object whose text changes runs
	// its toString once and is never charged below zero)
	if (typeof v === 'string') return v;
	return v !== null && (typeof v === 'object' || typeof v === 'function' || typeof v === 'symbol')
		? null
		: String(v);
}

/** The longest length the engine reads (ToLength): 2^53 - 1. */
const MAX_LENGTH = Number.MAX_SAFE_INTEGER;

/**
 * A length or a count as the engine reads it (ToLength): a fraction rounds down, NaN and anything
 * below 1 are 0 (never -0), and anything past 2^53 - 1 is 2^53 - 1. Every length or count a size
 * reads off a value goes through here, so a size is whole and never below 0.
 */
function to_length(v: unknown): number {
	const n = number_of(v);
	if (!(n >= 1)) return 0;
	// @why the engine reads a length past 2^53 - 1 as 2^53 - 1 (ToLength), so that is what it is
	// charged for (test: builtin-sizes.test.ts › a length past 2^53 is read as 2^53 - 1, the most
	// the engine reads)
	return n < MAX_LENGTH ? Math.floor(n) : MAX_LENGTH;
}

/** The length of a string, or of an object as the engine reads `.length`; 0 for anything else. */
function len(x: unknown): number {
	if (typeof x === 'string') return x.length;
	if (x != null && typeof x === 'object') return to_length((x as { length?: unknown }).length);
	return 0;
}

const this_len: Size = (self) => len(self);
const result_len: Size = (_self, _args, result) => len(result);
const arg0_len: Size = (_self, args) => len(args[0]);
const keys_len: Size = (_self, args) => (args[0] != null ? object_keys(args[0]).length : 0);
const assign_len: Size = (_self, args) => {
	let n = 0;
	for (let i = 1; i < args.length; i++)
		if (args[i] != null) n += object_keys(args[i] as object).length;
	return n;
};
const constant: Size = () => 0;
const join_len: Size = (self, _args, result) => len(self) + len(result);
const arg1_len: Size = (_self, args) => len(args[1]);
/** `randomBytes(size)`: the whole bytes Node makes (2.9 makes 2). */
const arg0_count: Size = (_self, args) => to_length(args[0]);
/** `createHmac(alg, key)`: 1 when the key is not a KeyObject, so Node makes one for this call. */
const hmac_key_made: Size = (_self, args) =>
	KeyObject !== undefined && args[1] instanceof KeyObject ? 0 : 1;
/** `new URL(input, base?)`: the text the parser reads. */
const url_len: Size = (_self, args) =>
	len(args[0]) + (typeof args[1] === 'string' ? len(args[1]) : 0);

// Originals for sizing a search whose result does not say where it stopped (`includes`).
const string_index_of = String.prototype.indexOf;
const array_index_of = Array.prototype.indexOf;

/**
 * An index argument as the engine reads it (ToIntegerOrInfinity): a fraction cuts toward 0, NaN is
 * 0, and an object is 0 (`number_of`: its valueOf is not run again).
 */
function position(v: unknown): number {
	const n = number_of(v);
	return n === n ? Math.trunc(n) : 0;
}

/**
 * A forward string search walks from its start to the match (and over the needle), or to the end
 * when there is none, so a scanner hopping `indexOf(x, at)` along a string counts linear, not
 * quadratic. The start is `position`, clamped to the string as the engine clamps it. An object
 * receiver or needle reads as empty text (`text`). `includes` does not say where it matched: it
 * is searched again, from the same start.
 */
const string_search_len: Size = (self, args, result) => {
	const s = text(self) ?? '';
	const needle = text(args[0]) ?? '';
	const from = Math.min(Math.max(0, position(args[1])), s.length);
	const at =
		typeof result === 'number'
			? result
			: result === true
				? (reflect_apply(string_index_of, s, [needle, from]) as number)
				: -1;
	return at >= 0 ? at - from + needle.length : s.length - from;
};

// The flags the engine reads off a regex (its own, not a getter a subclass defines).
const regexp_global = Object.getOwnPropertyDescriptor(RegExp.prototype, 'global')!.get!;
const regexp_sticky = Object.getOwnPropertyDescriptor(RegExp.prototype, 'sticky')!.get!;

/** Whether a search on `self` starts at its `lastIndex`: a real regex, global or sticky. */
function from_last_index(self: unknown): boolean {
	try {
		return (
			reflect_apply(regexp_global, self, []) === true ||
			reflect_apply(regexp_sticky, self, []) === true
		);
	} catch {
		return false; // not a regex: `test` called on an object with its own exec
	}
}

/**
 * Where a regex search starts: `lastIndex` for a global or sticky regex, read as a length (2.5
 * starts at 2, NaN at 0), else 0.
 */
const regex_start: Start = (self) =>
	from_last_index(self) ? to_length((self as RegExp).lastIndex) : 0;

/**
 * A regex search walks from where it starts to the end of the match, or to the end of the input
 * when there is none, so a `while (re.exec(s))` tokenizer counts linear. A non-global `test`
 * does not say where it matched: the whole input. A global `test` ends at the `lastIndex` it
 * leaves (read as a length, and never past the input: its own exec may set anything).
 */
const regex_search_len: Size = (self, args, result, from = 0) => {
	if (result !== null && typeof result === 'object') {
		// @why a u regex whose lastIndex is inside a surrogate pair starts at the pair, before
		// `from` (test: builtin-sizes.test.ts › a u regex that steps back inside a surrogate pair is
		// charged from where the engine starts, never below zero)
		const m = result as RegExpExecArray;
		return m.index + m[0].length - Math.min(from, m.index);
	}
	const n = text(args[0])?.length ?? 0;
	const start = Math.min(from, n);
	if (result !== true) return n - start;
	if (!from_last_index(self)) return n;
	// @why a regex's own exec may leave any lastIndex: -100000, 2.5, 'x' or past the input (test:
	// builtin-sizes.test.ts › a regex test whose own exec leaves an odd lastIndex is charged a whole
	// size of 0 or more)
	const end = Math.min(to_length((self as RegExp).lastIndex), n);
	return end > start ? end - start : 0;
};

/**
 * The same for an array search (a negative `fromIndex` counts back from the end). The length is
 * read after the call, so an element getter that grew the array can put `from` past the match.
 */
const array_search_len: Size = (self, args, result) => {
	const n = len(self);
	const p = position(args[1]);
	const from = p < 0 ? Math.max(0, n + p) : Math.min(p, n);
	const at =
		typeof result === 'number'
			? result
			: result === true
				? (reflect_apply(array_index_of, self, [args[0], from]) as number)
				: -1;
	// @why the search matched at or after where it really started, so it walked at least the match
	// (test: builtin-sizes.test.ts › an array search whose element getter grows the array is never
	// charged below zero)
	return at >= 0 ? at - Math.min(from, at) + 1 : n - from;
};

/**
 * An index argument as the array built-ins read it against a length of `n` (ToIntegerOrInfinity,
 * then clamped: a negative one counts back from the end). `missing`: what an absent one means.
 */
function relative(v: unknown, n: number, missing: number): number {
	if (v === undefined) return missing;
	const p = position(v);
	return p < 0 ? Math.max(0, n + p) : Math.min(p, n);
}

/** The length of the receiver before the call, for a built-in that changes it. */
const length_before: Start = (self) => len(self);

/**
 * What a `splice` touches, on an array that was `from` long: the elements it deletes, the ones it
 * inserts, and, when those two counts differ, every element after them, which moves. A same-size
 * replacement moves nothing, whatever the length; an insert at the front moves them all.
 */
const splice_len: Size = (_self, args, _result, from = 0) => {
	const start = relative(args[0], from, 0);
	const deleted =
		args.length === 0
			? 0
			: args.length === 1
				? from - start
				: Math.min(Math.max(position(args[1]), 0), from - start);
	const inserted = Math.max(0, args.length - 2);
	const moved = inserted !== deleted ? from - start - deleted : 0;
	return moved + inserted + deleted;
};

/** A `shift` takes the first element and moves every other one down: the length it had. */
const shift_len: Size = (_self, _args, _result, from = 0) => from;

/** An `unshift` moves every element up and puts its arguments in front (none: nothing moves). */
const unshift_len: Size = (_self, args, _result, from = 0) =>
	args.length > 0 ? from + args.length : 0;

/** A `copyWithin(target, start, end)` copies `end - start` elements, as many as fit after target. */
const copy_within_len: Size = (self, args) => {
	const n = len(self);
	const to = relative(args[0], n, 0);
	const start = relative(args[1], n, 0);
	const end = relative(args[2], n, n);
	return Math.max(0, Math.min(end - start, n - to));
};

/** A `fill(value, start, end)` writes the elements from start to end, not the whole array. */
const fill_len: Size = (self, args) => {
	const n = len(self);
	return Math.max(0, relative(args[2], n, n) - relative(args[1], n, 0));
};

const result_keys: Size = (_self, _args, result) =>
	result != null && typeof result === 'object' ? object_keys(result).length : 0;

/** Values reachable from `v`, bounded so a huge graph cannot stall the measuring window. */
function graph_size(v: unknown): number {
	const seen = new Set<unknown>();
	const todo: unknown[] = [v];
	let n = 0;
	while (todo.length > 0 && n < 1_000_000) {
		const x = todo.pop();
		n++;
		if (x === null || typeof x !== 'object' || seen.has(x)) continue;
		seen.add(x);
		if (x instanceof Map) {
			for (const [k, val] of x) todo.push(k, val);
		} else if (x instanceof Set) {
			for (const val of x) todo.push(val);
		} else if (is_array(x)) {
			for (let i = 0; i < x.length; i++) todo.push(x[i]);
		} else {
			const keys = object_keys(x);
			for (let i = 0; i < keys.length; i++) todo.push((x as Record<string, unknown>)[keys[i]]);
		}
	}
	return n;
}

/** Estimated bytes of a graph a built-in built new (JSON.parse, structuredClone), bounded. */
function graph_bytes(v: unknown): number {
	const seen = new Set<unknown>();
	const todo: unknown[] = [v];
	let bytes = 0;
	let n = 0;
	while (todo.length > 0 && n < 1_000_000) {
		const x = todo.pop();
		n++;
		if (typeof x === 'string') {
			bytes += string_bytes(x.length);
			continue;
		}
		if (x === null || typeof x !== 'object' || seen.has(x)) continue;
		seen.add(x);
		if (x instanceof Map || x instanceof Set) {
			bytes += x instanceof Map ? KNOWN_CONSTRUCTORS.Map : KNOWN_CONSTRUCTORS.Set;
			for (const e of x instanceof Map ? x : x.values()) todo.push(e);
		} else if (is_array(x)) {
			bytes += array_bytes(x.length);
			for (let i = 0; i < x.length; i++) todo.push(x[i]);
		} else {
			const keys = object_keys(x);
			bytes += object_bytes(keys.length);
			for (let i = 0; i < keys.length; i++) todo.push((x as Record<string, unknown>)[keys[i]]);
		}
	}
	return bytes;
}

/** Built-ins whose string result is a substring of their input (layout.ts, substring_bytes). */
const SUBSTRINGS = new Set([
	'String.prototype.slice',
	'String.prototype.substring',
	'String.prototype.trim'
]);

/**
 * What a built-in's result is, decided per built-in and never from the result's shape (an array
 * from `Map#get` looks like an array from `slice`):
 *
 *   new       the call makes it: charged by result_bytes
 *   existing  a value the program already has (the receiver, an argument, a value stored in a
 *             map, an element, what a callback returned): counted where it was made, not here
 *   none      a number, a boolean or undefined: nothing to charge
 */
export type BuiltinResult = 'new' | 'existing' | 'none';

/**
 * The result of every priced built-in (prices.json). A built-in not listed (a price file under
 * audit can add one) keeps the estimate from its result's shape: an array or string that is not
 * the receiver or the first argument is charged as new. It may overcharge, never a silent zero.
 * A `new` result that only repeats its input (`'abc'.slice(0)`, a `replace` that matched nothing)
 * is the input itself, and charged nothing either (result_bytes).
 */
export const BUILTIN_RESULTS: Record<string, BuiltinResult> = {
	'Array.prototype.sort': 'existing', // the receiver
	'Array.prototype.toSorted': 'new',
	'Array.prototype.slice': 'new',
	'Array.prototype.splice': 'new', // the removed elements, in a new array (empty or not)
	'Array.prototype.shift': 'existing', // the first element
	'Array.prototype.unshift': 'none', // the new length
	'Array.prototype.copyWithin': 'existing', // the receiver
	'Array.prototype.map': 'new',
	'Array.prototype.filter': 'new',
	// the accumulator: the initial value, an element, or what the callback returned
	'Array.prototype.reduce': 'existing',
	'Array.prototype.reduceRight': 'existing',
	'Array.prototype.forEach': 'none',
	'Array.prototype.some': 'none',
	'Array.prototype.every': 'none',
	'Array.prototype.find': 'existing', // an element
	'Array.prototype.findIndex': 'none',
	'Array.prototype.flatMap': 'new',
	'Array.prototype.flat': 'new',
	'Array.prototype.indexOf': 'none',
	'Array.prototype.lastIndexOf': 'none',
	'Array.prototype.includes': 'none',
	'Array.prototype.join': 'new',
	'Array.prototype.concat': 'new',
	'Array.prototype.reverse': 'existing', // the receiver
	'Array.prototype.fill': 'existing', // the receiver
	'Array.from': 'new',
	'String.prototype.split': 'new',
	'String.prototype.slice': 'new',
	'String.prototype.substring': 'new',
	'String.prototype.replace': 'new',
	'String.prototype.replaceAll': 'new',
	'String.prototype.indexOf': 'none',
	'String.prototype.includes': 'none',
	'String.prototype.startsWith': 'none',
	'String.prototype.endsWith': 'none',
	'String.prototype.trim': 'new',
	'String.prototype.toLowerCase': 'new',
	'String.prototype.toUpperCase': 'new',
	'String.prototype.repeat': 'new',
	'String.prototype.padStart': 'new',
	'String.prototype.padEnd': 'new',
	'String.prototype.match': 'new',
	'String.prototype.matchAll': 'new', // an iterator: no size yet (UNSIZED_RESULTS)
	'RegExp.prototype.exec': 'new',
	'RegExp.prototype.test': 'none',
	'JSON.stringify': 'new',
	'JSON.parse': 'new',
	structuredClone: 'new',
	'Object.keys': 'new',
	'Object.values': 'new', // a new array of the values the object already holds
	'Object.entries': 'new',
	'Object.assign': 'existing', // the target
	'Object.fromEntries': 'new',
	'Map.prototype.get': 'existing', // the stored value
	'Map.prototype.set': 'existing', // the receiver
	'Map.prototype.has': 'none',
	'Map.prototype.delete': 'none',
	'Set.prototype.add': 'existing', // the receiver
	'Set.prototype.has': 'none',
	'Set.prototype.delete': 'none',
	// URL, Hash and Hmac objects and Buffers: no size yet (UNSIZED_RESULTS)
	URL: 'new',
	'node:crypto.createHmac': 'new',
	'node:crypto.Hmac.prototype.update': 'existing', // the receiver
	'node:crypto.Hmac.prototype.digest': 'new',
	'node:crypto.createHash': 'new',
	'node:crypto.Hash.prototype.update': 'existing', // the receiver
	'node:crypto.Hash.prototype.digest': 'new',
	'node:crypto.hash': 'new',
	'node:crypto.timingSafeEqual': 'none',
	'node:crypto.randomBytes': 'new',
	'node:crypto.randomUUID': 'new',
	'Crypto.prototype.getRandomValues': 'existing', // its argument, filled
	'Crypto.prototype.randomUUID': 'new'
};

/**
 * `new` built-ins whose result result_bytes has no size for yet, so it charges 0: an iterator, a
 * URL, a Hash or Hmac object, a Buffer. (`digest` and `hash` are sized when they return a string,
 * not yet when they return a Buffer.) Exported for the test that checks every other `new` built-in
 * is charged for a sample result, and that this list changes only on purpose.
 */
export const UNSIZED_RESULTS: readonly string[] = [
	'String.prototype.matchAll',
	'URL',
	'node:crypto.createHmac',
	'node:crypto.createHash',
	'node:crypto.randomBytes'
];

/**
 * Estimated bytes of what a priced built-in allocated for its result (layout.ts): a new array or
 * string, plus what is new inside it (the strings `split` cuts, the pairs of `Object.entries`, a
 * match's captures, what `JSON.parse` and `structuredClone` build). Nothing unless the built-in
 * makes its result (BUILTIN_RESULTS): `Map#get` hands back what was stored, `sort` its array,
 * `Object.assign` its target. Elements an array gets from elsewhere (`map`'s callback results)
 * are counted where they are made.
 */
export function result_bytes(key: string, self: unknown, args: unknown[], result: unknown): number {
	// @why a stored array, string or element was counted where it was made (test:
	// builtin-results.test.ts › a Map get hands back the stored value: no new allocation, no bytes)
	// @why an unlisted key keeps the shape estimate (test: builtin-results.test.ts › a built-in a
	// custom price file adds, but the table does not know, is still charged for what it returns)
	if (object_has_own(BUILTIN_RESULTS, key) && BUILTIN_RESULTS[key] !== 'new') return 0;
	if (result === self || result === args[0] || result == null) return 0;
	if (typeof result === 'string') {
		return SUBSTRINGS.has(key) ? substring_bytes(result.length) : string_bytes(result.length);
	}
	if (typeof result !== 'object') return 0;
	switch (key) {
		case 'JSON.parse':
		case 'structuredClone':
			return graph_bytes(result);
		case 'Object.fromEntries':
			return object_bytes(object_keys(result).length);
	}
	if (!is_array(result)) return 0;
	const list = result as unknown[];
	let bytes = array_bytes(list.length);
	switch (key) {
		case 'String.prototype.split':
			for (let i = 0; i < list.length; i++) bytes += substring_bytes(len(list[i]));
			break;
		case 'RegExp.prototype.exec':
		case 'String.prototype.match': {
			// a match (exec, match without /g) or the list of whole matches (match with /g)
			const is_match = typeof (result as { index?: unknown }).index === 'number';
			if (is_match) bytes += match_bytes(list.length) - array_bytes(list.length);
			for (let i = 0; i < list.length; i++)
				if (typeof list[i] === 'string') bytes += substring_bytes((list[i] as string).length);
			break;
		}
		case 'Object.entries':
			bytes += list.length * array_bytes(2);
			break;
	}
	return bytes;
}

/** What drives each built-in's work. Anything priced but not listed is sized by `this.length`. */
const SIZES: Record<string, Size> = {
	'Array.prototype.slice': result_len,
	'Array.prototype.splice': splice_len,
	'Array.prototype.shift': shift_len,
	'Array.prototype.unshift': unshift_len,
	'Array.prototype.copyWithin': copy_within_len,
	'Array.prototype.fill': fill_len,
	'Array.prototype.flat': result_len,
	'Array.prototype.concat': result_len,
	'Array.prototype.join': join_len,
	'Array.from': result_len,
	'String.prototype.slice': result_len,
	'String.prototype.substring': result_len,
	'String.prototype.repeat': result_len,
	'String.prototype.padStart': result_len,
	'String.prototype.padEnd': result_len,
	'String.prototype.indexOf': string_search_len,
	'String.prototype.includes': string_search_len,
	'Array.prototype.indexOf': array_search_len,
	'Array.prototype.includes': array_search_len,
	'String.prototype.startsWith': arg0_len,
	'String.prototype.endsWith': arg0_len,
	'RegExp.prototype.exec': regex_search_len,
	'RegExp.prototype.test': regex_search_len,
	'JSON.stringify': result_len,
	'JSON.parse': arg0_len,
	structuredClone: (_self, args) => graph_size(args[0]),
	'Object.keys': keys_len,
	'Object.values': keys_len,
	'Object.entries': keys_len,
	'Object.assign': assign_len,
	'Object.fromEntries': result_keys,
	'Map.prototype.get': constant,
	'Map.prototype.set': constant,
	'Map.prototype.has': constant,
	'Map.prototype.delete': constant,
	'Set.prototype.add': constant,
	'Set.prototype.has': constant,
	'Set.prototype.delete': constant,
	URL: url_len,
	'node:crypto.createHmac': hmac_key_made,
	'node:crypto.createHash': constant,
	'node:crypto.Hmac.prototype.update': arg0_len,
	'node:crypto.Hmac.prototype.digest': constant,
	'node:crypto.Hash.prototype.update': arg0_len,
	'node:crypto.Hash.prototype.digest': constant,
	'node:crypto.hash': arg1_len,
	'node:crypto.timingSafeEqual': arg0_len,
	'node:crypto.randomBytes': arg0_count,
	'node:crypto.randomUUID': constant,
	'Crypto.prototype.getRandomValues': arg0_len,
	'Crypto.prototype.randomUUID': constant
};

// Originals for counting what a call did that its result does not show (how many matches).
const string_match = String.prototype.match;
const regexp_exec = RegExp.prototype.exec;

/** Occurrences of `needle` in `s` that a `replaceAll` replaces (an empty needle: every gap). */
function occurrences(s: string, needle: string): number {
	if (needle.length === 0) return s.length + 1;
	let n = 0;
	for (let at = 0; ; at += needle.length) {
		at = reflect_apply(string_index_of, s, [needle, at]) as number;
		if (at < 0) return n;
		n++;
	}
}

/**
 * The matches a `replace` (`all`: `replaceAll`) replaced. A global regex is matched again (its
 * `lastIndex` kept as the call left it); a plain regex or a string matches at most once.
 */
function replaced(self: unknown, args: unknown[], result: unknown, all: boolean): number {
	const s = String(self);
	const p = args[0];
	if (p instanceof RegExp) {
		const last = p.lastIndex;
		try {
			if (p.global) {
				const m = reflect_apply(string_match, s, [p]) as unknown[] | null;
				return m === null ? 0 : m.length;
			}
			if (p.sticky) return result !== s ? 1 : 0;
			return reflect_apply(regexp_exec, p, [s]) === null ? 0 : 1;
		} finally {
			p.lastIndex = last;
		}
	}
	const needle = String(p);
	if (all) return occurrences(s, needle);
	return (reflect_apply(string_index_of, s, [needle]) as number) >= 0 ? 1 : 0;
}

/** A size term of a call: what else the built-in's work follows, beside n. */
type Term = (self: unknown, args: unknown[], result: unknown) => number;

/** Elements of an array a `join` turns into text: every one that is not a string already. */
const converted: Term = (self) => {
	if (!is_array(self)) return 0;
	const xs = self as unknown[];
	let n = 0;
	for (let i = 0; i < xs.length; i++) if (typeof xs[i] !== 'string') n++;
	return n;
};

const replace_matches: Term = (self, args, result) => replaced(self, args, result, false);
const replace_all_matches: Term = (self, args, result) => replaced(self, args, result, true);

/**
 * The size terms of each built-in (prices.ts SIZE_TERMS). They are kept in the units of every call,
 * priced or not: a price can then start using one and still recount exactly, and the audit can
 * test one a price leaves out. What a call costs follows them as well as n: a `split` of 16,384
 * characters takes 0.4 µs into 5 parts and 83 µs into 8,193; a `replace` with a callback calls
 * the code once per match; `Array.from(xs, f)` calls f per element.
 */
const SIZE_OF_TERMS: Record<string, Partial<Record<SizeTerm, Term>>> = {
	'String.prototype.split': { parts: result_len },
	'String.prototype.replace': {
		matches: replace_matches,
		callbacks: (self, args, result) =>
			typeof args[1] === 'function' ? replace_matches(self, args, result) : 0
	},
	'String.prototype.replaceAll': {
		matches: replace_all_matches,
		callbacks: (self, args, result) =>
			typeof args[1] === 'function' ? replace_all_matches(self, args, result) : 0
	},
	// the list of whole matches of a global regex (a match without /g is sized by n, like exec)
	'String.prototype.match': {
		matches: (_self, _args, result) =>
			is_array(result) && typeof (result as { index?: unknown }).index !== 'number'
				? (result as unknown[]).length
				: 0
	},
	// a number costs ~20 ns to turn into text, a string element ~3 (and its characters are in n)
	'Array.prototype.join': { items: converted },
	'Array.from': {
		callbacks: (_self, args, result) => (typeof args[1] === 'function' ? len(result) : 0)
	},
	'JSON.parse': { values: (_self, _args, result) => graph_size(result) },
	'JSON.stringify': { values: (_self, args) => graph_size(args[0]) },
	// one list of keys each, as long as the object's
	'Object.keys': { wide_keys: (_self, _args, result) => wide(len(result)) },
	'Object.values': { wide_keys: (_self, _args, result) => wide(len(result)) },
	'Object.entries': { wide_keys: (_self, _args, result) => wide(len(result)) },
	'Object.assign': {
		wide_keys: (_self, args) => {
			let n = 0;
			for (let i = 1; i < args.length; i++)
				if (args[i] != null) n += wide(object_keys(args[i] as object).length);
			return n;
		}
	}
};

/** The keys of an object of `n` past the ones V8 keeps out of dictionary mode. */
function wide(n: number): number {
	return n > WIDE_OBJECT_KEYS ? n - WIDE_OBJECT_KEYS : 0;
}

/** The size term functions of a built-in, aligned with SIZE_TERMS (null: it has none). */
function terms_of(key: string): Array<Term | null> | null {
	const t = SIZE_OF_TERMS[key];
	return t ? SIZE_TERMS.map((name) => t[name] ?? null) : null;
}

/** A call's size terms, aligned with SIZE_TERMS (null: the built-in has none). */
export function builtin_terms(
	key: string,
	self: unknown,
	args: unknown[],
	result: unknown
): number[] | null {
	const t = terms_of(key);
	return t ? t.map((f) => (f ? f(self, args, result) : 0)) : null;
}

/** Built-ins whose size depends on state the call changes: read before the call. */
const STARTS: Record<string, Start> = {
	'RegExp.prototype.exec': regex_start,
	'RegExp.prototype.test': regex_start,
	'Array.prototype.splice': length_before,
	'Array.prototype.shift': length_before,
	'Array.prototype.unshift': length_before
};

/**
 * What a priced built-in's START reads before the call (0 when it has none): run it on the
 * receiver and arguments before the call, and pass it to builtin_size after.
 */
export function builtin_start(key: string, self: unknown, args: unknown[]): number {
	const start = STARTS[key];
	return start === undefined ? 0 : start(self, args);
}

/**
 * The size a priced built-in is charged for (what calibration fits its curve against). `from` is
 * what its START read before the call (a regex's `lastIndex`); 0 when it has none.
 */
export function builtin_size(
	key: string,
	self: unknown,
	args: unknown[],
	result: unknown,
	from = 0
): number {
	return (SIZES[key] ?? this_len)(self, args, result, from);
}

type Frames = Array<{ getFileName(): string | null | undefined }>;
const capture_stack = (Error as { captureStackTrace?: (o: object, f: Function) => void })
	.captureStackTrace;
const frames_of = (_e: Error, frames: Frames): Frames => frames;

/**
 * The script that called `fn` (the URL of an ES module), from V8's structured stack. Only for the
 * call sites whose receiver the transform cannot capture (`site_any`): it costs a stack capture.
 */
function caller_url(fn: Function): string | null {
	if (!capture_stack) return null;
	const E = Error as unknown as { prepareStackTrace?: unknown; stackTraceLimit: number };
	const prepare = E.prepareStackTrace;
	const limit = E.stackTraceLimit;
	E.prepareStackTrace = frames_of;
	E.stackTraceLimit = 1;
	try {
		const holder: { stack?: Frames } = {};
		capture_stack(holder, fn);
		const frames = holder.stack;
		return frames && frames.length > 0 ? (frames[0].getFileName() ?? null) : null;
	} finally {
		E.prepareStackTrace = prepare;
		E.stackTraceLimit = limit;
	}
}

interface Installed {
	owner: Record<string, unknown>;
	prop: string;
	desc: PropertyDescriptor;
}

/**
 * The object a key's last part is a property of: from `globalThis`, or from a Node module's
 * exports when the key starts with one (`node:crypto.createHmac`; `node:crypto.Hmac.prototype.update`).
 */
function resolve_owner(key: string): { owner: Record<string, unknown>; prop: string } | null {
	const parts = key.split('.');
	let owner: unknown = globalThis;
	let i = 0;
	if (parts[0].startsWith('node:')) {
		owner = node_module(parts[0]);
		i = 1;
	}
	for (; i < parts.length - 1; i++) {
		if (owner == null) return null;
		owner = (owner as Record<string, unknown>)[parts[i]];
	}
	if (owner == null || (typeof owner !== 'object' && typeof owner !== 'function')) return null;
	return { owner: owner as Record<string, unknown>, prop: parts[parts.length - 1] };
}

function make_wrapper(
	rt: Runtime,
	orig: (...args: unknown[]) => unknown,
	key: string,
	name_id: number,
	key_id: number,
	price: BuiltinPrice,
	size: Size,
	start: Start | null,
	terms: Array<Term | null> | null
): (...args: unknown[]) => unknown {
	// One call's size terms (the runtime adds them up before the next call can start).
	const sizes = terms === null ? null : new Float64Array(terms.length);
	const construct = price.construct === true;
	// (a constructor's wrapper constructs what the original does: `new.target` is the original
	// when the wrapper itself is new'd, a subclass's own otherwise)
	const run = (self: unknown, args: unknown[], target: Function | undefined): unknown =>
		target === undefined
			? reflect_apply(orig, self, args)
			: reflect_construct(orig, args, target === wrapper ? orig : target);
	const wrapper = function (this: unknown, ...args: unknown[]): unknown {
		const target = construct ? new.target : undefined;
		const d = rt.depth;
		const site = rt.site;
		rt.site = -1;
		// Charged only when counted code called this built-in at the site it announced, on the
		// receiver it announced: never for calls uncounted code makes (see Runtime.rcv).
		if (site < 0 || d === 0 || rt.bdepth === d || rt.bsite_name[site] !== name_id)
			return run(this, args, target);
		const rx = rt.rx;
		const prev = rt.bdepth;
		rt.bdepth = d;
		try {
			if (rx === ANY_RECEIVER ? caller_url(wrapper) !== rt.rx_url : this !== rx && rx !== wrapper)
				return run(this, args, target);
			const from = start === null ? 0 : start(this, args);
			const result = run(this, args, target);
			// Sizing and charging run with the guard still up: nothing they touch is charged again.
			const n = size(this, args, result, from);
			const bytes = result_bytes(key, this, args, result);
			if (terms !== null && sizes !== null) {
				for (let i = 0; i < terms.length; i++) {
					const f = terms[i];
					sizes[i] = f === null ? 0 : f(this, args, result);
				}
			}
			rt.charge(site, builtin_cost(price, n, sizes), key_id, n, bytes, sizes);
			return result;
		} finally {
			rt.bdepth = prev;
		}
	};
	Object.defineProperty(wrapper, 'name', { value: orig.name });
	Object.defineProperty(wrapper, 'length', { value: orig.length });
	if (construct) {
		// `x instanceof URL` and `URL.canParse` read through the wrapper as through the original
		Object.defineProperty(wrapper, 'prototype', { value: orig.prototype });
		Object.setPrototypeOf(wrapper, orig);
	}
	return wrapper;
}

export class Builtins {
	#rt: Runtime;
	#installed: Installed[] = [];
	#wrappers: Array<{ owner: Record<string, unknown>; prop: string; desc: PropertyDescriptor }> = [];

	constructor(rt: Runtime) {
		this.#rt = rt;
		for (const [key, price] of Object.entries(rt.prices.builtins)) {
			const at = resolve_owner(key);
			if (!at) continue;
			const desc = Object.getOwnPropertyDescriptor(at.owner, at.prop);
			if (!desc || typeof desc.value !== 'function') continue;
			const name_id = rt.name_ids.get(builtin_call_name(key));
			if (name_id === undefined) continue;
			const key_id = rt.bkeys.indexOf(key);
			const wrapper = make_wrapper(
				rt,
				desc.value,
				key,
				name_id,
				key_id,
				price,
				SIZES[key] ?? this_len,
				STARTS[key] ?? null,
				terms_of(key)
			);
			this.#installed.push({ owner: at.owner, prop: at.prop, desc });
			this.#wrappers.push({ owner: at.owner, prop: at.prop, desc: { ...desc, value: wrapper } });
		}
	}

	get runtime(): Runtime {
		return this.#rt;
	}

	install(): void {
		for (const w of this.#wrappers) Object.defineProperty(w.owner, w.prop, w.desc);
		sync_builtin_exports?.();
	}

	uninstall(): void {
		for (const o of this.#installed) Object.defineProperty(o.owner, o.prop, o.desc);
		sync_builtin_exports?.();
	}
}
