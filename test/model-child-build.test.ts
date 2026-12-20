import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { CONFIG_FILE } from '../src/config.ts';
import { BUILD_ENV, set_internal_env } from '../src/loader/internal-env.ts';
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
 * other entries did before it.
 *
 * The model. Each entry is the list of its real steps: the code between two awaits runs as one
 * step, and nothing else of this process runs inside a step. An entry's steps:
 *
 *   engineHealth (src/engine/health.ts engine_health): start, then the list child, then one child
 *     per case. `start` is the code before the first await: `build_for(root)` is read there.
 *   measureLayers (src/measure/index.ts measure_layers): start, then one layer child per layer
 *     (time, bytes, leaks), each after the last one ended.
 *
 * A step that starts a child calls the real `child_env` (src/proc.ts), the function run_process
 * builds every child's environment with, and the real `build_for` (src/transform/env.ts) reads
 * real config files on disk. The scheduler runs every interleaving of the entries' steps
 * (every order that keeps each entry's own steps in order) and checks the property at each child.
 *
 * Bound: three entries at once, engineHealth on root A, engineHealth on root B (the round 3
 * repro), measureLayers on root C; 3 + 3 + 4 steps, so 10! / (3! 3! 4!) = 4,200 interleavings,
 * each run from a fresh state. Run twice: with no command settings, and with a command's.
 *
 * What it cannot see:
 *   - the children themselves: that a child reads HEISENBENCH_BUILD and builds with it is checked
 *     end to end (test/config-root.test.ts, two roots at once);
 *   - an entry that spawns without run_process: none does (a spawn without `build` is a type
 *     error in run_process, run_child and recount); `supervise` and the verify commands start the
 *     CLI, which reads its own config;
 *   - loaders in this process (registerHeisenbench, runBenches, replayRecords): they are one root
 *     per process, and a second root is refused; checked end to end;
 *   - a config file that changes while an entry runs (each entry reads it once, at start);
 *   - more than three entries, or more children per entry: each step only reads the entry's own
 *     value and the real functions, so more of the same adds no new order of reads and writes.
 *
 * Planted bug: the design this replaced. Each entry writes its root's settings to one value of
 * the process at start, and a child reads that value when it starts. The model must fail it and
 * print the interleaving.
 */

interface Ctx {
	root: string;
	/** What the entry read at start (the design under test decides what to keep). */
	build: BuildSettings | null;
}

/** How settings get from an entry's start to its children. */
interface Design {
	name: string;
	start(ctx: Ctx, shared: { build: BuildSettings | null }): void;
	/** The settings handed to run_process for a child of this entry. */
	child(ctx: Ctx, shared: { build: BuildSettings | null }): BuildSettings | null;
}

/** The design in the code: each entry keeps what it read, and passes it to each child. */
const EXPLICIT: Design = {
	name: 'explicit (each entry passes its own)',
	start(ctx) {
		ctx.build = build_for(ctx.root);
	},
	child(ctx) {
		return ctx.build;
	}
};

/** The planted bug: one value of the process, written at start, read when a child starts. */
const SHARED: Design = {
	name: 'shared (one process-wide setting, read at spawn)',
	start(ctx, shared) {
		shared.build = build_for(ctx.root);
	},
	child(_ctx, shared) {
		return shared.build;
	}
};

interface Entry {
	name: string;
	root: string;
	/** The steps after `start`: each starts one child. */
	children: string[];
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

function entries(r: Roots): Entry[] {
	return [
		{ name: 'engineHealth(A)', root: r.a, children: ['list child', 'case child'] },
		{ name: 'engineHealth(B)', root: r.b, children: ['list child', 'case child'] },
		{ name: 'measureLayers(C)', root: r.c, children: ['time child', 'bytes child', 'leaks child'] }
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

/** What the child's environment says it builds with. */
function child_mode(build: BuildSettings | null): string {
	const env = child_env({ build, env: {} });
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
				trace.push(`${trace.length + 1}. ${e.name}: start (reads its root's settings)`);
				continue;
			}
			const got = child_mode(design.child(ctx[i], shared));
			checks++;
			const ok = got === want(e);
			trace.push(
				`${trace.length + 1}. ${e.name}: starts its ${e.children[step - 1]}, which builds with ${got}${ok ? '' : ` (want ${want(e)})`}`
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
function own_root(e: Entry): string {
	return MODE[e.root];
}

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
	set_internal_env(
		BUILD_ENV,
		JSON.stringify({ env: { MODE: 'CMD' }, define: { __ROOT__: '"CMD"' } })
	);
	try {
		const got = explore(EXPLICIT, entries(r), () => 'CMD/"CMD"');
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
