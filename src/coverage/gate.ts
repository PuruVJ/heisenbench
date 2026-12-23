import { readFileSync } from 'node:fs';
import {
	compile_svelte,
	define_env,
	is_svelte_module,
	is_ts,
	module_id,
	transform,
	ts_to_js
} from '../transform/index.ts';
import type { SourceMapInput } from '@jridgewell/trace-mapping';
import { build_for } from '../transform/env.ts';
import { load_prices } from '../prices.ts';
import type { Report } from '../report.ts';
import { cell, code } from '../md.ts';
import type { FunctionRecord, ReplayResult } from './recorder.ts';
import { context_path } from '../identity.ts';
import { read_contracts } from '../contracts/declare.ts';
import type { Contract, ContractError } from '../contracts/declare.ts';
import { canonical_path } from '../canonical.ts';

/*
 * Which functions of a source tree have a measurement source (spec 8), and the CI gate on it.
 *
 * A function is measured when
 *
 *   bench      a bench case ran it (the counted report has calls for it), or
 *   recorded   the test suite ran it with the input recorder on (record-transform.ts) and its
 *              recorded inputs replay to the same output (recorder.ts `replay`): those inputs are a
 *              measurement source of their own.
 *
 * Everything else is unmeasured, with the reason: `tests only` (the tests ran it, but its inputs do
 * not stand alone: hidden state, not cloneable, not replayable, async or a generator) or `never ran`.
 *
 * The gate fails on NEW unmeasured functions only: those the PR's tree has and the base's does not
 * (by identity, `module > path`), unless an exemption names them with a reason. Functions that were
 * already unmeasured on the base are listed, not failed, so the gate is adoptable on a codebase
 * with unmeasured code today.
 */

export interface SourceFunction {
	id: string;
	module: string;
	path: string;
	line: number;
	/** Column of the function's start (0-based), where the transform found it. */
	col?: number;
	end_line: number;
}

export interface SourceInventory {
	functions: SourceFunction[];
	/** Files the transform could not read (listed, never silently dropped). */
	errors: Array<{ file: string; error: string }>;
	/** The complexity contracts the files declare (contracts/declare.ts). Absent in older inventories. */
	contracts?: Contract[];
	/** Tags that declare no contract (an unknown class, no such parameter, on no function). */
	contract_errors?: ContractError[];
}

/**
 * Every function of `files` (absolute), as the counting transform names them for `root`, and the
 * complexity contracts they declare.
 */
export function source_inventory(given_root: string, files: readonly string[]): SourceInventory {
	// named as the counting build names them: relative to the real root (canonical.ts)
	const root = canonical_path(given_root);
	const prices = load_prices();
	const build = build_for(root);
	const functions: SourceFunction[] = [];
	const errors: SourceInventory['errors'] = [];
	const contracts: Contract[] = [];
	const contract_errors: ContractError[] = [];
	for (const file of files) {
		try {
			const source = readFileSync(file, 'utf8');
			let code = source;
			let input_map: SourceMapInput | null = null;
			if (is_svelte_module(file)) {
				const out = compile_svelte(source, file, 'server');
				code = out.code;
				input_map = out.map;
			} else if (is_ts(file)) {
				const out = ts_to_js(source, file);
				code = out.code;
				input_map = out.map;
			}
			({ code, map: input_map } = define_env(code, file, input_map, build.env, build.define));
			const id = module_id(canonical_path(file), root);
			const r = transform(code, { filename: file, id, input_map, prices, expose: false });
			const declared = read_contracts(source, file, id, r.meta.functions);
			contracts.push(...declared.contracts);
			contract_errors.push(...declared.errors);
			for (const f of r.meta.functions) {
				if (f.kind !== 'function') continue;
				functions.push({
					id: `${id} > ${f.path}`,
					module: id,
					path: f.path,
					line: f.line,
					col: f.col,
					end_line: f.end_line
				});
			}
		} catch (e) {
			errors.push({
				file: module_id(canonical_path(file), root),
				error: (e as Error).message.split('\n')[0]
			});
		}
	}
	functions.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	contracts.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	return { functions, errors, contracts, contract_errors };
}

/** Function ids a counted report ran (calls > 0 in any case). */
export function bench_reached(reports: readonly Report[]): Set<string> {
	const out = new Set<string>();
	for (const r of reports) {
		for (const c of r.cases) {
			if (c.error) continue;
			for (const f of c.functions) if (f.calls > 0) out.add(f.id);
		}
	}
	return out;
}

/** `module -> [paths]` of the functions no bench reached: what the recorder should wrap. */
export function record_targets(
	inv: SourceInventory,
	reached: ReadonlySet<string>
): Record<string, string[]> {
	const out: Record<string, string[]> = {};
	for (const f of inv.functions) if (!reached.has(f.id)) (out[f.module] ??= []).push(f.path);
	return out;
}

export type UnmeasuredReason =
	| 'never ran'
	| 'hidden state'
	| 'not cloneable'
	| 'not replayable'
	| 'not recorded';

export interface MeasuredFunction extends SourceFunction {
	/** `bench`, `recorded`, or both. */
	sources: Array<'bench' | 'recorded'>;
	/** Why it has no source (null when measured). */
	reason: UnmeasuredReason | null;
	/** Calls seen while the tests ran with the recorder on. */
	test_calls: number;
}

/**
 * Each function of the inventory with its measurement sources. `records` and `replays` come from a
 * test run with the recorder on (absent: only benches count). A function the recorder skipped
 * (async, a generator, destructured arrow parameters) and that no bench ran is `not recorded`.
 */
export function measurement_sources(
	inv: SourceInventory,
	reached: ReadonlySet<string>,
	records: readonly FunctionRecord[] = [],
	replays: readonly ReplayResult[] = [],
	/** Ids the recording transform left alone (async, generators, ...). */
	skipped: ReadonlySet<string> = new Set()
): MeasuredFunction[] {
	const rec = new Map(records.map((r) => [r.id, r]));
	const rep = new Map(replays.map((r) => [r.id, r]));
	return inv.functions.map((f) => {
		const sources: MeasuredFunction['sources'] = [];
		if (reached.has(f.id)) sources.push('bench');
		const r = rec.get(f.id);
		const p = rep.get(f.id);
		if (p?.status === 'reproduced') sources.push('recorded');
		let reason: UnmeasuredReason | null = null;
		if (sources.length === 0) {
			if (!r) reason = skipped.has(f.id) ? 'not recorded' : 'never ran';
			else if (r.calls === 0) reason = 'never ran';
			else if (p?.status === 'hidden state') reason = 'hidden state';
			else if (
				p?.status === 'not cloneable' ||
				(r.samples.every((s) => s.stand_ins) && r.uncloneable > 0)
			)
				reason = 'not cloneable';
			else reason = 'not replayable';
		}
		return { ...f, sources, reason, test_calls: r?.calls ?? 0 };
	});
}

export interface Exemption {
	id: string;
	reason: string;
	/**
	 * An exemption covers the function and every function nested in it (its closures and
	 * callbacks, `total > reduce:0`). `false`: only the function itself.
	 */
	nested?: boolean;
}

export function read_exemptions(path: string): Exemption[] {
	const raw = JSON.parse(readFileSync(path, 'utf8')) as { exempt?: Exemption[] } | Exemption[];
	const list = Array.isArray(raw) ? raw : (raw.exempt ?? []);
	for (const e of list) {
		if (typeof e.id !== 'string' || typeof e.reason !== 'string' || e.reason.trim() === '')
			throw new Error(
				`heisenbench: every exemption needs an id and a reason (${JSON.stringify(e)})`
			);
		if (e.nested !== undefined && typeof e.nested !== 'boolean')
			throw new Error(
				`heisenbench: an exemption's "nested" is true or false (${JSON.stringify(e)})`
			);
	}
	return list;
}

/**
 * The places an exemption can name to cover `id`, closest first: the id itself (`own`), then each
 * enclosing place out to the outermost function's (`own` false; an exemption there covers only
 * with `nested`). Each comes with and without shape hashes: an exemption may name a place instead
 * of one function (`total > reduce:0`, identity.ts). `module > fn`: the module part is never an
 * exemption on its own, so the walk stops at the outermost function. @why an exemption names a
 * function or a place (docs/layers.md) (test: gate.test.ts › an exemption that names only a file
 * exempts none of its functions and is listed as naming no function)
 */
function covering_names(id: string): Array<{ names: [string, string]; own: boolean }> {
	const out = [{ names: [id, context_path(id)] as [string, string], own: true }];
	const module_end = id.indexOf(' > ');
	let at = id.lastIndexOf(' > ');
	while (at > module_end) {
		const outer = id.slice(0, at);
		out.push({ names: [outer, context_path(outer)], own: false });
		at = id.lastIndexOf(' > ', at - 1);
	}
	return out;
}

/** The exemption that covers `id`: its own, else the closest enclosing one that covers nested. */
function exemption_for(id: string, exempt: ReadonlyMap<string, Exemption>): Exemption | undefined {
	for (const { names, own } of covering_names(id)) {
		const e = exempt.get(names[0]) ?? exempt.get(names[1]);
		if (e && (own || e.nested !== false)) return e;
	}
	return undefined;
}

export interface GateOptions {
	/** Base module -> PR module for files the PR moved or renamed (git rename detection). */
	renames?: ReadonlyMap<string, string>;
	/** Files of the PR's tree the transform could not read and the base could (they fail the gate). */
	unreadable?: ReadonlyArray<{ file: string; error: string }>;
	/**
	 * Every file of the PR's tree the transform could not read, failing or not (the inventory's
	 * `errors`). It only tells an exemption in such a file (`exemptions.unknown`) from a typo; which
	 * files fail the gate is `unreadable`.
	 */
	inventory_errors?: ReadonlyArray<{ file: string; error: string }>;
	/**
	 * The tree's complexity contracts. A contracted function with no measurement source fails the
	 * gate whether it is new or not and whatever exemption names it: a speed limit nothing measures
	 * is a promise nobody checks.
	 */
	contracts?: readonly Contract[];
}

/** The exemptions the gate did not use, split by why. */
export interface GateExemptions {
	/**
	 * They name functions of the tree and are not needed: each function is measured now, or a
	 * closer exemption (its own exact id) covers it. Remove them.
	 */
	measured: Exemption[];
	/** They name no function of the tree, in a file it read (a typo, or the function is gone). */
	unmatched: Exemption[];
	/** Their module is a file the transform could not read (`file`): the gate cannot tell. */
	unknown: Array<Exemption & { file: string }>;
}

export interface GateResult {
	functions: number;
	measured: number;
	/** Unmeasured, new on this tree (not on the base), not exempt: these fail the gate. */
	new_unmeasured: MeasuredFunction[];
	/** Unmeasured on the base already: listed, not failed. */
	old_unmeasured: MeasuredFunction[];
	exempted: Array<MeasuredFunction & { exemption: string }>;
	/** Exemptions that cover no unmeasured function, split by why. */
	exemptions: GateExemptions;
	/** New files nothing could read: their functions are unknown, so the gate cannot pass. */
	unreadable: Array<{ file: string; error: string }>;
	/** Functions with a complexity contract and no measurement source: these fail the gate too. */
	unmeasured_contracts?: Array<MeasuredFunction & { contract: string }>;
	pass: boolean;
}

/**
 * The measurement-source gate on `head`: which unmeasured functions are new, old or exempt, and
 * which exemptions it did not use. `base_ids` null: every function counts as old. Throws when two
 * exemptions have the same id.
 */
export function gate(
	head: readonly MeasuredFunction[],
	base_ids: ReadonlySet<string> | null,
	exemptions: readonly Exemption[] = [],
	o: GateOptions = {}
): GateResult {
	const exempt = new Map<string, Exemption>();
	for (const e of exemptions) {
		// @why a map keeps the last one, so the other's reason or `nested` would be dropped without
		// a word (test: gate.test.ts › the gate refuses two exemptions with the same id, and names
		// the id)
		if (exempt.has(e.id))
			throw new Error(
				`heisenbench: two exemptions name ${JSON.stringify(e.id)}; keep one, with one reason`
			);
		exempt.set(e.id, e);
	}
	const used = new Set<string>();
	// A function in a moved file was on the base under its old module.
	const moved_from = new Map<string, string>();
	for (const [from, to] of o.renames ?? []) moved_from.set(to, from);
	const base_id = (f: MeasuredFunction): string =>
		`${moved_from.get(f.module) ?? f.module} > ${f.path}`;
	const listed = (f: MeasuredFunction): boolean =>
		base_ids === null || base_ids.has(f.id) || base_ids.has(base_id(f));
	// A function whose own code changed has a new shape hash in the same place (identity.ts
	// `context_path`): it was on the base. In each place, every base function the PR no longer
	// has stands for one PR function there the base did not have, in source order.
	const vacated = new Map<string, number>();
	const head_ids = new Set(head.map(base_id));
	for (const id of base_ids ?? []) {
		if (head_ids.has(id)) continue;
		const at = id.indexOf(' > ');
		if (at === -1) continue;
		const key = id.slice(0, at) + context_path(id.slice(at));
		vacated.set(key, (vacated.get(key) ?? 0) + 1);
	}
	const edited = new Set<string>();
	for (const f of [...head].sort((a, b) => a.line - b.line)) {
		if (listed(f)) continue;
		const key = `${moved_from.get(f.module) ?? f.module} > ${context_path(f.path)}`;
		const left = vacated.get(key) ?? 0;
		if (left === 0) continue;
		vacated.set(key, left - 1);
		edited.add(f.id);
	}
	const on_base = (f: MeasuredFunction): boolean => listed(f) || edited.has(f.id);
	const out: GateResult = {
		functions: head.length,
		measured: 0,
		new_unmeasured: [],
		old_unmeasured: [],
		exempted: [],
		exemptions: { measured: [], unmatched: [], unknown: [] },
		unreadable: [...(o.unreadable ?? [])],
		unmeasured_contracts: [],
		pass: true
	};
	const contracted = new Map((o.contracts ?? []).map((c) => [c.id, c]));
	for (const f of head) {
		if (f.reason === null) {
			out.measured++;
			continue;
		}
		const c = contracted.get(f.id);
		if (c) out.unmeasured_contracts!.push({ ...f, contract: c.text });
		const e = exemption_for(f.id, exempt);
		if (e !== undefined) {
			used.add(e.id);
			out.exempted.push({ ...f, exemption: e.reason });
		} else if (on_base(f)) out.old_unmeasured.push(f);
		else out.new_unmeasured.push(f);
	}
	// every id an exemption can name and cover a function of the tree by, with the matcher's own
	// rule: a function or its place, or (with `nested`) a place around it, function or not. @why a
	// typo and a win read the same in one list (test: gate.test.ts › the gate tells an exemption
	// that names no function from one whose function is measured now; gate.test.ts › an exemption
	// naming an enclosing place that is not a function is listed as measured once its functions
	// are, and a typo still names nothing)
	const own_names = new Set<string>();
	const outer_names = new Set<string>();
	for (const f of head) {
		for (const { names, own } of covering_names(f.id))
			for (const n of names) (own ? own_names : outer_names).add(n);
	}
	const named = (e: Exemption): boolean =>
		own_names.has(e.id) || (e.nested !== false && outer_names.has(e.id));
	// @why the gate never read these files, so a name in one is not a typo (test: gate.test.ts ›
	// the gate lists an exemption in a file it could not read as unknown, not as a typo)
	const unread = new Set(
		[...(o.unreadable ?? []), ...(o.inventory_errors ?? [])].map((u) => u.file)
	);
	for (const e of exemptions) {
		if (used.has(e.id)) continue;
		const at = e.id.indexOf(' > ');
		const file = at === -1 ? e.id : e.id.slice(0, at);
		if (named(e)) out.exemptions.measured.push(e);
		else if (unread.has(file)) out.exemptions.unknown.push({ ...e, file });
		else out.exemptions.unmatched.push(e);
	}
	out.pass =
		out.new_unmeasured.length === 0 &&
		out.unreadable.length === 0 &&
		out.unmeasured_contracts!.length === 0;
	return out;
}

const loc = (f: SourceFunction) => `${code(`${f.module}:${f.line}`)} ${code(f.path)}`;

/** The gate as the Markdown `heisenbench unmeasured` prints: at most `top` old functions listed. */
export function render_gate(g: GateResult, o: { top?: number } = {}): string {
	const top = o.top ?? 30;
	const pct = g.functions === 0 ? 0 : Math.round((g.measured / g.functions) * 1000) / 10;
	const by_reason = new Map<string, number>();
	for (const f of [...g.new_unmeasured, ...g.old_unmeasured])
		by_reason.set(f.reason!, (by_reason.get(f.reason!) ?? 0) + 1);
	const out = [
		'### Heisenbench: functions with no measurement source',
		'',
		`${g.measured} of ${g.functions} functions measured (${pct}%): a bench ran them, or the tests ran them with inputs that replay.`,
		''
	];
	if (by_reason.size > 0) {
		out.push(
			`Unmeasured: ${[...by_reason].map(([r, n]) => `${n} ${r}`).join(', ')}; ${g.exempted.length} exempt.`,
			''
		);
	}
	if (g.new_unmeasured.length > 0) {
		out.push(
			`**${g.new_unmeasured.length} new function${g.new_unmeasured.length === 1 ? '' : 's'} with no measurement source.** Add a bench case that runs it, a test that calls it with inputs that replay, or an exemption with a reason (internal/heisenbench/unmeasured.json):`,
			'',
			'| Function | Why | Tests ran it |',
			'| --- | --- | ---: |'
		);
		for (const f of g.new_unmeasured) out.push(`| ${loc(f)} | ${f.reason} | ${f.test_calls} |`);
		out.push('');
	} else {
		out.push('No new function without a measurement source.', '');
	}
	const contracts = g.unmeasured_contracts ?? [];
	if (contracts.length > 0) {
		out.push(
			`**${contracts.length} function${contracts.length === 1 ? '' : 's'} with a complexity contract and no measurement source.** A contract is checked on what measures the function: add a growth case or a test that calls it with inputs that replay (an exemption does not cover a contract):`,
			'',
			'| Function | Contract | Why |',
			'| --- | --- | --- |'
		);
		for (const f of contracts) out.push(`| ${loc(f)} | ${cell(f.contract)} | ${f.reason} |`);
		out.push('');
	}
	if (g.unreadable.length > 0) {
		out.push(
			`**${g.unreadable.length} new file${g.unreadable.length === 1 ? '' : 's'} Heisenbench could not read**, so their functions are unknown:`,
			''
		);
		for (const u of g.unreadable) out.push(`- ${code(u.file)}: ${cell(u.error)}`);
		out.push('');
	}
	if (g.exemptions.unmatched.length > 0) {
		out.push('Exemptions that name no function (a typo, or the function is gone):', '');
		for (const e of g.exemptions.unmatched) out.push(`- ${code(e.id)}`);
		out.push('');
	}
	if (g.exemptions.unknown.length > 0) {
		out.push(
			'Exemptions in files Heisenbench could not read (the gate cannot tell whether they are still needed):',
			''
		);
		for (const e of g.exemptions.unknown)
			out.push(`- ${code(e.id)}: ${code(e.file)} could not be read`);
		out.push('');
	}
	if (g.exemptions.measured.length > 0) {
		out.push(
			'Exemptions no longer needed: the function is measured now, or a closer exemption covers it (remove them):',
			''
		);
		for (const e of g.exemptions.measured) out.push(`- ${code(e.id)}`);
		out.push('');
	}
	if (g.old_unmeasured.length > 0) {
		const biggest = [...g.old_unmeasured]
			.sort((a, b) => b.end_line - b.line - (a.end_line - a.line) || (a.id < b.id ? -1 : 1))
			.slice(0, top);
		out.push(
			`<details><summary>${g.old_unmeasured.length} unmeasured on the base already (largest ${biggest.length})</summary>`,
			'',
			'| Function | Lines | Why |',
			'| --- | ---: | --- |'
		);
		for (const f of biggest) out.push(`| ${loc(f)} | ${f.end_line - f.line + 1} | ${f.reason} |`);
		out.push('', '</details>', '');
	}
	return out.join('\n');
}
