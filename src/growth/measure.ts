import { relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cases, set_current_file } from '../bench.ts';
import type { BenchCase } from '../bench.ts';
import { import_bench_file } from '../fresh.ts';
import { register_heisenbench } from '../loader/register.ts';
import type { LoaderConfig } from '../loader/register.ts';
import { get_runtime, same_counts } from '../runtime/index.ts';
import type { Runtime, Snapshot } from '../runtime/index.ts';
import { Builtins } from '../runtime/builtins.ts';
import { Determinism } from '../runtime/determinism.ts';
import type { IoMode } from '../runtime/determinism.ts';
import {
	outside_callback_error,
	outside_flushed,
	outside_settled,
	outside_stuck_error,
	outside_unsettled_error
} from '../runtime/outside.ts';
import { one_line } from '../report.ts';
import type { LoadError } from '../report.ts';
import type { CaseWatch } from '../cache/index.ts';
import { canonical_path } from '../canonical.ts';
import { claim_root } from '../loader/one-root.ts';

/*
 * Counting a case on an input of our choosing (growth and slow-input search). The case runs in the
 * same deterministic window as `heisenbench run` (frozen clock, seeded random, fake timers, priced
 * built-ins); only the input differs: it is handed in instead of coming from the case's setup.
 */

const LOADER = Symbol.for('heisenbench.measure.loader');

export interface LoadOptions {
	files: string[];
	root?: string;
	deps?: LoaderConfig['deps'];
	svelte?: LoaderConfig['svelte'];
	filter?: string;
	/** Only the cases with exactly these names (a receipt grows each case in a process of its own). */
	names?: readonly string[];
	log?: (line: string) => void;
}

/** Register the counting loader, once per process; the run root. */
export function register_loader(opts: Pick<LoadOptions, 'root' | 'deps' | 'svelte'>): string {
	const root = canonical_path(opts.root ?? process.cwd());
	// one process measures one root, whichever entry claimed it first (loader/one-root.ts)
	claim_root(root);
	const g = globalThis as unknown as Record<symbol, string | undefined>;
	if (g[LOADER] === undefined) {
		register_heisenbench({ root, deps: opts.deps, svelte: opts.svelte });
		g[LOADER] = root;
	}
	return root;
}

/**
 * What importing bench files gave: every case they define, and every file that did not load.
 * One file that does not load costs only its own cases, and is never dropped: a command that
 * reads bench files puts `failed` in its report and exits 1 when it is not empty.
 */
export interface Loaded {
	cases: BenchCase[];
	failed: LoadError[];
}

/** Import bench files (paths relative to the cwd or absolute). */
export async function import_cases(
	files: readonly string[],
	root: string,
	log: (line: string) => void = console.error
): Promise<Loaded> {
	const start = cases().length;
	const failed: LoadError[] = [];
	for (const f of files) {
		const abs = resolve(root, f);
		const file = relative(root, abs).split(sep).join('/');
		set_current_file(file);
		try {
			await import_bench_file(pathToFileURL(abs).href);
		} catch (e) {
			log(`FAILED   ${file}: ${one_line(e)}`);
			failed.push({ file, error: one_line(e) });
		}
	}
	return { cases: cases().slice(start), failed };
}

/** Register the counting loader (once per process) and import the bench files. */
export async function load_cases(opts: LoadOptions): Promise<Loaded> {
	const root = register_loader(opts);
	const loaded = await import_cases(
		opts.files.map((f) => resolve(f)),
		root,
		opts.log ?? console.error
	);
	let list = loaded.cases;
	if (opts.filter) list = list.filter((c) => c.name.includes(opts.filter!));
	if (opts.names) {
		const wanted = new Set(opts.names);
		list = list.filter((c) => wanted.has(c.name));
	}
	return { cases: list, failed: loaded.failed };
}

export class Measurer {
	rt: Runtime;
	builtins: Builtins;
	det: Determinism;
	/** Incremental counting watches what each run ran (cache/capture.ts). */
	watch?: CaseWatch;
	/**
	 * A fresh copy of a case (fresh.ts), taken before each run of `steps`: its module state starts
	 * empty, so what an earlier case or size left in a memo or a lazily built table cannot make
	 * this run cheaper. None: every run shares the copy the bench file loaded.
	 */
	fresh?: (c: BenchCase) => Promise<BenchCase>;

	/** `root`: the run root, shown as VIRTUAL_ROOT inside the window (determinism.ts). */
	constructor(root?: string) {
		this.rt = get_runtime();
		this.builtins = new Builtins(this.rt);
		this.det = new Determinism({ root: canonical_path(root ?? process.cwd()) });
	}

	/**
	 * One run of `c` on `ctx`. Throws what the case throws; past `cap` steps, a StepCapError (the
	 * input makes it run forever, or close to it).
	 */
	async once(c: BenchCase, ctx: unknown, mode: IoMode, cap = Infinity): Promise<Snapshot> {
		const { rt, det, builtins } = this;
		// no await between setup and this check, as in runner.ts
		const settling = outside_settled();
		if (settling && !(await settling)) {
			if (c.teardown) await c.teardown(ctx);
			throw outside_unsettled_error();
		}
		this.watch?.before_window();
		rt.reset();
		rt.cap = cap;
		det.open(mode, rt);
		builtins.install();
		let failure: unknown = null;
		try {
			let finished = false;
			const work = Promise.resolve()
				.then(() => c.fn(ctx))
				.finally(() => {
					finished = true;
				});
			work.catch(() => {});
			const settled = await det.settle(() => finished);
			if (settled.stuck) throw outside_stuck_error();
			await work;
		} catch (e) {
			failure = e;
		} finally {
			rt.cap = Infinity;
			builtins.uninstall();
			det.close();
		}
		if (mode === 'replay' && det.foreign_steps > 0)
			failure ??= outside_callback_error(c.name, c.file);
		// a total that is not exact fails the case like a throw, and teardown still runs
		let snap: Snapshot | null = null;
		try {
			snap = rt.snapshot();
		} catch (e) {
			failure ??= e;
		}
		if (snap) this.watch?.after_window(snap);
		// held outside callbacks run before teardown, as in runner.ts
		await outside_flushed();
		if (c.teardown) await c.teardown(ctx);
		det.drain_finalizers();
		if (failure || !snap) throw failure;
		return snap;
	}

	/**
	 * Steps of `c` on inputs from `make` (called before every run, outside the window): a recording
	 * run, then two measured runs that must count exactly the same.
	 */
	async steps(
		c: BenchCase,
		make: (c: BenchCase) => unknown,
		cap = Infinity
	): Promise<{ steps: number; stable: boolean; snap: Snapshot }> {
		const run = async (mode: IoMode): Promise<Snapshot> => {
			const cc = this.fresh ? await this.fresh(c) : c;
			return this.once(cc, await make(cc), mode, cap);
		};
		await run('record');
		const a = await run('replay');
		const b = await run('replay');
		return { steps: a.steps, stable: same_counts(a, b), snap: a };
	}
}
