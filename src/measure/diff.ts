import { load_prices } from '../prices.ts';
import type { CaseReport, Report } from '../report.ts';
import type { CaseRef, DiffResult } from '../diff/index.ts';
import { case_key, pair_cases } from '../cases.ts';
import { load_weights, units_ns } from '../calibrate/weights.ts';
import type { LeakResult } from './leak.ts';
import { change_range, usable } from '../ranges/apply.ts';
import { load_ranges } from '../ranges/model.ts';
import type { RangesModel } from '../ranges/model.ts';
import type { RangeValue } from '../ranges/text.ts';

/*
 * What the plain-build layers change in a PR vs base diff:
 *
 * - Elided allocations: a finding that adds allocations in a function whose REAL bytes did not
 *   grow with them (the engine elides the new object) is marked `elided`. It stays in the result,
 *   but it is not a memory regression and the comment lists it apart.
 * - Leaks: a case that leaks on the PR and not on the base.
 * - Time-led cases: the steps -> ns estimate does not hold for them; read the time layer.
 * - Unknown results: a PR case a layer could not measure (its `measure.notes`), shown as unknown.
 * - Estimated ns per changed function, from the weights (next to the step delta), and the range
 *   model's estimate with its 10-90% range (ranges/).
 */

export interface LeakFinding {
	case: string;
	/** The case's bench file. */
	file: string;
	pr: LeakResult;
	/** The base leaked too (the leak is not new). */
	base_leaked: boolean;
}

export interface MeasureDiff {
	leaks: LeakFinding[];
	/** Names only; `time_led_cases` says which bench file each is in. */
	time_led: string[];
	time_led_cases: CaseRef[];
	/**
	 * Estimated ns delta per changed function: `file > case > function id` -> ns, where `file` is
	 * the change's bench file (FunctionChange `file`).
	 */
	ns: Record<string, number>;
	weights_version: number | null;
	/** The range model's estimate of the same changes, with its 10-90% range, keyed as `ns`. */
	ranges?: Record<string, RangeValue>;
	ranges_version?: number;
	/**
	 * PR cases whose result a layer could not give (the case's `measure.notes`), by case and layer:
	 * unknown, never a measured 0, an elided allocation or "no leak". Absent when there are none.
	 */
	notes?: Array<{ case: string; file: string; layer: string; note: string }>;
}

/** Real bytes grew by less than this share of the estimated growth: the engine elided it. */
const ELIDED_SHARE = 0.25;
/** Sampling noise allowance on real bytes per call. */
const REAL_NOISE = 16;

function real_bytes(c: CaseReport | undefined, id: string): number | null {
	const m = c?.measure?.bytes;
	if (!m) return null;
	return m.functions.find((f) => f.id === id)?.real ?? 0;
}

/** The key of a changed function in `ns` and `ranges`. */
export function change_key(ch: {
	file: string;
	case: string;
	module: string;
	function: string;
}): string {
	return `${ch.file} > ${ch.case} > ${ch.module} > ${ch.function}`;
}

/**
 * `pairs`: the cases of the two reports as the diff paired them (cases.ts `pair_cases`); each PR
 * case reads its base side from its own pair, never from another file's case of the same name.
 */
export function measure_diff(
	d: DiffResult,
	base: Report,
	pr: Report,
	ranges?: RangesModel | null,
	pairs: Array<[CaseReport, CaseReport]> = pair_cases(base.cases, pr.cases).pairs
): MeasureDiff {
	const pr_cases = new Map(pr.cases.map((c) => [case_key(c), c]));
	const base_of = new Map(pairs.map(([b, p]) => [case_key(p), b]));
	for (const ch of d.changes) {
		if (ch.delta.bytes <= 0 || ch.findings.length === 0) continue;
		const id = `${ch.module} > ${ch.function}`;
		const key = case_key({ file: ch.file, name: ch.case });
		const pr_real = real_bytes(pr_cases.get(key), id);
		if (pr_real === null) continue;
		const base_case = base_of.get(key);
		// the base's real bytes are unknown: there is nothing to tell an elided allocation from
		if (base_case?.measure?.notes?.bytes !== undefined) continue;
		const base_id = ch.base ? ch.base.id : id;
		const base_real = real_bytes(base_case, base_id) ?? 0;
		const real_delta = pr_real - base_real;
		if (real_delta >= ch.delta.bytes * ELIDED_SHARE + REAL_NOISE) continue;
		for (const f of ch.findings) if (f.delta.allocations > 0 || f.delta.bytes > 0) f.elided = true;
	}
	const leaks: LeakFinding[] = [];
	const time_led: string[] = [];
	const time_led_cases: CaseRef[] = [];
	const notes: NonNullable<MeasureDiff['notes']> = [];
	for (const c of pr.cases) {
		for (const [layer, note] of Object.entries(c.measure?.notes ?? {}))
			notes.push({ case: c.name, file: c.file, layer, note });
		const l = c.measure?.leak;
		if (l?.leaked) {
			const b = base_of.get(case_key(c))?.measure?.leak;
			leaks.push({ case: c.name, file: c.file, pr: l, base_leaked: b?.leaked ?? false });
		}
		if (c.measure?.estimate?.time_led) {
			time_led.push(c.name);
			time_led_cases.push({ file: c.file, name: c.name });
		}
	}
	const w = load_weights();
	const ns: Record<string, number> = {};
	const { prices, hash } = load_prices();
	if (w) {
		for (const ch of d.changes) {
			const a = ch.pr?.units ? units_ns(ch.pr.units, w, prices) : 0;
			const b = ch.base?.units ? units_ns(ch.base.units, w, prices) : 0;
			if (a !== b) ns[change_key(ch)] = Math.round((a - b) * 10) / 10;
		}
	}
	// the range model's estimate of the same changes, next to the weights' (ranges/)
	const m = ranges === undefined ? load_ranges() : ranges;
	const out: MeasureDiff = {
		leaks,
		time_led,
		time_led_cases,
		ns,
		weights_version: w?.version ?? null
	};
	if (notes.length > 0) out.notes = notes;
	if (usable(m, hash)) {
		const r: Record<string, RangeValue> = {};
		for (const ch of d.changes) {
			if (!ch.pr?.units && !ch.base?.units) continue;
			const v = change_range(m, ch.base?.units, ch.pr?.units, prices);
			if (v) r[change_key(ch)] = v;
		}
		out.ranges = r;
		out.ranges_version = m.version;
	}
	return out;
}
