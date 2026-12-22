import { cell, code } from '../md.ts';
import type { LoadError, Report } from '../report.ts';
import type { ReplayResult, ReplayStatus } from './recorder.ts';
import type { Exemption, GateResult, MeasuredFunction, SourceFunction } from './gate.ts';

/*
 * The report of `heisenbench gate` (api/gate.ts): the measurement-source gate's result (gate.ts),
 * what the base was, the bench cases that threw or were unstable, the test run, and why it fails.
 */

/** The schema of {@link GateReport}. */
export const GATE_SCHEMA = 'heisenbench-gate/1';

/** One reason the gate fails, in the order {@link FAILURE_KINDS} gives. */
export type GateFailureKind =
	| 'new-unmeasured'
	| 'unmeasured-contract'
	| 'unreadable'
	| 'base-unknown'
	| 'old-unmeasured'
	| 'exemption-unmatched'
	| 'case-failed'
	| 'case-unstable'
	| 'file-unloaded'
	| 'tests-failed'
	| 'tests-recorded-nothing';

/** Every kind, in report order; the last seven fail only with `strict`. */
export const FAILURE_KINDS: readonly GateFailureKind[] = [
	'new-unmeasured',
	'unmeasured-contract',
	'unreadable',
	'base-unknown',
	'old-unmeasured',
	'exemption-unmatched',
	'case-failed',
	'case-unstable',
	'file-unloaded',
	'tests-failed',
	'tests-recorded-nothing'
];

const STRICT_ONLY: ReadonlySet<GateFailureKind> = new Set(FAILURE_KINDS.slice(4));

/** The commit the tree was compared with. */
export interface GateBase {
	/** The ref given (or `origin/HEAD`, the default), or null when none could be named. */
	readonly ref: string | null;
	/** The commit, when it was read. */
	readonly sha: string | null;
	readonly status: 'read' | 'unknown';
	/** Why it could not be read. */
	readonly reason?: string;
}

/** The run of `tests.command`, with the recorder on for the functions no bench ran. */
export interface GateTests {
	/** The command, or null when the config has none. */
	readonly command: string | null;
	/**
	 * `not run`: no command, or no function left to record (a bench ran every one). `failed`: it
	 * exited with a code other than 0, or a signal ended it.
	 */
	readonly status: 'passed' | 'failed' | 'not run';
	readonly exit_code: number | null;
	readonly signal: string | null;
	/** Sample files the test run wrote. */
	readonly sample_files: number;
	/** Functions with a recording. */
	readonly recorded: number;
}

/** What `heisenbench gate` writes as JSON, and what `gate()` resolves with. */
export interface GateReport {
	readonly schema: typeof GATE_SCHEMA;
	readonly pass: boolean;
	readonly strict: boolean;
	/** Each reason it fails, with how many things it counts, in {@link FAILURE_KINDS} order. */
	readonly failures: ReadonlyArray<{ readonly kind: GateFailureKind; readonly count: number }>;
	readonly base: GateBase;
	/**
	 * The submodules (paths from the repository's top, sorted) that held files the sources match.
	 * Neither tree reads a file in a submodule: its functions are another repository's, so they
	 * are not counted here at all.
	 */
	readonly skipped_submodules: readonly string[];
	/** Functions of the sources. */
	readonly functions: number;
	/** Of those, measured: a bench ran them, or the tests ran them with inputs that replay. */
	readonly measured: number;
	readonly new_unmeasured: readonly MeasuredFunction[];
	readonly old_unmeasured: readonly MeasuredFunction[];
	/** Unmeasured and not exempt, when the base could not be read: new or old is unknown. */
	readonly unknown_base: readonly MeasuredFunction[];
	readonly exempted: GateResult['exempted'];
	readonly exemptions: GateResult['exemptions'];
	readonly unreadable: GateResult['unreadable'];
	readonly unmeasured_contracts: NonNullable<GateResult['unmeasured_contracts']>;
	/** Bench cases that threw, that counted differently on their two runs, and files that did not load. */
	readonly cases: {
		readonly failed: ReadonlyArray<{
			readonly name: string;
			readonly file: string;
			readonly error: string;
		}>;
		readonly unstable: ReadonlyArray<{ readonly name: string; readonly file: string }>;
		readonly unloaded: readonly LoadError[];
	};
	readonly tests: GateTests;
	/** Recorded functions by what their replay gave. */
	readonly replay: Readonly<Partial<Record<ReplayStatus, number>>>;
	/** Every function of the sources with its measurement sources. */
	readonly all: readonly MeasuredFunction[];
}

/** The cases of a run report the gate reads: those that threw, that were unstable, unloaded files. */
export function gate_cases(report: Report | null): GateReport['cases'] {
	if (report === null) return { failed: [], unstable: [], unloaded: [] };
	return {
		failed: report.cases
			.filter((c) => c.error !== null)
			.map((c) => ({ name: c.name, file: c.file, error: c.error! })),
		unstable: report.cases
			.filter((c) => c.error === null && !c.stable)
			.map((c) => ({ name: c.name, file: c.file })),
		unloaded: [...(report.load_errors ?? [])]
	};
}

/** Recorded functions by replay status. */
export function replay_counts(replays: readonly ReplayResult[]): GateReport['replay'] {
	const out: Partial<Record<ReplayStatus, number>> = {};
	for (const r of replays) out[r.status] = (out[r.status] ?? 0) + 1;
	return out;
}

/**
 * The report: `g` from gate.ts (run with no base set when the base is unknown, so every unmeasured
 * function that is not new reads as old: those move to `unknown_base`), and the rest.
 */
export function gate_report(o: {
	g: GateResult;
	all: readonly MeasuredFunction[];
	base: GateBase;
	skipped_submodules: readonly string[];
	strict: boolean;
	cases: GateReport['cases'];
	tests: GateTests;
	replay: GateReport['replay'];
	/** Targets the test run was asked to record: none, and recording nothing is no failure. */
	targets: number;
}): GateReport {
	const unknown = o.base.status === 'unknown';
	const old = unknown ? [] : o.g.old_unmeasured;
	const unknown_base = unknown ? o.g.old_unmeasured : [];
	const contracts = o.g.unmeasured_contracts ?? [];
	const counts: Record<GateFailureKind, number> = {
		'new-unmeasured': o.g.new_unmeasured.length,
		'unmeasured-contract': contracts.length,
		unreadable: o.g.unreadable.length,
		'base-unknown': unknown_base.length,
		'old-unmeasured': old.length,
		'exemption-unmatched': o.g.exemptions.unmatched.length,
		'case-failed': o.cases.failed.length,
		'case-unstable': o.cases.unstable.length,
		'file-unloaded': o.cases.unloaded.length,
		'tests-failed': o.tests.status === 'failed' ? 1 : 0,
		'tests-recorded-nothing':
			o.tests.status !== 'not run' && o.targets > 0 && o.tests.sample_files === 0 ? 1 : 0
	};
	const failures = FAILURE_KINDS.filter(
		(k) => counts[k] > 0 && (o.strict || !STRICT_ONLY.has(k))
	).map((kind) => ({ kind, count: counts[kind] }));
	return {
		schema: GATE_SCHEMA,
		pass: failures.length === 0,
		strict: o.strict,
		failures,
		base: o.base,
		skipped_submodules: o.skipped_submodules,
		functions: o.g.functions,
		measured: o.g.measured,
		new_unmeasured: o.g.new_unmeasured,
		old_unmeasured: old,
		unknown_base,
		exempted: o.g.exempted,
		exemptions: o.g.exemptions,
		unreadable: o.g.unreadable,
		unmeasured_contracts: contracts,
		cases: o.cases,
		tests: o.tests,
		replay: o.replay,
		all: o.all
	};
}

const loc = (f: SourceFunction): string => `${code(`${f.module}:${f.line}`)} ${code(f.path)}`;
const s = (n: number): string => (n === 1 ? '' : 's');

const WORDS: Record<GateFailureKind, (n: number) => string> = {
	'new-unmeasured': (n) => `${n} new function${s(n)} with no measurement source`,
	'unmeasured-contract': (n) =>
		`${n} function${s(n)} with a complexity contract and no measurement source`,
	unreadable: (n) => `${n} new file${s(n)} Heisenbench could not read`,
	'base-unknown': (n) =>
		`${n} unmeasured function${s(n)} that may be new: the base could not be read`,
	'old-unmeasured': (n) => `${n} function${s(n)} unmeasured on the base already`,
	'exemption-unmatched': (n) => `${n} exemption${s(n)} that name${n === 1 ? 's' : ''} no function`,
	'case-failed': (n) => `${n} bench case${s(n)} that threw`,
	'case-unstable': (n) => `${n} bench case${s(n)} that counted differently on its two runs`,
	'file-unloaded': (n) => `${n} bench file${s(n)} that did not load`,
	'tests-failed': () => 'the test command failed',
	'tests-recorded-nothing': () =>
		'the test command recorded nothing (does the test config read HEISENBENCH_RECORD?)'
};

function functions_table(out: string[], list: readonly MeasuredFunction[], top: number): void {
	const shown = list.slice(0, top);
	out.push('| Function | Why | Tests ran it |', '| --- | --- | ---: |');
	for (const f of shown) out.push(`| ${loc(f)} | ${f.reason} | ${f.test_calls} |`);
	if (list.length > shown.length)
		out.push('', `and ${list.length - shown.length} more (the JSON report has every one).`);
	out.push('');
}

/** The Markdown of a gate report. */
export function render_gate_report(r: GateReport, o: { top?: number } = {}): string {
	const top = o.top ?? 30;
	const pct = r.functions === 0 ? 0 : Math.round((r.measured / r.functions) * 1000) / 10;
	const out = [
		`### Heisenbench gate: ${r.pass ? 'pass' : 'fail'}${r.strict ? ' (strict)' : ''}`,
		'',
		`${r.measured} of ${r.functions} functions measured (${pct}%): a bench ran them, or the tests ran them with inputs that replay.`,
		'',
		r.base.status === 'read'
			? `Base: ${code(r.base.ref ?? '')} at ${code(r.base.sha!.slice(0, 12))}.`
			: `Base: unknown (${cell(r.base.reason ?? '')}), so new functions cannot be told from old ones.`,
		'',
		// @why the line is there only when something was left out (test: gate-api.test.ts › gate: a
		// new function nothing measures fails; ...)
		...(r.skipped_submodules.length > 0
			? [
					`Left out of both trees: the submodule${s(r.skipped_submodules.length)} ${r.skipped_submodules.map((p) => code(p)).join(', ')} (another repository's code).`,
					''
				]
			: []),
		r.tests.command === null
			? 'Tests: no `tests.command` in the config, so only benches measure.'
			: r.tests.status === 'not run'
				? `Tests: not run (${code(r.tests.command)}): a bench ran every function.`
				: `Tests: ${code(r.tests.command)} ${r.tests.status}${r.tests.status === 'failed' ? ` (${r.tests.signal ?? `exit ${r.tests.exit_code}`})` : ''}; ${r.tests.sample_files} sample file${s(r.tests.sample_files)}, ${r.tests.recorded} function${s(r.tests.recorded)} recorded.`,
		''
	];
	if (r.failures.length > 0) {
		out.push('**Fails because:**', '');
		for (const f of r.failures) out.push(`- ${WORDS[f.kind](f.count)}`);
		out.push('');
	}
	if (r.new_unmeasured.length > 0) {
		out.push(
			`**${r.new_unmeasured.length} new function${s(r.new_unmeasured.length)} with no measurement source.** Add a bench case that runs it, a test that calls it with inputs that replay, or an exemption with a reason (\`unmeasured.exempt\` in heisenbench.config.ts):`,
			''
		);
		functions_table(out, r.new_unmeasured, top);
	}
	if (r.unknown_base.length > 0) {
		out.push(
			`**${r.unknown_base.length} unmeasured function${s(r.unknown_base.length)} that may be new.** The base could not be read, so none of them can be called old:`,
			''
		);
		functions_table(out, r.unknown_base, top);
	}
	if (r.unmeasured_contracts.length > 0) {
		out.push(
			`**${r.unmeasured_contracts.length} function${s(r.unmeasured_contracts.length)} with a complexity contract and no measurement source** (an exemption does not cover a contract):`,
			'',
			'| Function | Contract | Why |',
			'| --- | --- | --- |'
		);
		for (const f of r.unmeasured_contracts)
			out.push(`| ${loc(f)} | ${cell(f.contract)} | ${f.reason} |`);
		out.push('');
	}
	if (r.unreadable.length > 0) {
		out.push(
			`**${r.unreadable.length} new file${s(r.unreadable.length)} Heisenbench could not read**, so their functions are unknown:`,
			''
		);
		for (const u of r.unreadable) out.push(`- ${code(u.file)}: ${cell(u.error)}`);
		out.push('');
	}
	const { failed, unstable, unloaded } = r.cases;
	if (failed.length + unstable.length + unloaded.length > 0) {
		out.push('**Bench cases:**', '');
		for (const c of failed)
			out.push(`- threw: ${code(c.name)} (${code(c.file)}): ${cell(c.error)}`);
		for (const c of unstable)
			out.push(`- counted differently on its two runs: ${code(c.name)} (${code(c.file)})`);
		for (const u of unloaded) out.push(`- did not load: ${code(u.file)}: ${cell(u.error)}`);
		out.push('');
	}
	if (r.exemptions.unmatched.length > 0) {
		out.push('Exemptions that name no function (a typo, or the function is gone):', '');
		for (const e of r.exemptions.unmatched) out.push(`- ${code(e.id)}`);
		out.push('');
	}
	// listed, never failed (not even with strict): the gate could not read the file to tell
	if (r.exemptions.unknown.length > 0) {
		out.push(
			'Exemptions in files Heisenbench could not read (the gate cannot tell whether they are still needed):',
			''
		);
		for (const e of r.exemptions.unknown)
			out.push(`- ${code(e.id)}: ${code(e.file)} could not be read`);
		out.push('');
	}
	if (r.exemptions.measured.length > 0) {
		out.push(
			'Exemptions no longer needed: the function is measured now, or a closer exemption covers it (remove them):',
			''
		);
		for (const e of r.exemptions.measured) out.push(`- ${code(e.id)}`);
		out.push('');
	}
	if (r.old_unmeasured.length > 0) {
		const biggest = [...r.old_unmeasured]
			.sort((a, b) => b.end_line - b.line - (a.end_line - a.line) || (a.id < b.id ? -1 : 1))
			.slice(0, top);
		out.push(
			`<details><summary>${r.old_unmeasured.length} unmeasured on the base already (largest ${biggest.length})</summary>`,
			'',
			'| Function | Lines | Why |',
			'| --- | ---: | --- |'
		);
		for (const f of biggest) out.push(`| ${loc(f)} | ${f.end_line - f.line + 1} | ${f.reason} |`);
		out.push('', '</details>', '');
	}
	return out.join('\n');
}

export type { Exemption };
