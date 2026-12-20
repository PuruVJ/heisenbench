import { relative, sep } from 'node:path';
import { canonical_path } from '../canonical.ts';
import { one_line } from '../report.ts';
import type { CaseReport, Report } from '../report.ts';
import { with_measured } from '../calibrate/estimate.ts';
import { run_child } from './spawn.ts';
import type { CaseResult } from './child.ts';
import type { TimeOptions, TimeStats } from './time.ts';
import type { BytesOptions, BytesResult } from './alloc.ts';
import type { LeakOptions, LeakResult } from './leak.ts';
import { compare_bytes, unknown_bytes } from './elision.ts';
import { build_for, type BuildSettings } from '../transform/env.ts';

/*
 * The plain-build layers over a counted report: each layer runs its own child (spawn.ts) over the
 * same bench files and root, and what it finds goes into each case's `measure`.
 */

export type Layer = 'time' | 'bytes' | 'leaks';
export const LAYERS: Layer[] = ['time', 'bytes', 'leaks'];

export interface MeasureOptions {
	root: string;
	files: string[];
	filter?: string | null;
	layers: Layer[];
	time?: TimeOptions;
	bytes?: BytesOptions;
	leaks?: LeakOptions;
	log?: (line: string) => void;
}

function rel_files(root: string, files: string[]): string[] {
	return files.map((f) => relative(root, canonical_path(f)).split(sep).join('/'));
}

/**
 * One layer's results by case. A child that crashed or ran out of time fails the layer for every
 * case of the report (the error is in each case's `measure.errors`), and the next layer still runs.
 */
async function layer<T>(
	kind: Layer,
	o: MeasureOptions,
	options: object | undefined,
	report: Report,
	build: BuildSettings
): Promise<Map<string, CaseResult<T>>> {
	const root = canonical_path(o.root);
	try {
		const res = await run_child<Array<CaseResult<T>>>(
			{
				kind,
				roots: [root],
				files: [rel_files(root, o.files)],
				filter: o.filter ?? null,
				options: options ?? {}
			},
			{ build }
		);
		return new Map(res.map((c) => [`${c.file} > ${c.name}`, c]));
	} catch (e) {
		const msg = one_line(e);
		o.log?.(`FAILED   ${kind}: ${msg}`);
		for (const c of report.cases) if (!c.error) fail(c, kind, msg);
		return new Map();
	}
}

function fail(c: CaseReport, layer: Layer, error: string): void {
	c.measure = { ...c.measure, errors: { ...c.measure?.errors, [layer]: error } };
}

/** The layer ran but cannot give this case a result: why, in `measure.notes` (not a failure). */
function note(c: CaseReport, layer: Layer, why: string): void {
	c.measure = { ...c.measure, notes: { ...c.measure?.notes, [layer]: why } };
}

/** Run the plain-build layers and add what they found to the report's cases (in place). */
export async function measure_layers(report: Report, o: MeasureOptions): Promise<Report> {
	// one config per run, found from the root wherever this process runs, read once: every layer
	// child gets the same (transform/env.ts)
	const build = build_for(canonical_path(o.root));
	const key = (c: CaseReport) => `${c.file} > ${c.name}`;
	if (o.layers.includes('time')) {
		const r = await layer<TimeStats>('time', o, o.time, report, build);
		for (const c of report.cases) {
			const t = r.get(key(c));
			if (!t) continue;
			if (!t.result) {
				fail(c, 'time', t.error ?? 'failed');
				continue;
			}
			const est = c.measure?.estimate;
			c.measure = {
				...c.measure,
				time: t.result,
				estimate: est ? with_measured(est, t.result.mean_ns) : est
			};
			o.log?.(`time    ${c.name}  p50 ${Math.round(t.result.p50_ns)} ns`);
		}
	}
	if (o.layers.includes('bytes')) {
		const r = await layer<BytesResult>('bytes', o, o.bytes, report, build);
		for (const c of report.cases) {
			const b = r.get(key(c));
			if (!b) continue;
			if (!b.result) {
				fail(c, 'bytes', b.error ?? 'failed');
				continue;
			}
			const unknown = unknown_bytes(c, b.result);
			if (unknown) {
				note(c, 'bytes', unknown);
				o.log?.(`bytes   ${c.name}  unknown (${unknown})`);
				continue;
			}
			const m = compare_bytes(c, b.result);
			c.measure = { ...c.measure, bytes: m };
			const elided = m.functions.filter((f) => f.elided).length;
			o.log?.(
				`bytes   ${c.name}  estimated ${m.estimated} B, real ${m.real} B${elided ? `, ${elided} elided` : ''}`
			);
		}
	}
	if (o.layers.includes('leaks')) {
		const r = await layer<LeakResult>('leaks', o, o.leaks, report, build);
		for (const c of report.cases) {
			const l = r.get(key(c));
			if (!l) continue;
			if (l.note) {
				note(c, 'leaks', l.note);
				o.log?.(`leaks   ${c.name}  unknown (${l.note})`);
				continue;
			}
			if (!l.result) {
				fail(c, 'leaks', l.error ?? 'failed');
				continue;
			}
			c.measure = { ...c.measure, leak: l.result };
			const v = l.result;
			const verdict = v.leaked
				? 'LEAKS'
				: !v.grows
					? 'ok'
					: v.source
						? 'ok (grows, but few objects stay held)'
						: 'ok (grows, but no source variable holds it)';
			const held =
				v.leaked && v.source
					? `, held by ${v.source.variable} in ${v.source.module}${v.source.package ? ` (${v.source.path.join(' > ')})` : ''}`
					: '';
			o.log?.(
				`leaks   ${c.name}  ${verdict}  ${v.bytes_per_call} B/call (floor ${v.threshold})${held}`
			);
		}
	}
	return report;
}

export function parse_layers(flag: string | undefined): Layer[] {
	if (!flag) return [];
	if (flag === 'all') return [...LAYERS];
	const out = flag.split(',') as Layer[];
	for (const l of out) if (!LAYERS.includes(l)) throw new Error(`heisenbench: unknown layer ${l}`);
	return out;
}
