import { markOf, range } from '../compare/index.ts';
import type { CaseRef, DiffResult } from '../diff/index.ts';
import { diff_case_namer } from '../diff/names.ts';
import { case_namer } from '../cases.ts';
import type { TimeComparison, TimeMetric } from './time.ts';
import { fmt_ns } from './time.ts';
import { cell, code } from '../md.ts';

/**
 * Leaks, elided allocations, time-led cases and unknown results, under the step table. `label`
 * names a case as the rest of the comment does (diff/names.ts).
 */
export function render_measure(
	d: DiffResult,
	label: (c: CaseRef) => string = diff_case_namer(d)
): string[] {
	const m = d.measure;
	if (!m) return [];
	const name = (c: { file: string; case: string }) => code(label({ file: c.file, name: c.case }));
	const lines: string[] = [];
	const fresh = m.leaks.filter((l) => !l.base_leaked);
	if (fresh.length > 0) {
		lines.push('**Leaks** (retained heap grows with every call):', '');
		for (const l of fresh) {
			const r = l.pr.retained;
			const s = l.pr.source;
			// A dependency's cache is named with its package and how the variable holds the objects.
			const dep = s?.package
				? `, inside ${code(s.package)}${(s.path?.length ?? 0) > 1 ? ` through ${code(s.path.join(' → '))}` : ''}`
				: '';
			const where = s
				? ` held by ${code(s.variable)} (${code(`${s.module}:${s.line}`)}, kept growing by ${code(s.function)}${dep})`
				: '';
			lines.push(
				`- ${name(l)}: ${l.pr.bytes_per_call} B per call${r ? `, ${r.per_call} ${r.type} per call` : ''}${where}`
			);
		}
		lines.push('');
	}
	const elided = d.findings.filter((f) => f.elided);
	if (elided.length > 0) {
		lines.push(
			`Allocations the engine elides (estimated, not real bytes; not counted as a regression): ${elided
				.map((f) => code(`${f.module}:${f.line}`))
				.join(', ')}`,
			''
		);
	}
	if (m.notes && m.notes.length > 0) {
		lines.push(
			'**Unknown** (the layer could not place what it sampled, so it gives no result):',
			''
		);
		for (const n of m.notes) lines.push(`- ${name(n)} (${n.layer}): ${cell(n.note)}`);
		lines.push('');
	}
	if (m.time_led_cases.length > 0) {
		lines.push(
			`Time-led (steps do not predict time well here; trust the time layer): ${m.time_led_cases.map((c) => code(label(c))).join(', ')}`,
			''
		);
	}
	return lines;
}

const LABEL: Record<TimeMetric, string> = {
	p50_ns: 'p50',
	p99_ns: 'p99',
	throughput: 'ops/s',
	cpu_ns: 'CPU/op'
};

function fmt_metric(m: TimeMetric, v: number): string {
	return m === 'throughput' ? `${Math.round(v).toLocaleString('en-US')}/s` : fmt_ns(v);
}

/** The time layer's PR vs base table (same job, interleaved, no-overlap rule). */
export function render_time(t: TimeComparison): string {
	const lines: string[] = ['#### Time (plain build, PR and base taking turns)', ''];
	if (t.cases.length === 0) {
		lines.push('No case timed.', '');
		return lines.join('\n');
	}
	const metrics: TimeMetric[] = ['p50_ns', 'p99_ns', 'throughput', 'cpu_ns'];
	const label = case_namer([...t.cases, ...t.missing_cases.base, ...t.missing_cases.pr]);
	const moved = t.cases.filter((c) =>
		metrics.some((m) => c.verdicts[m].regressed || c.verdicts[m].improved)
	).length;
	// Nothing beyond noise: one line, and the table for whoever wants the numbers.
	if (moved === 0) {
		lines.push(
			`No case got slower or faster beyond noise (${t.cases.length} case${t.cases.length === 1 ? '' : 's'}, ${t.repeats} turns each).`,
			'',
			'<details><summary>Times</summary>',
			''
		);
	}
	lines.push(
		`| Case | ${metrics.map((m) => LABEL[m]).join(' | ')} |`,
		`| --- | ${metrics.map(() => '---').join(' | ')} |`
	);
	for (const c of t.cases) {
		const cells = metrics.map((m) => {
			const v = c.verdicts[m];
			// Too little CPU for process.cpuUsage to read on some turn: no number at all.
			if (m === 'cpu_ns' && [...c.base, ...c.pr].some((s) => s.cpu_ns === null))
				return '· below resolution';
			const f = (n: number) => fmt_metric(m, n);
			const samples = (xs: number[] | undefined) => (xs && xs.length > 0 ? range(xs, f) : '');
			return `${markOf(v)} ${samples(v.baseSamples)} → ${samples(v.prSamples)}`;
		});
		lines.push(`| ${code(label(c))} | ${cells.join(' | ')} |`);
	}
	lines.push(
		'',
		`${t.repeats} turns each, the side going first alternating. Each cell is the range over the turns, base → PR: ⚠️ worse beyond noise, \`better\` better beyond noise, ≈ within noise.`,
		''
	);
	if (moved === 0) lines.push('</details>', '');
	if (t.errors.length > 0)
		lines.push(
			`**Failed**: ${t.errors.map((e) => `${code(label(e))} (${e.side})`).join(', ')}`,
			''
		);
	return lines.join('\n');
}
