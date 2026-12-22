import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	analyze_audit,
	audit_case,
	drifts,
	EXPLAINED,
	fit_engine,
	fit_relative,
	kind_of,
	kind_steps
} from '../src/audit/fit.ts';
import type { AuditInput } from '../src/audit/fit.ts';
import { render_audit } from '../src/audit/markdown.ts';
import { load_prices, n_log_n } from '../src/prices.ts';
import type { Units } from '../src/units.ts';

/*
 * The price audit's detection rule on synthetic data: units at 1x / 10x / 100x, and times made
 * from them with a chosen cost per kind and multiplicative noise. A planted mispriced kind must be
 * found (and only it); noise alone, a cost per call that steps do not see, and an engine that gets
 * a little slower per step as the input grows must find nothing.
 */

const prices = load_prices();
const SIZES = [1, 10, 100];

/** A small seeded generator (sfc32), so every run of the test sees the same noise. */
function rng(seed: number): () => number {
	let a = 0x9e3779b9;
	let b = 0x243f6a88;
	let c = 0xb7e15162;
	let d = seed >>> 0;
	return () => {
		a >>>= 0;
		b >>>= 0;
		c >>>= 0;
		d >>>= 0;
		const t = (((a + b) | 0) + d) | 0;
		d = (d + 1) | 0;
		a = b ^ (b >>> 9);
		b = (c + (c << 3)) | 0;
		c = (c << 21) | (c >>> 11);
		c = (c + t) | 0;
		return (t >>> 0) / 4294967296;
	};
}

/** Normal noise as a factor: exp(N(0, sigma)). */
function noise(r: () => number, sigma: number): number {
	const u = Math.max(r(), 1e-12);
	const v = r();
	return Math.exp(sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v));
}

/** Linear op work per size: `per` of each op kind times the size. */
function ops(k: number, per: Record<string, number>): Units {
	const u: Units = {};
	for (const [op, n] of Object.entries(per)) u[op] = n * k;
	return u;
}

interface Plant {
	units: (k: number) => Units;
	/** True ns of one size's units (what the engine does). */
	ns: (u: Units, k: number) => number;
}

function input(name: string, p: Plant, seed: number, sigma = 0.03, rounds = 5): AuditInput {
	const r = rng(seed);
	const units = SIZES.map((k) => p.units(k));
	return {
		file: 'synthetic.bench.ts',
		name,
		sizes: SIZES,
		units,
		rounds: Array.from({ length: rounds }, () =>
			SIZES.map((k, i) => p.ns(units[i], k) * noise(r, sigma))
		)
	};
}

/** ns of the units when every price is right: 0.1 ns per step, whatever the kind. */
const fair = (u: Units): number =>
	0.1 * [...kind_steps(u, prices.prices).values()].reduce((s, v) => s + v, 0);

const OPS = { call: 2000, prop_read: 6000, compare: 3000, assign: 2500, branch: 1500 };

test('audit: the kind of a unit key', () => {
	assert.equal(kind_of('call'), 'call');
	assert.equal(kind_of('dyn.string_char'), 'dyn.string_char');
	assert.equal(kind_of('bi.Array.prototype.sort.nlogn'), 'bi.Array.prototype.sort');
	assert.equal(kind_of('bi.JSON.parse.calls'), 'bi.JSON.parse');
});

test('audit: a kind is tested only when it grows apart from the rest', () => {
	assert.equal(drifts([10, 100, 1000], [110, 1100, 11000]), false);
	assert.equal(drifts([10, 1000, 100000], [110, 2000, 110000]), true);
	// the rest grows faster than the kind: also apart
	assert.equal(drifts([500, 600, 700], [600, 1600, 10700]), true);
	// the kind is all of the case: nothing to compare it with
	assert.equal(drifts([10, 100, 1000], [10, 100, 1000]), false);
});

// Joins charged per character of the whole result: the characters grow n^2, the engine's work n.
const old_joins: Plant = {
	units: (k) => ({ ...ops(k, OPS), 'dyn.string_char': 40_000 * k * k * 50 }),
	// the engine: the ops cost what their steps say, the characters nothing (cons strings)
	ns: (u) => fair({ ...u, 'dyn.string_char': 0 })
};

test('audit: a planted mispriced kind is found, with how far off it is', () => {
	const c = audit_case(input('page: built with +=', old_joins, 1), prices.prices);
	assert.ok(c.suspect, `no suspect (misfit ${c.misfit})`);
	assert.equal(c.suspect.kind, 'dyn.string_char');
	assert.ok(c.suspect.factor < 0.01, `factor ${c.suspect.factor}`);
	assert.ok(Math.abs(c.suspect.kind_exponent - 2) < 0.05);
	assert.equal(c.suspect.kind_class, 'quadratic');
	assert.equal(c.time_class, 'linear');
	const a = analyze_audit([input('page: built with +=', old_joins, 1)], {
		sizes: SIZES,
		rounds: 5,
		prices
	});
	assert.equal(a.findings.length, 1);
	const f = a.findings[0];
	assert.equal(f.kind, 'dyn.string_char');
	assert.equal(f.direction, 'over');
	assert.match(f.text, /^price suspect: dyn\.string_char: steps grow quadratic in page: built/);
	assert.match(f.text, /time grows linear/);
	assert.match(f.text, /charges work the engine does not do/);
	assert.match(render_audit(a, { quiet: true }), /price suspect: `dyn\.string_char`/);
});

/** `i` with one round's size timed `by` times slow, as a burst of other work on a shared runner does. */
function bent(i: AuditInput, round: number, size: number, by: number): AuditInput {
	return {
		...i,
		rounds: i.rounds.map((r, j) => (j === round ? r.map((v, s) => (s === size ? v * by : v)) : r))
	};
}

test('audit: a round a burst of other work bent abstains, the others still decide', () => {
	// What failed on a busy 2-vCPU CI runner: one round's 10x timed 1.9x slow. No model explains
	// that round, and it used to veto the finding every other round agreed on.
	const i = bent(input('page: built with +=', old_joins, 1, 0.03, 3), 0, 1, 1.9);
	const c = audit_case(i, prices.prices);
	assert.equal(c.suspect?.kind, 'dyn.string_char');
	// Two rounds out of three bent so far that no model explains them leave one vote: not enough
	// for a finding.
	const two = bent(bent(input('page: built with +=', old_joins, 1, 0.03, 3), 0, 1, 3), 1, 1, 3);
	assert.equal(audit_case(two, prices.prices).suspect, null);
});

test('audit: a bent round cannot make a finding the others do not', () => {
	// Fair prices, three rounds, every one of them bent at a different size: nothing to find.
	const fair_case: Plant = { units: (k) => ops(k, OPS), ns: (u) => fair(u) };
	let i = input('fair: three bent rounds', fair_case, 3, 0.03, 3);
	for (let r = 0; r < 3; r++) i = bent(i, r, r, 1.9);
	assert.equal(audit_case(i, prices.prices).suspect, null);
});

/** Steps of each size of an input, as the audit prices them. */
function steps_of(i: AuditInput): number[] {
	return i.units.map((u) => [...kind_steps(u, prices.prices).values()].reduce((a, b) => a + b, 0));
}

test('audit: a bent round that only a cost per call explains abstains, the others still decide', () => {
	// One round's 1x timed 5x slow: a cost per call (ns = c + t * steps) then fits that round
	// better than any price, so no price is blamed in it. It used to clear the case.
	const i = bent(input('page: built with +=', old_joins, 1, 0.03, 3), 0, 0, 5);
	const c = audit_case(i, prices.prices);
	assert.equal(c.suspect?.kind, 'dyn.string_char');
});

test('audit: a bent round that only a slower engine explains abstains, the others still decide', () => {
	// One round's time grows as steps^1.2: the engine model fits it, no price does.
	const i = input('page: built with +=', old_joins, 1, 0.03, 3);
	const steps = steps_of(i);
	const r0 = steps.map((s) => i.rounds[0][0] * (s / steps[0]) ** 1.2);
	const c = audit_case({ ...i, rounds: [r0, i.rounds[1], i.rounds[2]] }, prices.prices);
	assert.equal(c.suspect?.kind, 'dyn.string_char');
});

test('audit: the CLI answer key run that failed on a busy runner now finds the join price', () => {
	// test/audit-key.test.ts's page under the old join prices: its counted units, and the rounds
	// of two runs beside 24 busy processes on 16 Linux cores that found nothing (#69). In each, one
	// round has 1x about 3x slow, and a cost per call explains that round.
	const units: Units[] = [1, 10, 100].map((k) => ({
		alloc: 80 * k + 1,
		assign: 40 * k + 2,
		concat: 40 * k + 1,
		'dyn.string_char': [99540, 9006000, 905388600][Math.log10(k)],
		iter_init: 1,
		iter_step: 40 * k,
		prop_read: 120 * k,
		template: 120 * k
	}));
	const page = (rounds: number[][]): AuditInput => ({
		file: 'lib.bench.ts',
		name: 'render_page: a list page built with +=',
		sizes: SIZES,
		units,
		rounds
	});
	for (const rounds of [
		[
			[3742, 24977, 247001],
			[3326, 25513, 464884],
			[11677, 24761, 251305]
		],
		[
			[4122, 28178, 322974],
			[16461, 33181, 298407],
			[4228, 35065, 287883]
		]
	]) {
		assert.equal(audit_case(page(rounds), prices.prices).suspect?.kind, 'dyn.string_char');
	}
});

test('audit: rounds that only a cost per call explains leave no vote, so no finding', () => {
	// Every round bent the same way: nothing votes, nothing is found.
	let i = input('page: built with +=', old_joins, 1, 0.03, 3);
	for (let r = 0; r < 3; r++) i = bent(i, r, 0, 5);
	assert.equal(audit_case(i, prices.prices).suspect, null);
	// Two of three abstain: one vote is not enough.
	const two = bent(bent(input('page: built with +=', old_joins, 1, 0.03, 3), 0, 0, 5), 1, 0, 5);
	assert.equal(audit_case(two, prices.prices).suspect, null);
});

test('audit: noisy rounds of an engine that slows per step, which it explains case-wide, are not a price', () => {
	// Right prices, time ~ steps^1.082 (inside ENGINE_GROWTH), 9% noise, 3 rounds. One round the
	// engine explains abstains; the two noisy ones each blame the joins on their own. Across the
	// rounds the engine (or a constant) leaves at most EXPLAINED of the steps model's error: that
	// is the engine, not a price.
	const i: AuditInput = {
		file: 'synthetic.bench.ts',
		name: 'engine: slows per step, noisy',
		sizes: SIZES,
		units: SIZES.map((k) => ({
			...ops(k, OPS),
			'dyn.string_char': Math.floor((2031 * k * k) / 20) + 1
		})),
		rounds: [
			[373, 4188, 61744],
			[370, 4841, 66864],
			[387, 3928, 75137]
		]
	};
	const c = audit_case(i, prices.prices);
	assert.equal(c.suspect, null, `blamed ${c.suspect?.kind} ${c.suspect?.factor}x`);
	assert.equal(c.explained_by, 'engine');
});

test('audit: a case the engine explains case-wide by exactly EXPLAINED is not a price', () => {
	// Joins charged 5x what the engine pays for them, and time a little off the steps: three equal
	// rounds blame the joins, and the engine leaves exactly EXPLAINED of the steps model's error.
	// At the line the case is the engine's; just past it, the joins are named.
	const units = SIZES.map((k) => ({ ...ops(k, OPS), 'dyn.string_char': 1200 * k * k }));
	const at = [2156.199650560143, 21669.965056014265, 272046.5056014266];
	const steps = units.map((u) =>
		[...kind_steps(u, prices.prices).values()].reduce((a, b) => a + b, 0)
	);
	const plain = (ns: number[]): number =>
		Math.min(
			fit_relative(
				steps.map((s) => [1, s]),
				ns
			).rss,
			fit_engine(steps, ns).rss
		) /
		fit_relative(
			steps.map((s) => [s]),
			ns
		).rss;
	const page = (ns: number[]): AuditInput => ({
		file: 'synthetic.bench.ts',
		name: 'page: at the line',
		sizes: SIZES,
		units,
		rounds: [ns, ns, ns]
	});
	assert.equal(plain(at), EXPLAINED);
	const c = audit_case(page(at), prices.prices);
	assert.equal(c.suspect, null, `blamed ${c.suspect?.kind} ${c.suspect?.factor}x`);
	assert.equal(c.explained_by, 'engine');
	const past = [at[0], at[1], at[2] * 0.999];
	assert.ok(plain(past) > EXPLAINED);
	assert.equal(audit_case(page(past), prices.prices).suspect?.kind, 'dyn.string_char');
});

test('audit: a case the constant explains in one round and the engine in another says which, not null', () => {
	// Constructed: no real case has been seen to reach this (#83). Joins, three rounds.
	// Round a is round c with its 1x timed 5x slow: only a cost per call explains it, and it
	// abstains. Round b only the engine explains; b and c both blame the joins. Per round, the
	// better of the two leaves at most EXPLAINED in a and b, so the case-wide check drops the
	// finding. But each model on its own leaves more than EXPLAINED in two rounds of three: a
	// verdict read from the two medians apart saw no reason, and the case said nothing.
	const units = SIZES.map((k) => ({ ...ops(k, OPS), 'dyn.string_char': 1200 * k * k }));
	const steps = units.map((u) =>
		[...kind_steps(u, prices.prices).values()].reduce((a, b) => a + b, 0)
	);
	const b = [1477, 14193, 190428];
	const c = [2069, 22392, 205394];
	const a = [c[0] * 5, c[1], c[2]];
	const ratios = (ns: number[]): { constant: number; engine: number } => {
		const rss0 = fit_relative(
			steps.map((s) => [s]),
			ns
		).rss;
		return {
			constant:
				fit_relative(
					steps.map((s) => [1, s]),
					ns
				).rss / rss0,
			engine: fit_engine(steps, ns).rss / rss0
		};
	};
	const [ra, rb, rc] = [a, b, c].map(ratios);
	assert.ok(ra.constant <= EXPLAINED && ra.engine > EXPLAINED, JSON.stringify(ra));
	assert.ok(rb.engine <= EXPLAINED && rb.constant > EXPLAINED, JSON.stringify(rb));
	assert.ok(rc.constant > EXPLAINED && rc.engine > EXPLAINED, JSON.stringify(rc));
	const page = (rounds: number[][]): AuditInput => ({
		file: 'synthetic.bench.ts',
		name: 'page: constant in one round, engine in another',
		sizes: SIZES,
		units,
		rounds
	});
	// Rounds b and c alone agree on the joins: there is a finding to drop.
	assert.equal(audit_case(page([b, c]), prices.prices).suspect?.kind, 'dyn.string_char');
	const got = audit_case(page([a, b, c]), prices.prices);
	assert.equal(got.suspect, null, `blamed ${got.suspect?.kind} ${got.suspect?.factor}x`);
	assert.ok(got.misfit >= 0.15, `misfit ${got.misfit}`);
	assert.equal(got.explained_by, 'engine');
});

/**
 * A case where two kinds grow apart from the rest: joins (n^2) and a sort (n log n), and the
 * times of engines that charge each its price times `joins` and `sort`.
 */
function two_prices(): {
	input: (rounds: number[][]) => AuditInput;
	ns: (j: number, s: number) => number[];
} {
	const units = SIZES.map((k) => {
		const n = 2000 * k;
		return {
			...ops(k, OPS),
			'dyn.string_char': 200_000 * k * k,
			'bi.Array.prototype.sort.calls': 1,
			'bi.Array.prototype.sort.n': n,
			'bi.Array.prototype.sort.nlogn': n_log_n(n)
		};
	});
	return {
		input: (rounds) => ({
			file: 'synthetic.bench.ts',
			name: 'two prices',
			sizes: SIZES,
			units,
			rounds
		}),
		ns: (joins, sort) =>
			units.map((u) => {
				const sorted =
					fair(u) -
					fair(Object.fromEntries(Object.entries(u).filter(([k]) => !k.startsWith('bi.'))));
				return (
					fair({ ...u, 'dyn.string_char': 0 }) -
					sorted +
					joins * fair({ 'dyn.string_char': u['dyn.string_char'] }) +
					sort * sorted
				);
			})
	};
}

test('audit: a round that blames another price still clears the case', () => {
	// Two rounds follow an engine where joins cost nothing, one an engine where the sort costs
	// nothing. Each kind is blamed by its own rounds alone; together the rounds disagree, and no
	// price is named.
	const t = two_prices();
	const no_joins = t.ns(0, 1);
	const no_sort = t.ns(1, 0);
	assert.equal(
		audit_case(t.input([no_joins, no_joins, no_joins]), prices.prices).suspect?.kind,
		'dyn.string_char'
	);
	assert.equal(
		audit_case(t.input([no_sort, no_sort, no_sort]), prices.prices).suspect?.kind,
		'bi.Array.prototype.sort'
	);
	const mixed = audit_case(t.input([no_joins, no_joins, no_sort]), prices.prices);
	assert.equal(mixed.suspect, null);
	assert.equal(mixed.explained_by, null);
});

test('audit: a round that says the prices are right, or near right, still clears the case', () => {
	const t = two_prices();
	const no_joins = t.ns(0, 1);
	// time exactly as the steps say: the steps model fits this round
	assert.equal(audit_case(t.input([no_joins, no_joins, t.ns(1, 1)]), prices.prices).suspect, null);
	// joins cost half their price: the steps miss time, but the joins' price is less than FACTOR off
	const half = t.ns(0.5, 1);
	assert.equal(audit_case(t.input([half, half, half]), prices.prices).suspect, null);
	assert.equal(audit_case(t.input([no_joins, no_joins, half]), prices.prices).suspect, null);
});

test('audit: a planted underpriced built-in is found', () => {
	// each call moves n elements, n grows with the input, and each element takes 0.4 ns more than
	// the price says (about 4x its price)
	const plant: Plant = {
		units: (k) => ({
			...ops(k, OPS),
			'bi.Array.prototype.splice.calls': 20 * k,
			'bi.Array.prototype.splice.n': 20 * k * 400 * k
		}),
		ns: (u, k) => fair(u) + 20 * k * 400 * k * 0.4
	};
	const a = analyze_audit([input('splice: remove from the middle', plant, 2)], {
		sizes: SIZES,
		rounds: 5,
		prices
	});
	assert.deepEqual(
		a.findings.map((f) => [f.kind, f.direction]),
		[['bi.Array.prototype.splice', 'under']]
	);
	assert.match(a.findings[0].text, /misses work the engine does/);
});

/**
 * A random mix of linear, n log n and quadratic work, every price right. With `slows`, the engine
 * gets a little slower per step: time grows as steps^g, g from 1.05 to 1.25 (inside ENGINE_GROWTH).
 */
function mix_plant(r: () => number, slows: boolean): Plant {
	const lin = 500 + Math.floor(r() * 5000);
	const sort = r() < 0.5 ? Math.floor(r() * 300) : 0;
	const quad = r() < 0.3 ? Math.floor(r() * 50) : 0;
	const chars = Math.floor(r() * 2000);
	const g = slows ? 1.05 + r() * 0.2 : 1;
	return {
		units: (k) => {
			const u: Units = {
				...ops(k, { call: lin, prop_read: 3 * lin, compare: lin, assign: lin })
			};
			if (chars) u['dyn.string_char'] = chars * k;
			if (sort) {
				const n = sort * k;
				u['bi.Array.prototype.sort.calls'] = 1;
				u['bi.Array.prototype.sort.n'] = n;
				u['bi.Array.prototype.sort.nlogn'] = n_log_n(n); // the runtime's own rounding, to 1/64
			}
			if (quad) u['bi.Object.keys.calls'] = quad * k;
			if (quad) u['bi.Object.keys.n2'] = quad * k * (quad * k);
			return u;
		},
		ns: slows ? (u) => fair(u) ** g : fair
	};
}

test('audit: noise alone finds nothing (300 synthetic cases, 3% to 10% noise)', () => {
	const r = rng(7);
	const inputs: AuditInput[] = [];
	for (let i = 0; i < 300; i++) {
		const plant = mix_plant(r, false);
		inputs.push(input(`mix ${i}`, plant, 1000 + i, 0.03 + r() * 0.07));
	}
	const a = analyze_audit(inputs, { sizes: SIZES, rounds: 5, prices });
	assert.deepEqual(
		a.findings.map((f) => f.text),
		[]
	);
	assert.equal(render_audit(a, { quiet: true }), '');
	assert.match(render_audit(a), /No price suspect/);
});

test('audit: noise on an engine that slows per step finds nothing (300 synthetic cases)', () => {
	const r = rng(7);
	const inputs: AuditInput[] = [];
	for (let i = 0; i < 300; i++) {
		const plant = mix_plant(r, true);
		inputs.push(input(`mix ${i}`, plant, 2000 + i, 0.03 + r() * 0.07));
	}
	const a = analyze_audit(inputs, { sizes: SIZES, rounds: 5, prices, ranges: null });
	assert.deepEqual(
		a.findings.map((f) => f.text),
		[]
	);
});

test('audit: a cost per call that steps do not see is not a price', () => {
	// an await-heavy case: 40 µs per call whatever the input, then linear work
	const plant: Plant = {
		units: (k) => ({ ...ops(k, OPS), await: 2, 'dyn.string_char': 300 * k }),
		ns: (u) => 40_000 + fair(u)
	};
	const c = audit_case(input('async: a fixed wait, then work', plant, 3), prices.prices);
	assert.equal(c.suspect, null);
});

test('audit: an engine that slows a little per step as the input grows is not a price', () => {
	// caches: time grows as steps^1.15; one kind grows n log n, the rest linear
	const plant: Plant = {
		units: (k) => {
			const n = 2000 * k;
			return {
				...ops(k, OPS),
				'bi.Array.prototype.sort.calls': 1,
				'bi.Array.prototype.sort.n': n,
				'bi.Array.prototype.sort.nlogn': n_log_n(n)
			};
		},
		ns: (u) => 0.1 * fair(u) ** 1.15
	};
	for (let seed = 10; seed < 30; seed++) {
		const c = audit_case(input('sort: then walk', plant, seed), prices.prices);
		assert.equal(c.suspect, null, `seed ${seed}: blamed ${c.suspect?.kind}`);
	}
});
