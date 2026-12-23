import type {
	CaseRef,
	CaseSummary,
	DiffResult,
	Finding,
	FunctionChange,
	MovedCode
} from './index.ts';
import { diff_case_namer } from './names.ts';
import { case_key } from '../cases.ts';
import { change_key } from '../measure/diff.ts';
import { growth_label, is_superlinear } from '../growth/fit.ts';
import { pct as odds_pct } from '../growth/odds.ts';
import type { GrowthClass } from '../growth/fit.ts';
import { render_measure } from '../measure/markdown.ts';
import { cell, code } from '../md.ts';
import { odds_text } from '../models/feel.ts';
import { range_text } from '../ranges/text.ts';
import type { RangeValue } from '../ranges/text.ts';

/** Marker of the Heisenbench section in the shared PR comment (upserted by section). */
export const SECTION_MARKER = '<!-- heisenbench:section -->';

/** Rows per table: a big refactor must not push the comment past GitHub's size limit. */
const MAX_ROWS = 50;

function fmt(n: number): string {
	const r = Math.round(n * 100) / 100;
	return r.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

function signed(n: number, unit = ''): string {
	if (n === 0) return '0';
	return (n > 0 ? '+' : '') + fmt(n) + unit;
}

function pct(base: number, delta: number): string {
	if (base === 0) return '';
	const p = (delta / base) * 100;
	return ` (${p > 0 ? '+' : ''}${p.toFixed(1)}%)`;
}

/** Bytes, qualified when the engine elides the allocations behind them (real bytes did not grow). */
function bytes_cell(n: number, elided: boolean): string {
	return elided && n !== 0 ? `${signed(n, ' B')} (elided)` : signed(n, ' B');
}

/** A finding the step table shows: any step change, or an allocation change the engine keeps. */
export function shown(f: Finding): boolean {
	return f.delta.steps !== 0 || !f.elided;
}

/** A "Where" row after its case cell: the same text in two cases is one change, said once. */
function finding_cells(f: Finding): string {
	const kind = f.moved ? `${f.kind} (${moved_text(f.module, f.moved)})` : f.kind;
	return `${kind} | ${code(`${f.module}:${f.line}`)} | ${signed(f.delta.steps)} | ${signed(f.delta.allocations)} | ${bytes_cell(f.delta.bytes, f.elided === true)} |`;
}

function cases_cell(cases: string[]): string {
	return cases.length === 1 ? cell(cases[0]) : `${cell(cases[0])} and ${cases.length - 1} more`;
}

/** The functions on the other side of a move, by path when they are in the same module. */
function moved_text(module: string, m: MovedCode): string {
	const names = m.with.map((id) =>
		code(id.startsWith(module + ' > ') ? id.slice(module.length + 3) : id)
	);
	return `code moved ${m.role} ${names.join(', ')}`;
}

/** The weight a change is ranked by: a move by what it cost in all, not by the steps it carried. */
function rank_steps(c: FunctionChange): number {
	return Math.abs(c.moved ? c.moved.net_steps : c.delta.self_steps);
}

/** How the comment names a case (names.ts). */
type Namer = (c: CaseRef) => string;

/** The case of a change or a finding, as a reference. */
const ref_of = (c: { file: string; case: string }): CaseRef => ({ file: c.file, name: c.case });

function change_row(c: FunctionChange, label: Namer, ns?: number, model?: RangeValue): string {
	const base = c.base ? c.base.self_steps : 0;
	const pr = c.pr ? c.pr.self_steps : 0;
	const name = c.renamed_from ? `${c.function} (was ${c.renamed_from})` : c.function;
	const moved = c.moved ? ` (${moved_text(c.module, c.moved)})` : '';
	const net = c.moved ? `; net ${signed(c.moved.net_steps)} with the moved code` : '';
	// the weights' estimate, then the range model's (ranges/): extra text, never the verdict
	const est =
		(ns === undefined ? '' : ` ≈ ${signed(ns, ' ns')}`) +
		(model ? `${ns === undefined ? ' ≈' : ';'} model ${range_text(model, true)}` : '');
	const elided = c.findings.some((f) => f.elided);
	return `| ${cell(label(ref_of(c)))} | ${code(`${c.module} > ${name}`)}${moved} | ${fmt(base)} → ${fmt(pr)} | ${signed(c.delta.self_steps)}${pct(base, c.delta.self_steps)}${net}${est} | ${signed(c.delta.allocations)} | ${bytes_cell(c.delta.bytes, elided)} | ${signed(c.delta.inclusive_steps)} |`;
}

/**
 * Self steps by package for the changed cases that count a dependency: which package the case's
 * work is in, and which package the change is in. Packages that did not change are left out.
 */
function package_table(d: DiffResult, cases: ReadonlySet<string>, label: Namer): string[] {
	const rows = d.packages.filter(
		(p) => cases.has(case_key(ref_of(p))) && Math.abs(p.pr_steps - p.base_steps) >= 1e-6
	);
	if (rows.length === 0) return [];
	const out = [
		'Self steps by package (`own code` is the project):',
		'',
		'| Case | Package | Self steps | Δ | Share of the case |',
		'| --- | --- | ---: | ---: | ---: |'
	];
	const sorted = [...rows].sort(
		(a, b) => Math.abs(b.pr_steps - b.base_steps) - Math.abs(a.pr_steps - a.base_steps)
	);
	for (const p of sorted.slice(0, MAX_ROWS)) {
		const delta = p.pr_steps - p.base_steps;
		out.push(
			`| ${cell(label(ref_of(p)))} | ${code(p.package)} | ${fmt(p.base_steps)} → ${fmt(p.pr_steps)} | ${signed(delta)}${pct(p.base_steps, delta)} | ${Math.round(p.pr_share * 100)}% |`
		);
	}
	if (sorted.length > MAX_ROWS)
		out.push('', `${sorted.length - MAX_ROWS} more package rows are in the JSON result.`);
	out.push('');
	return out;
}

/** The Heisenbench section of the PR comment. */
export function render_markdown(d: DiffResult): string {
	return markdown_blocks(d)
		.flatMap((b) => b.lines)
		.join('\n');
}

/**
 * The parts of the section, in the order {@link render_markdown} joins them (its lines are these
 * blocks' lines, one after another): `title` (the marker and the heading), `changes` (the notes on
 * environment and prices, the summary, the case and function tables), `where` (the lines),
 * `packages`, `measure` (bytes, leaks, time) and `notes` (unstable, failed, renamed, not run, new
 * and removed cases). A block with nothing to say has no lines. `pr` caps a section by leaving
 * whole blocks out.
 */
export type MarkdownBlockName = 'title' | 'changes' | 'where' | 'packages' | 'measure' | 'notes';

/** One part of the section: see {@link MarkdownBlockName}. */
export interface MarkdownBlock {
	readonly name: MarkdownBlockName;
	readonly lines: readonly string[];
}

/** The section as blocks (see {@link MarkdownBlockName}). */
export function markdown_blocks(d: DiffResult): MarkdownBlock[] {
	const lines: string[] = [];
	const where_lines: string[] = [];
	let package_lines: string[] = [];
	// Elision qualifies bytes only: a function whose steps changed always shows.
	const flagged = d.changes.filter((c) => c.findings.some(shown));
	const ns_of = (c: FunctionChange) => d.measure?.ns[change_key(c)];
	const model_of = (c: FunctionChange) => d.measure?.ranges?.[change_key(c)];
	const label = diff_case_namer(d);
	// a case is its bench file and its name (cases.ts)
	const changed = new Set(flagged.map((c) => case_key(ref_of(c))));
	if (d.env && d.env.length > 0) {
		lines.push(
			`> ⚠️ The two reports come from different environments (${d.env.join('; ')}). Steps are compared; engine health is not.`,
			''
		);
	}
	if (!d.prices_match) {
		lines.push('> Prices differ between the two runs: steps are not comparable.', '');
	} else if (d.recounted) {
		lines.push(
			`> The two runs used different prices: both were recounted with prices v${d.recounted.version}.`,
			''
		);
	}
	if (flagged.length === 0) {
		lines.push('No function changed its own steps, allocations or bytes.', '');
		lines.push(...summary_lines(d, label));
	} else {
		lines.push(
			`**${flagged.length}** function${flagged.length === 1 ? '' : 's'} changed in ${changed.size} case(s). Steps are exact counts, not timings.`,
			'',
			...case_table(d, changed, label),
			'| Case | Function | Self steps | Δ | Δ allocs | Δ bytes | Δ inclusive |',
			'| --- | --- | ---: | ---: | ---: | ---: | ---: |'
		);
		const sorted = [...flagged].sort((a, b) => rank_steps(b) - rank_steps(a));
		for (const c of sorted.slice(0, MAX_ROWS))
			lines.push(change_row(c, label, ns_of(c), model_of(c)));
		if (sorted.length > MAX_ROWS)
			lines.push('', `${sorted.length - MAX_ROWS} more changed functions are in the JSON result.`);
		where_lines.push(
			'',
			'<details><summary>Where</summary>',
			'',
			'| Case | | Line | Δ steps | Δ allocs | Δ bytes |',
			'| --- | --- | --- | ---: | ---: | ---: |'
		);
		// A function changed the same way in many cases gives one set of rows, not one per case.
		const rows = new Map<string, string[]>();
		for (const c of sorted) {
			for (const f of c.findings) {
				if (!shown(f)) continue;
				const key = finding_cells(f);
				const name = label(ref_of(c));
				const cases = rows.get(key);
				if (!cases) rows.set(key, [name]);
				else if (!cases.includes(name)) cases.push(name);
			}
		}
		const where = [...rows].map(([cells, cases]) => `| ${cases_cell(cases)} | ${cells}`);
		where_lines.push(...where.slice(0, MAX_ROWS));
		if (where.length > MAX_ROWS)
			where_lines.push('', `${where.length - MAX_ROWS} more lines are in the JSON result.`);
		where_lines.push('', '</details>', '');
		package_lines = package_table(d, changed, label);
	}
	const named = (list: CaseRef[]) => list.map((c) => code(label(c))).join(', ');
	const notes: string[] = [];
	if (d.unstable.length > 0) {
		notes.push(`**Unstable** (counts differ between two identical runs): ${named(d.unstable)}`, '');
	}
	if (d.failed.length > 0) notes.push(`**Failed**: ${named(d.failed)}`, '');
	if (d.renames.length > 0) {
		notes.push(
			`Renamed: ${d.renames.map((r) => `${code(r.from)} → ${code(r.to)}`).join(', ')}`,
			''
		);
	}
	notes.push(...not_run_lines(d));
	if (d.missing.base.length > 0) notes.push(`New cases: ${named(d.missing.base)}`, '');
	if (d.missing.pr.length > 0) notes.push(`Removed cases: ${named(d.missing.pr)}`, '');
	return [
		{ name: 'title', lines: [SECTION_MARKER, '### Heisenbench: steps per function', ''] },
		{ name: 'changes', lines },
		{ name: 'where', lines: where_lines },
		{ name: 'packages', lines: package_lines },
		{ name: 'measure', lines: render_measure(d, label) },
		{ name: 'notes', lines: notes }
	];
}

/** Cases the summary and the case table show at most. */
const TOP_CASES = 10;

/**
 * The changed cases as a whole: steps base to PR, and the percent. A function's percent says how
 * much its own steps moved; this says how much more work the case does.
 */
function case_table(d: DiffResult, keys: ReadonlySet<string>, label: Namer): string[] {
	const rows = d.cases.filter((c) => keys.has(case_key(c)) && c.base_steps !== c.pr_steps);
	if (rows.length === 0) return [];
	const sorted = [...rows].sort(
		(a, b) => Math.abs(b.pr_steps - b.base_steps) - Math.abs(a.pr_steps - a.base_steps)
	);
	const feel = d.feel && d.cases.some((c) => c.odds !== undefined) ? d.feel : null;
	const out = feel
		? ['| Case | Steps | Δ | Odds it shows on the clock |', '| --- | ---: | ---: | ---: |']
		: ['| Case | Steps | Δ |', '| --- | ---: | ---: |'];
	for (const c of sorted.slice(0, MAX_ROWS)) {
		const delta = c.pr_steps - c.base_steps;
		const p = feel ? c.odds : undefined;
		const odds = feel ? ` ${p === undefined ? '' : odds_text(p)} |` : '';
		out.push(
			`| ${cell(label(c))} | ${fmt(c.base_steps)} → ${fmt(c.pr_steps)} | ${signed(delta)}${pct(c.base_steps, delta)} |${odds}`
		);
	}
	if (sorted.length > MAX_ROWS)
		out.push('', `${sorted.length - MAX_ROWS} more changed cases are in the JSON result.`);
	if (feel) out.push('', feel_note(feel));
	out.push('', 'By function:', '');
	return out;
}

/** What the odds column is, in one line: a guess from timed changes, never pass or fail. */
export function feel_note(f: { dataset: number; pairs: number }): string {
	return `<sub>Odds it shows on the clock: how likely the time layer is to see this step change beyond noise, guessed from ${f.pairs.toLocaleString('en-US')} timed changes (dataset v${f.dataset}). They were timed on one machine, so on another the odds can be off. Pass or fail never uses them.</sub>`;
}

function share(n: number): string {
	return `${Math.round(n * 100)}%`;
}

function summary_row(s: CaseSummary, name: Namer): string {
	const fn = s.top_function ? `${code(s.top_function.id)} ${share(s.top_function.share)}` : '';
	const line = s.top_line ? `${code(s.top_line.where)} ${share(s.top_line.share)}` : '';
	const label = s.growth ? growth_label(s.growth.class as GrowthClass, s.growth.power) : '';
	const g = !s.growth
		? ''
		: s.growth.odds
			? `${s.growth.odds.shape} by the odds (${odds_pct(s.growth.odds.p)}; exponent ${s.growth.exponent} alone reads ${label})`
			: `${label} (exponent ${s.growth.exponent})`;
	return `| ${cell(name(s))} | ${fmt(s.steps)} | ${fmt(s.allocations)} | ${fn} | ${line} | ${g} |`;
}

/**
 * When no function changed: the PR's own numbers, so the comment still says how heavy each case
 * is, where its work sits and how it grows. The heaviest cases, every case that grows faster than
 * linear, and every case collapsed.
 */
function summary_lines(d: DiffResult, label: Namer): string[] {
	const all = d.summary ?? [];
	const row = (s: CaseSummary) => summary_row(s, label);
	if (all.length === 0) return [];
	const head = [
		'| Case | Steps | Allocations | Most self steps | Heaviest line | Growth |',
		'| --- | ---: | ---: | --- | --- | --- |'
	];
	const out = [
		`The PR's own counts, ${all.length} case${all.length === 1 ? '' : 's'}${all.length > TOP_CASES ? `, the ${TOP_CASES} heaviest` : ''}:`,
		'',
		...head,
		...all.slice(0, TOP_CASES).map(row),
		''
	];
	const fast = all.filter((s) => s.growth && is_superlinear(s.growth.class as GrowthClass));
	if (fast.length > 0) {
		out.push(
			`**Grows faster than linear** (${fast.length}):`,
			'',
			...head,
			...fast.slice(0, MAX_ROWS).map(row),
			''
		);
	}
	if (all.length > TOP_CASES) {
		out.push(
			`<details><summary>Every case (${all.length})</summary>`,
			'',
			...head,
			...all.slice(0, MAX_ROWS * 4).map(row),
			'',
			'</details>',
			''
		);
	}
	return out;
}

/** Bench files that did not load on one side: their cases are not compared. */
function not_run_lines(d: DiffResult): string[] {
	const out: string[] = [];
	for (const [side, list] of [
		['base', d.did_not_run?.base ?? []],
		['PR', d.did_not_run?.pr ?? []]
	] as const) {
		for (const n of list) {
			const cases =
				n.cases.length === 0
					? ''
					: ` (${n.cases.length} case${n.cases.length === 1 ? '' : 's'} not compared)`;
			out.push(`- ${code(n.file)} did not load on the ${side}${cases}: ${code(n.error)}`);
		}
	}
	return out.length === 0 ? [] : ['**Did not run**:', '', ...out, ''];
}
