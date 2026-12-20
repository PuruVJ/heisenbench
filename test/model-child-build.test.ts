import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { CONFIG_FILE } from '../src/config.ts';
import { BUILD_ENV, internal_env, set_internal_env } from '../src/loader/internal-env.ts';
import { child_env } from '../src/proc.ts';
import { build_for, type BuildSettings } from '../src/transform/env.ts';
import { temp_dir, write_files } from './helpers.ts';

/*
 * A model of how build settings reach child processes when several entries run at once in one
 * process, on different roots. It checks this promise of the README ("Config"):
 *
 *   "The API works the same way: a function given a root (`runBenches`, `measureLayers`,
 *   `registerHeisenbench`, `engineHealth`, `runGrowth`, ...) builds the code with the config of
 *   that root, wherever the process runs. Two calls on two roots at once, in one process, each
 *   build with their own root's config, in every process they start."
 *
 * Property: every child an entry starts gets, in its environment (HEISENBENCH_BUILD), the build
 * settings of that entry's own root (or the command's, when a command set them), whatever the
 * other entries did before it. A child its entry starts with `build: null` (no root of the
 * caller's: a receipt's scratch tree, upstream's standalone reproduction) gets none at all, not
 * the command's and not one left in the environment its caller passed.
 *
 * The model. Each entry is the list of its real steps, as read from its code: the code between
 * two awaits runs as one step, and nothing else of this process runs inside a step. An entry's steps:
 *
 *   engineHealth (src/engine/health.ts engine_health): start, then the list child, then one child
 *     per case. `start` is the code before the first await: `build_for(root)` is read there.
 *   measureLayers (src/measure/index.ts measure_layers): start, then one layer child per layer
 *     (time, bytes, leaks), each after the last one ended.
 *   makeReceipt (src/receipt/count.ts count_tree): start, the listing child (`inherit: false`),
 *     a recount child; both `build: null`.
 *   draftUpstream's reproduction (src/upstream/index.ts standalone_options): start, the repro
 *     script, its own `heisenbench run`; both `build: null`, `inherit: false`.
 *
 * A step that starts a child calls the real `child_env` (src/proc.ts), the function run_process
 * builds every child's environment with, and the real `build_for` (src/transform/env.ts) reads
 * real config files on disk. Every child is passed an environment that already holds a stale
 * HEISENBENCH_BUILD (one a caller copied), which the child must not keep. The scheduler runs every
 * interleaving of the entries' steps (every order that keeps each entry's own steps in order) and
 * checks the property at each child.
 *
 * Bounds, each run twice (with no command settings, and with a command's), each interleaving
 * from a fresh state:
 *   - engineHealth on root A, engineHealth on root B (the round 3 repro), measureLayers on root C:
 *     3 + 3 + 4 steps, 10! / (3! 3! 4!) = 4,200 interleavings;
 *   - engineHealth on root A, makeReceipt, draftUpstream's reproduction: 3 + 3 + 3 steps,
 *     9! / (3! 3! 3!) = 1,680 interleavings.
 *
 * What it cannot see:
 *   - the entries' real code: each entry's steps are written by hand in this file, from reading
 *     it; engine_health, measure_layers, count_tree and draft_upstream are not run. An await or a
 *     spawn added to one of them is not seen here until its steps here are changed too;
 *   - the children themselves: that a child reads HEISENBENCH_BUILD and builds with it is checked
 *     end to end (test/config-root.test.ts, two roots at once), and that a receipt's children
 *     and upstream's reproduction get none of a command's (test/standalone-children.test.ts);
 *   - an entry that spawns without run_process: none does (a spawn without `build` is a type
 *     error in run_process, run_child and recount); `supervise` and the verify commands start the
 *     CLI, which reads its own config;
 *   - loaders in this process (runBenches, runGrowth, runSearch, replayRecords,
 *     registerHeisenbench, heisenbench/hooks): one root per process, and a second root is refused
 *     by the guard they share (src/loader/one-root.ts); checked end to end, every ordered pair;
 *   - a config file that changes while an entry runs (each entry reads it once, at start);
 *   - more than three entries, or more children per entry: each step only reads the entry's own
 *     value and the real functions, so more of the same adds no new order of reads and writes.
 *
 * Planted bugs, each of which the model must fail, printing the interleaving:
 *   - the design this replaced: each entry writes its root's settings to one value of the
 *     process at start, and a child reads that value when it starts;
 *   - with_internal_env keeps this process's HEISENBENCH_BUILD (the command's) over the one passed
 *     (fails for a `build: null` child, with a command's settings);
 *   - with_internal_env does not drop HEISENBENCH_BUILD for `build: null`, so the stale one in the
 *     environment its caller passed reaches the child.
 * The two with_internal_env bugs are written here as wrappers of the real child_env that put the
 * wrong HEISENBENCH_BUILD back.
 */

interface Ctx {
	/** null: an entry with no root of the caller's (its children get `build: null`). */
	root: string | null;
	/** What the entry read at start (the design under test decides what to keep). */
	build: BuildSettings | null;
}

/** How settings get from an entry's start to its children. */
interface Design {
	name: string;
	start(ctx: Ctx, shared: { build: BuildSettings | null }): void;
	/** The settings handed to run_process for a child of this entry. */
	child(ctx: Ctx, shared: { build: BuildSettings | null }): BuildSettings | null;
	/** The child's environment from what run_process is given (default: the real child_env). */
	env?: typeof child_env;
}

/** The design in the code: each entry keeps what it read, and passes it to each child. */
const EXPLICIT: Design = {
	name: 'explicit (each entry passes its own)',
	start(ctx) {
		ctx.build = ctx.root === null ? null : build_for(ctx.root);
	},
	child(ctx) {
		return ctx.build;
	}
};

/** Planted: one value of the process, written at start, read when a child starts. */
const SHARED: Design = {
	name: 'shared (one process-wide setting, read at spawn)',
	start(ctx, shared) {
		if (ctx.root !== null) shared.build = build_for(ctx.root);
	},
	child(ctx, shared) {
		return ctx.root === null ? null : shared.build;
	}
};

/** Planted: with_internal_env keeps this process's HEISENBENCH_BUILD over the one passed. */
const KEEPS_OWN: Design = {
	...EXPLICIT,
	name: "keeps this process's HEISENBENCH_BUILD over the passed one",
	env(o) {
		const env = child_env(o);
		const own = internal_env(BUILD_ENV);
		return own === undefined ? env : { ...env, [BUILD_ENV]: own };
	}
};

/** Planted: with_internal_env does not drop HEISENBENCH_BUILD for `build: null`. */
const NULL_KEEPS_PASSED: Design = {
	...EXPLICIT,
	name: 'does not drop HEISENBENCH_BUILD for build: null',
	env(o) {
		const env = child_env(o);
		const passed = o.env?.[BUILD_ENV];
		return o.build === null && passed !== undefined ? { ...env, [BUILD_ENV]: passed } : env;
	}
};

interface Child {
	name: string;
	/** false: started with `inherit: false` (none of the command's conditions, alias, svelte). */
	inherit?: false;
}

interface Entry {
	name: string;
	/** null: no root of the caller's; each child is started with `build: null`. */
	root: string | null;
	/** The steps after `start`: each starts one child. */
	children: Child[];
}

interface Roots {
	a: string;
	b: string;
	c: string;
}

let made: Roots | null = null;

/** Three roots with configs that say three different things, and a fourth folder (this process's cwd is elsewhere). */
function roots(): Roots {
	if (made) return made;
	const top = temp_dir('hb-model-');
	const config = (mode: string) =>
		`import { defineConfig } from 'heisenbench/config';\nexport default defineConfig({ importMetaEnv: { MODE: '${mode}' }, define: { __ROOT__: '"${mode}"' } });\n`;
	write_files(top, {
		'.git/HEAD': 'ref: refs/heads/main\n',
		[`a/${CONFIG_FILE}`]: config('A'),
		[`b/${CONFIG_FILE}`]: config('B'),
		[`c/${CONFIG_FILE}`]: config('C')
	});
	made = { a: join(top, 'a'), b: join(top, 'b'), c: join(top, 'c') };
	return made;
}

const kids = (...names: string[]): Child[] => names.map((name) => ({ name }));

function entries(r: Roots): Entry[] {
	return [
		{ name: 'engineHealth(A)', root: r.a, children: kids('list child', 'case child') },
		{ name: 'engineHealth(B)', root: r.b, children: kids('list child', 'case child') },
		{
			name: 'measureLayers(C)',
			root: r.c,
			children: kids('time child', 'bytes child', 'leaks child')
		}
	];
}

/** One entry on a root, and two whose children get `build: null`. */
function null_entries(r: Roots): Entry[] {
	return [
		{ name: 'engineHealth(A)', root: r.a, children: kids('list child', 'case child') },
		{
			name: 'makeReceipt(scratch tree)',
			root: null,
			children: [{ name: 'listing child', inherit: false }, { name: 'recount child' }]
		},
		{
			name: "draftUpstream's reproduction",
			root: null,
			children: [
				{ name: 'repro script', inherit: false },
				{ name: 'own heisenbench run', inherit: false }
			]
		}
	];
}

/** Every order of the steps that keeps each entry's own in order: each item names an entry. */
function* interleavings(left: number[]): Generator<number[]> {
	if (left.every((n) => n === 0)) {
		yield [];
		return;
	}
	for (let i = 0; i < left.length; i++) {
		if (left[i] === 0) continue;
		left[i]--;
		for (const rest of interleavings(left)) yield [i, ...rest];
		left[i]++;
	}
}

/** A HEISENBENCH_BUILD left in the environment a caller passes: no child may keep it. */
const STALE = JSON.stringify({ env: { MODE: 'STALE' }, define: { __ROOT__: '"STALE"' } });

/** What the child's environment says it builds with. */
function child_mode(design: Design, build: BuildSettings | null, c: Child): string {
	const env = (design.env ?? child_env)({ build, env: { [BUILD_ENV]: STALE }, inherit: c.inherit });
	const json = env[BUILD_ENV];
	if (json === undefined) return '(none)';
	const b = JSON.parse(json) as { env: { MODE: string }; define: { __ROOT__?: string } };
	return `${b.env.MODE}/${b.define.__ROOT__ ?? '-'}`;
}

interface Outcome {
	runs: number;
	checks: number;
	/** The shortest interleaving that broke the property (the first such, in the scheduler's order), as lines. */
	trace: string[] | null;
}

/** Run every interleaving under `design`; `want(entry)` is what each child of the entry must get. */
function explore(design: Design, list: Entry[], want: (e: Entry) => string): Outcome {
	let runs = 0;
	let checks = 0;
	let worst: string[] | null = null;
	for (const order of interleavings(list.map((e) => 1 + e.children.length))) {
		runs++;
		const shared = { build: null as BuildSettings | null };
		const ctx: Ctx[] = list.map((e) => ({ root: e.root, build: null }));
		const pc = list.map(() => 0);
		const trace: string[] = [];
		for (const i of order) {
			const e = list[i];
			const step = pc[i]++;
			if (step === 0) {
				design.start(ctx[i], shared);
				trace.push(
					`${trace.length + 1}. ${e.name}: start (${e.root === null ? 'no root: its children get build null' : "reads its root's settings"})`
				);
				continue;
			}
			const c = e.children[step - 1];
			const got = child_mode(design, design.child(ctx[i], shared), c);
			checks++;
			const ok = got === want(e);
			trace.push(
				`${trace.length + 1}. ${e.name}: starts its ${c.name}, which builds with ${got}${ok ? '' : ` (want ${want(e)})`}`
			);
			if (!ok) {
				if (worst === null || trace.length < worst.length) worst = trace;
				break;
			}
		}
	}
	return { runs, checks, trace: worst };
}

const MODE: Record<string, string> = {};
/** What a child of `e` must get with no command settings: its root's, or none. */
function own_root(e: Entry): string {
	return e.root === null ? '(none)' : MODE[e.root];
}

/** What a child of `e` must get when a command set its settings: the command's, or none. */
function command_or_none(e: Entry): string {
	return e.root === null ? '(none)' : 'CMD/"CMD"';
}

const COMMAND = JSON.stringify({ env: { MODE: 'CMD' }, define: { __ROOT__: '"CMD"' } });

test('model: every child gets the build settings of its own entry root, in every interleaving of three entries on three roots', () => {
	const r = roots();
	MODE[r.a] = 'A/"A"';
	MODE[r.b] = 'B/"B"';
	MODE[r.c] = 'C/"C"';
	const list = entries(r);
	const got = explore(EXPLICIT, list, own_root);
	assert.equal(got.trace, null, `${EXPLICIT.name} broke the property:\n${got.trace?.join('\n')}`);
	// the bound: every interleaving ran, and every child of each was checked
	assert.equal(got.runs, 4200);
	assert.equal(got.checks, 4200 * 7);
});

test("model: with a command that set its build settings, every child of every root gets the command's", () => {
	const r = roots();
	MODE[r.a] = 'A/"A"';
	MODE[r.b] = 'B/"B"';
	MODE[r.c] = 'C/"C"';
	set_internal_env(BUILD_ENV, COMMAND);
	try {
		const got = explore(EXPLICIT, entries(r), command_or_none);
		assert.equal(got.trace, null, got.trace?.join('\n') ?? '');
		assert.equal(got.runs, 4200);
	} finally {
		set_internal_env(BUILD_ENV, undefined);
	}
});

test('model: the planted bug (one process-wide setting read when a child starts) fails, with the interleaving that breaks it', (t) => {
	const r = roots();
	MODE[r.a] = 'A/"A"';
	MODE[r.b] = 'B/"B"';
	MODE[r.c] = 'C/"C"';
	const got = explore(SHARED, entries(r), own_root);
	assert.notEqual(got.trace, null, `${SHARED.name} passed: the property is vacuous`);
	const trace = got.trace!.join('\n');
	t.diagnostic(`${SHARED.name} fails:\n${trace}`);
	console.log(`${SHARED.name} fails:\n${trace}`);
	// the shortest order that breaks it: A starts, B starts, A's first child gets B's
	assert.deepEqual(got.trace, [
		"1. engineHealth(A): start (reads its root's settings)",
		"2. engineHealth(B): start (reads its root's settings)",
		'3. engineHealth(A): starts its list child, which builds with B/"B" (want A/"A")'
	]);
});

test('model: a child started with build null gets no build settings, in every interleaving with an entry on a root, with or without a command', () => {
	const r = roots();
	MODE[r.a] = 'A/"A"';
	const list = null_entries(r);
	const plain = explore(EXPLICIT, list, own_root);
	assert.equal(plain.trace, null, plain.trace?.join('\n') ?? '');
	assert.equal(plain.runs, 1680);
	assert.equal(plain.checks, 1680 * 6);
	set_internal_env(BUILD_ENV, COMMAND);
	try {
		const cmd = explore(EXPLICIT, list, command_or_none);
		assert.equal(cmd.trace, null, cmd.trace?.join('\n') ?? '');
		assert.equal(cmd.runs, 1680);
	} finally {
		set_internal_env(BUILD_ENV, undefined);
	}
});

test("model: the planted bug (this process's HEISENBENCH_BUILD kept over the passed one) fails for a build null child, with a command's settings", (t) => {
	const r = roots();
	MODE[r.a] = 'A/"A"';
	set_internal_env(BUILD_ENV, COMMAND);
	let got: Outcome;
	try {
		got = explore(KEEPS_OWN, null_entries(r), command_or_none);
	} finally {
		set_internal_env(BUILD_ENV, undefined);
	}
	assert.notEqual(got.trace, null, `${KEEPS_OWN.name} passed: the property is vacuous`);
	t.diagnostic(`${KEEPS_OWN.name} fails:\n${got.trace!.join('\n')}`);
	assert.deepEqual(got.trace, [
		'1. makeReceipt(scratch tree): start (no root: its children get build null)',
		'2. makeReceipt(scratch tree): starts its listing child, which builds with CMD/"CMD" (want (none))'
	]);
});

test('model: the planted bug (HEISENBENCH_BUILD not dropped for build null) fails: the stale one its caller passed reaches the child', (t) => {
	const r = roots();
	MODE[r.a] = 'A/"A"';
	const got = explore(NULL_KEEPS_PASSED, null_entries(r), own_root);
	assert.notEqual(got.trace, null, `${NULL_KEEPS_PASSED.name} passed: the property is vacuous`);
	t.diagnostic(`${NULL_KEEPS_PASSED.name} fails:\n${got.trace!.join('\n')}`);
	assert.deepEqual(got.trace, [
		'1. makeReceipt(scratch tree): start (no root: its children get build null)',
		'2. makeReceipt(scratch tree): starts its listing child, which builds with STALE/"STALE" (want (none))'
	]);
});
