import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	bench_reached,
	gate,
	measurement_sources,
	record_targets,
	render_gate,
	source_inventory
} from '../src/coverage/gate.ts';
import { merge_records } from '../src/coverage/replay-run.ts';
import type { FunctionRecord, ReplayResult } from '../src/coverage/recorder.ts';
import type { Report } from '../src/report.ts';
import { temp_dir, write_files } from './helpers.ts';
import { context_path } from '../src/identity.ts';
import { code } from '../src/md.ts';
import { coverage_command } from '../src/coverage/cli.ts';

const LIB = `export function benched(a: number): number {
	return a + 1;
}
export function tested(a: number): number {
	return a * 2;
}
let n = 0;
export function stateful(): number {
	return ++n;
}
export async function later(): Promise<number> {
	return 1;
}
function nothing(): void {}
export const arrow = (x: number) => [1, 2].map((k) => k * x);
`;

function report_with(ids: string[]): Report {
	return {
		cases: [
			{
				name: 'x',
				error: null,
				functions: ids.map((id) => ({ id, calls: 1 }))
			}
		]
	} as unknown as Report;
}

function rec(id: string, samples = 1): FunctionRecord {
	return {
		id,
		calls: samples,
		uncloneable: 0,
		inconsistent: 0,
		samples: Array.from({ length: samples }, (_, i) => ({
			args: [i],
			this_value: undefined,
			out: i
		}))
	};
}

test('inventory: every function of a TypeScript source, nested ones too, named like a report', () => {
	const root = temp_dir('heisenbench-gate-');
	write_files(root, { 'packages/p/src/lib.ts': LIB });
	const inv = source_inventory(root, [join(root, 'packages/p/src/lib.ts')]);
	assert.deepEqual(inv.errors, []);
	assert.deepEqual(
		inv.functions.map((f) => context_path(f.path)),
		['arrow', 'arrow > map:0', 'benched', 'later', 'nothing', 'stateful', 'tested']
	);
	// a callback is named by its place and its shape
	assert.match(inv.functions[1].path, /^arrow > map:0~[0-9a-f]{6}$/);
	assert.equal(inv.functions[2].id, 'packages/p/src/lib.ts > benched');
	const targets = record_targets(
		inv,
		bench_reached([report_with(['packages/p/src/lib.ts > benched'])])
	);
	assert.equal(targets['packages/p/src/lib.ts'].includes('benched'), false);
	assert.equal(targets['packages/p/src/lib.ts'].length, 6);
});

test('sources and the gate: only new unmeasured functions fail; exemptions need a reason', () => {
	const root = temp_dir('heisenbench-gate-');
	write_files(root, { 'packages/p/src/lib.ts': LIB });
	const inv = source_inventory(root, [join(root, 'packages/p/src/lib.ts')]);
	const m = 'packages/p/src/lib.ts > ';
	const replays: ReplayResult[] = [
		{ id: m + 'tested', status: 'reproduced', samples: 1, mismatches: 0 },
		{ id: m + 'stateful', status: 'hidden state', samples: 1, mismatches: 2 }
	];
	const measured = measurement_sources(
		inv,
		bench_reached([report_with([m + 'benched'])]),
		[rec(m + 'tested'), rec(m + 'stateful')],
		replays,
		new Set([m + 'later'])
	);
	const by = new Map(measured.map((f) => [f.path, f]));
	assert.deepEqual(by.get('benched')?.sources, ['bench']);
	assert.deepEqual(by.get('tested')?.sources, ['recorded']);
	assert.equal(by.get('stateful')?.reason, 'hidden state');
	assert.equal(by.get('later')?.reason, 'not recorded');
	assert.equal(by.get('nothing')?.reason, 'never ran');

	// the base had everything but `stateful` and `arrow`: those two are new
	const base = new Set(
		inv.functions
			.map((f) => f.id)
			.filter((id) => !id.includes('stateful') && !id.startsWith(m + 'arrow'))
	);
	const g = gate(measured, base, [
		{ id: m + 'arrow', reason: 'built once at startup' },
		{ id: m + 'gone', reason: 'removed' }
	]);
	assert.equal(g.pass, false);
	// exempting `arrow` covers the closure nested in it
	assert.deepEqual(
		g.new_unmeasured.map((f) => f.path),
		['stateful']
	);
	assert.deepEqual(
		g.exempted.map((f) => context_path(f.path)),
		['arrow', 'arrow > map:0']
	);
	assert.deepEqual(
		g.exemptions.unmatched.map((e) => e.id),
		[m + 'gone']
	);
	assert.deepEqual(g.old_unmeasured.map((f) => f.path).sort(), ['later', 'nothing']);
	const md = render_gate(g);
	assert.ok(md.includes('1 new function with no measurement source'), md);
	assert.ok(md.includes('`stateful`'), md);
	// `nested: false` exempts the function alone
	const own = gate(measured, base, [{ id: m + 'arrow', reason: 'startup', nested: false }]);
	assert.deepEqual(
		own.new_unmeasured.map((f) => context_path(f.path)),
		['arrow > map:0', 'stateful']
	);
	// without a base (a full run), nothing is new
	assert.equal(gate(measured, null).pass, true);
});

test('the gate: a moved file keeps its history; a new file nothing can read fails', () => {
	const root = temp_dir('heisenbench-gate-');
	write_files(root, { 'packages/p/src/moved.ts': LIB });
	const inv = source_inventory(root, [join(root, 'packages/p/src/moved.ts')]);
	const measured = measurement_sources(inv, new Set(), [], [], new Set());
	const base = new Set(inv.functions.map((f) => f.id.replace('moved.ts', 'lib.ts')));
	assert.equal(gate(measured, base).pass, false, 'without the rename every function is new');
	const renames = new Map([['packages/p/src/lib.ts', 'packages/p/src/moved.ts']]);
	const g = gate(measured, base, [], { renames });
	assert.equal(g.pass, true);
	assert.equal(g.new_unmeasured.length, 0);

	const bad = gate(measured, base, [], {
		renames,
		unreadable: [{ file: 'packages/p/src/new.ts', error: 'cannot parse | here' }]
	});
	assert.equal(bad.pass, false);
	const md = render_gate(bad);
	assert.ok(md.includes('1 new file Heisenbench could not read'), md);
	assert.ok(md.includes('cannot parse \\| here'), md);
});

test('the gate: an old callback is not new when a new one comes before it, or when its own code changed', () => {
	const ids = (source: string): { inv: ReturnType<typeof source_inventory>; ids: string[] } => {
		const root = temp_dir('heisenbench-gate-');
		write_files(root, { 'src/lower.ts': source });
		const inv = source_inventory(root, [join(root, 'src/lower.ts')]);
		return { inv, ids: inv.functions.map((f) => f.id) };
	};
	const base = ids(`export function lower(xs: number[], ys: string[]) {
	ys.sort((a, b) => a.localeCompare(b));
	return xs.map((x) => x + 1);
}
`);
	// a sort added before the old one, and the old map callback edited
	const head = ids(`export function lower(xs: number[], ys: string[]) {
	xs.sort((a, b) => a - b);
	ys.sort((a, b) => a.localeCompare(b));
	return xs.map((x) => x * 2 + 1);
}
`);
	const old_sort = base.ids.find((id) => id.includes('sort:0'))!;
	assert.ok(head.ids.includes(old_sort), 'the old sort callback keeps its id');
	const g = gate(measurement_sources(head.inv, new Set()), new Set(base.ids));
	assert.deepEqual(
		g.new_unmeasured.map((f) => [context_path(f.path), f.line]),
		[['lower > sort:0', 2]],
		'only the added sort is new'
	);
	assert.deepEqual(g.old_unmeasured.map((f) => context_path(f.path)).sort(), [
		'lower',
		'lower > map:0',
		'lower > sort:0'
	]);
	// an exemption may name a place: it covers the callbacks there through their edits
	const place = gate(measurement_sources(head.inv, new Set()), new Set(base.ids), [
		{ id: 'src/lower.ts > lower > sort:0', reason: 'comparators' }
	]);
	assert.equal(place.pass, true);
	assert.equal(place.exempted.length, 2);
});

test('an exemption that names only a file exempts none of its functions and is listed as naming no function', () => {
	const root = temp_dir('heisenbench-gate-');
	write_files(root, { 'p/lib.ts': LIB });
	const measured = measurement_sources(source_inventory(root, [join(root, 'p/lib.ts')]), new Set());
	const g = gate(measured, new Set(), [{ id: 'p/lib.ts', reason: 'the whole file' }]);
	assert.deepEqual(g.exempted, []);
	assert.equal(g.new_unmeasured.length, measured.length);
	assert.equal(g.pass, false);
	assert.deepEqual(
		g.exemptions.unmatched.map((e) => e.id),
		['p/lib.ts']
	);
	// the same file's function and its nested closure are still exempt by the function's name
	const fn = gate(measured, new Set(), [{ id: 'p/lib.ts > arrow', reason: 'startup' }]);
	assert.deepEqual(
		fn.exempted.map((f) => context_path(f.path)),
		['arrow', 'arrow > map:0']
	);
});

test('the gate refuses two exemptions with the same id, and names the id', () => {
	const root = temp_dir('heisenbench-gate-');
	write_files(root, { 'p/lib.ts': LIB });
	const measured = measurement_sources(source_inventory(root, [join(root, 'p/lib.ts')]), new Set());
	const twice = (b: { reason: string; nested?: boolean }) => () =>
		gate(measured, new Set(), [
			{ id: 'p/lib.ts > arrow', reason: 'startup' },
			{ id: 'p/lib.ts > arrow', ...b }
		]);
	const message = /two exemptions name "p\/lib\.ts > arrow"/;
	// a different `nested` or reason would be dropped without a word; the same one is still a mistake
	assert.throws(twice({ reason: 'startup', nested: false }), message);
	assert.throws(twice({ reason: 'another reason' }), message);
	assert.throws(twice({ reason: 'startup' }), message);
	// different ids in one list are fine
	assert.doesNotThrow(() =>
		gate(measured, new Set(), [
			{ id: 'p/lib.ts > arrow', reason: 'startup' },
			{ id: 'p/lib.ts > nothing', reason: 'unused' }
		])
	);
});

test('merge_records: one record per function, samples deduplicated, conflicts counted', () => {
	const a = rec('m > f', 2);
	const b = rec('m > f', 3);
	b.samples[0] = { args: [0], this_value: undefined, out: 'other' };
	const [r] = merge_records([[a], [b]]);
	assert.equal(r.calls, 5);
	assert.equal(r.samples.length, 3);
	assert.equal(r.inconsistent, 1);
});

test('the gate tells an exemption that names no function from one whose function is measured now', () => {
	const root = temp_dir('heisenbench-gate-');
	write_files(root, { 'packages/p/src/lib.ts': LIB });
	const inv = source_inventory(root, [join(root, 'packages/p/src/lib.ts')]);
	const m = 'packages/p/src/lib.ts > ';
	const measured = measurement_sources(inv, bench_reached([report_with([m + 'benched'])]));
	const g = gate(measured, new Set(inv.functions.map((f) => f.id)), [
		{ id: m + 'benched', reason: 'measured now' },
		{ id: m + 'nothing', reason: 'still unmeasured' },
		{ id: m + 'typo', reason: 'names nothing' }
	]);
	assert.deepEqual(
		g.exemptions.measured.map((e) => e.id),
		[m + 'benched']
	);
	assert.deepEqual(
		g.exemptions.unmatched.map((e) => e.id),
		[m + 'typo']
	);
	const md = render_gate(g);
	assert.deepEqual(listed_under(md, UNMATCHED), [`- ${code(m + 'typo')}`], md);
	assert.deepEqual(listed_under(md, MEASURED), [`- ${code(m + 'benched')}`], md);
	assert.equal(listed_under(md, UNKNOWN), null, md);
});

const UNMATCHED = 'Exemptions that name no function (a typo, or the function is gone):';
const MEASURED =
	'Exemptions no longer needed: the function is measured now, or a closer exemption covers it (remove them):';
const UNKNOWN =
	'Exemptions in files Heisenbench could not read (the gate cannot tell whether they are still needed):';

/** The list items printed right under `heading` in the gate's Markdown, or null with no such heading. */
function listed_under(md: string, heading: string): string[] | null {
	const blocks = md.split('\n\n');
	const at = blocks.indexOf(heading);
	if (at === -1) return null;
	return (blocks[at + 1] ?? '').split('\n').filter((l) => l.startsWith('- '));
}

test('the gate puts a place exemption whose function is measured now with the measured exemptions', () => {
	const root = temp_dir('heisenbench-gate-');
	write_files(root, { 'packages/p/src/lib.ts': LIB });
	const inv = source_inventory(root, [join(root, 'packages/p/src/lib.ts')]);
	const m = 'packages/p/src/lib.ts > ';
	const closure = inv.functions.find((f) => context_path(f.path) === 'arrow > map:0')!.id;
	assert.notEqual(closure, m + 'arrow > map:0', 'the closure id carries a shape hash');
	const ids = new Set(inv.functions.map((f) => f.id));
	const measured = measurement_sources(inv, bench_reached([report_with([closure])]));
	const g = gate(measured, ids, [{ id: m + 'arrow > map:0', reason: 'a place' }]);
	assert.deepEqual(
		g.exemptions.measured.map((e) => e.id),
		[m + 'arrow > map:0']
	);
	assert.deepEqual(g.exemptions.unmatched, []);
	assert.deepEqual(listed_under(render_gate(g), MEASURED), [`- ${code(m + 'arrow > map:0')}`]);

	// unmeasured, but its own exact-id exemption covers it first: the place exemption is not needed
	const covered = gate(measurement_sources(inv, new Set()), ids, [
		{ id: closure, reason: 'exact' },
		{ id: m + 'arrow > map:0', reason: 'a place' }
	]);
	assert.deepEqual(
		covered.exempted.map((f) => [f.id, f.exemption]),
		[[closure, 'exact']]
	);
	assert.deepEqual(
		covered.exemptions.measured.map((e) => e.id),
		[m + 'arrow > map:0']
	);
});

// an object passed to a call (`trustedFlights:0`) and an object literal (`routes > home`) are places
// that hold functions without being functions themselves
const NESTED = `declare function trustedFlights(o: object): void;
trustedFlights({
	load(): number[] {
		return [1, 2].map((k) => k * 2);
	}
});
export const routes = {
	home: {
		get: () => 1
	}
};
`;

test('an exemption naming an enclosing place that is not a function is listed as measured once its functions are, and a typo still names nothing', () => {
	const root = temp_dir('heisenbench-gate-');
	write_files(root, { 'p/nest.ts': NESTED });
	const inv = source_inventory(root, [join(root, 'p/nest.ts')]);
	const m = 'p/nest.ts > ';
	assert.deepEqual(inv.functions.map((f) => context_path(f.id)).sort(), [
		m + 'routes > home > get',
		m + 'trustedFlights:0 > load',
		m + 'trustedFlights:0 > load > map:0'
	]);
	const ids = new Set(inv.functions.map((f) => f.id));
	const exemptions = [
		{ id: m + 'trustedFlights:0', reason: 'a call site, two levels over map:0' },
		{ id: m + 'routes', reason: 'two levels over get' },
		{ id: m + 'routes > home', reason: 'one level over get' },
		{ id: m + 'routez', reason: 'a typo' }
	];
	// while the functions are unmeasured, the enclosing places cover them
	const unmeasured = gate(measurement_sources(inv, new Set()), ids, exemptions);
	assert.equal(unmeasured.exempted.length, 3);
	assert.deepEqual(unmeasured.new_unmeasured, []);
	assert.deepEqual(
		unmeasured.exemptions.unmatched.map((e) => e.id),
		[m + 'routez']
	);
	// once every function is measured, the same places are no longer needed: not typos
	const measured = measurement_sources(inv, bench_reached([report_with([...ids])]));
	const g = gate(measured, ids, exemptions);
	assert.deepEqual(g.exempted, []);
	assert.deepEqual(
		g.exemptions.measured.map((e) => e.id),
		[m + 'trustedFlights:0', m + 'routes', m + 'routes > home']
	);
	assert.deepEqual(
		g.exemptions.unmatched.map((e) => e.id),
		[m + 'routez']
	);
	assert.deepEqual(listed_under(render_gate(g), UNMATCHED), [`- ${code(m + 'routez')}`]);
	// `nested: false` on a place that is no function covers nothing, measured or not
	const own_only = { id: m + 'routes', reason: 'own only', nested: false };
	for (const ms of [measurement_sources(inv, new Set()), measured]) {
		const r = gate(ms, ids, [own_only]);
		assert.deepEqual(r.exempted, []);
		assert.deepEqual(
			r.exemptions.unmatched.map((e) => e.id),
			[m + 'routes']
		);
	}
});

const BROKEN = 'export function broken( {\n\treturn 1;\n}\n';

test('the gate lists an exemption in a file it could not read as unknown, not as a typo', () => {
	const root = temp_dir('heisenbench-gate-');
	write_files(root, { 'p/lib.ts': LIB, 'p/bad.ts': BROKEN });
	const inv = source_inventory(root, [join(root, 'p/lib.ts'), join(root, 'p/bad.ts')]);
	assert.deepEqual(
		inv.errors.map((e) => e.file),
		['p/bad.ts']
	);
	const measured = measurement_sources(inv, new Set());
	const ids = new Set(inv.functions.map((f) => f.id));
	const g = gate(
		measured,
		ids,
		[
			{ id: 'p/bad.ts > broken', reason: 'in a file nothing reads' },
			{ id: 'p/lib.ts > typo', reason: 'names nothing' }
		],
		{ inventory_errors: inv.errors }
	);
	assert.deepEqual(
		g.exemptions.unknown.map((e) => [e.id, e.file]),
		[['p/bad.ts > broken', 'p/bad.ts']]
	);
	assert.deepEqual(
		g.exemptions.unmatched.map((e) => e.id),
		['p/lib.ts > typo']
	);
	// which unreadable files fail the gate is a separate rule: only `unreadable` does that
	assert.deepEqual(g.unreadable, []);
	assert.equal(g.pass, true);
	const md = render_gate(g);
	assert.deepEqual(
		listed_under(md, UNKNOWN),
		[`- ${code('p/bad.ts > broken')}: ${code('p/bad.ts')} could not be read`],
		md
	);
	assert.deepEqual(listed_under(md, UNMATCHED), [`- ${code('p/lib.ts > typo')}`], md);
	// a caller that passes only `unreadable`, as before `inventory_errors` existed, gets the same answer
	const old = gate(
		measured,
		ids,
		[{ id: 'p/bad.ts > broken', reason: 'in a file nothing reads' }],
		{
			unreadable: inv.errors
		}
	);
	assert.deepEqual(
		old.exemptions.unknown.map((e) => [e.id, e.file]),
		[['p/bad.ts > broken', 'p/bad.ts']]
	);
	assert.deepEqual(old.exemptions.unmatched, []);
});

test('heisenbench unmeasured tells the gate about a file that was unreadable on the base too', async () => {
	const dir = temp_dir('heisenbench-gate-');
	const error = { file: 'p/bad.ts', error: 'cannot parse' };
	const inv = { functions: [], errors: [error], contracts: [] };
	writeFileSync(join(dir, 'head.json'), JSON.stringify(inv));
	writeFileSync(join(dir, 'base.json'), JSON.stringify(inv));
	writeFileSync(
		join(dir, 'unmeasured.json'),
		JSON.stringify({ exempt: [{ id: 'p/bad.ts > broken', reason: 'old' }] })
	);
	const flags = new Map([
		['inventory', join(dir, 'head.json')],
		['base-inventory', join(dir, 'base.json')],
		['exempt', join(dir, 'unmeasured.json')],
		['out', join(dir, 'gate.json')]
	]);
	const log = console.log;
	console.log = () => {};
	let exit: number | null;
	try {
		exit = await coverage_command('unmeasured', [], flags);
	} finally {
		console.log = log;
	}
	const g = JSON.parse(readFileSync(join(dir, 'gate.json'), 'utf8'));
	assert.deepEqual(
		g.exemptions.unknown.map((e: { id: string; file: string }) => [e.id, e.file]),
		[['p/bad.ts > broken', 'p/bad.ts']]
	);
	assert.deepEqual(g.exemptions.unmatched, []);
	// unreadable on the base too: listed for the exemption, still not a failure (rule unchanged)
	assert.deepEqual(g.unreadable, []);
	assert.equal(exit, 0);
});
