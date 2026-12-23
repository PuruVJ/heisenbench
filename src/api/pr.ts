import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';
import { check_keys, find_config, glob_benches, is_config_key } from '../config.ts';
import type { FoundConfig, HeisenbenchConfig } from '../config.ts';
import { canonical_path } from '../canonical.ts';
import { markdown_blocks } from '../diff/markdown.ts';
import type { DiffResult } from '../diff/index.ts';
import { ConfigError } from '../usage.ts';
import { job_end, merge_side } from '../pr/merge.ts';
import type { FileEnd, JobEnd, RunEnd, Side } from '../pr/merge.ts';
import { run_pool } from '../pr/pool.ts';
import { DIFF_SCHEMA, PR_SCHEMA, complete, sorted_files, write_out } from '../pr/result.ts';
import type { PrBase, PrDiff, PrHead, PrLayer, PrResult, PrSelection } from '../pr/result.ts';
import { DEFAULT_MAX_CHARS, MIN_MAX_CHARS, render_section } from '../pr/section.ts';
import { affected_files, select_benches } from '../pr/select.ts';
import type { AffectedRun } from '../pr/select.ts';
import { checkout_tree, dirty, git, git_env, pick_install } from '../pr/tree.ts';
import { affected } from './affected.ts';
import { diff } from './diff.ts';
import { HeisenbenchError, code_of } from './errors.ts';
import type { RunEvent } from './events.ts';
import { on_process_exit, start_child } from './launch.ts';
import { merge_inline, run_command } from './run.ts';

/*
 * `pr`: a change counted in one call (formal/PrPool.tla, model 4). In order:
 *
 *   affected  which bench files the change reaches, from the two commits (api/affected.ts); not
 *             with `all`, or when the working tree has changes not committed
 *   trees     the head is the working tree when `head` is its commit, else a tree written from
 *             git (head-tree); the base is `merge-base(base, head)`, written from git (base-tree)
 *             or given (`baseDir`); a tree written from git is a throwaway repository that reads
 *             the real one's objects (pr/tree.ts)
 *   install   each written tree, with `pr.install` or the command its lockfile picks
 *   select    the bench files to run (pr/select.ts); when `affected` saw the whole change and it
 *             reaches none, no tree is written and nothing installs
 *   counts    each bench file on each side is a job: `run` with that one file, in a child of its
 *             own, `limits.run.timeoutMs` (10 minutes when unset) as its limit; at most `jobs` at
 *             once (pr/pool.ts); `budgetMs` for all of them
 *   merge     each side's reports in file order (pr/merge.ts), compared by `diff`, and the capped
 *             section (pr/section.ts)
 *
 * One stop signal: the caller's `signal`, an `onEvent` that throws, `limits.pr` and the budget all
 * abort it, which kills every running child; no step and no job starts after it. An abort or the
 * limit rejects; the budget only cuts the counts short. `finally` removes every tree written,
 * once no process runs (the pool resolves only then).
 */

/** The steps of {@link pr}, in order. A step with nothing to do sends no event. */
export type PrStep = 'affected' | 'head-tree' | 'base-tree' | 'install' | 'counts' | 'merge';

/**
 * What `pr` reports while it works, through `onEvent`: each step's start and end; the events of
 * each job's `run`, with its side and bench file; and the install's `output`, with its side.
 */
export type PrEvent =
	| { readonly type: 'step'; readonly step: PrStep; readonly status: 'start' | 'done' }
	| (RunEvent & { readonly side: Side; readonly file?: string });

/** The layers `pr` can run. Only `counts` is built so far. */
export type PrLayerName = PrLayer['layer'];

/**
 * Options of {@link pr}: every `heisenbench.config.ts` key, which replaces the config file's key
 * of the same name on both sides (never merged into it), and the flags of `heisenbench pr`.
 * Relative paths are from `root`.
 */
export interface PrCommandOptions extends HeisenbenchConfig {
	/** The directory counted, in the working tree. Default: the current directory. */
	readonly root?: string;
	/** The base: the change is counted from `merge-base(base, head)` (`--base`). Required. */
	readonly base: string;
	/** The head (`--head`). Default `HEAD`: the working tree, as it is. */
	readonly head?: string;
	/** The layers to run (`--layers`). Default `['counts']`, the only one built so far. */
	readonly layers?: readonly PrLayerName[];
	/** How many bench files run at once (`--jobs`). Default: the cores less one, at least 1. */
	readonly jobs?: number;
	/** How long the counting may take in all (`--budget-ms`). Default: no budget. */
	readonly budgetMs?: number;
	/** Run every bench file, not only those the change reaches (`--all`). */
	readonly all?: boolean;
	/** A checkout of the base commit, installed, to use as it is (`--base-dir`): its top folder. */
	readonly baseDir?: string;
	/** The folder to write result.json, section.md, base.json and head.json to (`--out`). Without it, nothing is written (the config's `outDir` is the CLI's default, not this one's). */
	readonly out?: string;
	/** The most characters section.md may have (`--max-chars`). Default 60,000; at least 5,000. */
	readonly maxChars?: number;
	/** Every frame of a failure in the log (`--debug`). */
	readonly debug?: boolean;
	/** Aborting kills the call's whole process tree; the promise rejects with `ABORTED`. */
	readonly signal?: AbortSignal;
	/** Progress, as it happens. A throw stops the call like an abort. */
	readonly onEvent?: (e: PrEvent) => void;
}

/** What {@link pr} resolves with: `result.json`, and `section.md` without its last newline. */
export type PrOutput = PrResult & { readonly markdown: string };

/** A bench file's own limit when neither the config nor the options set `limits.run`. */
export const DEFAULT_FILE_LIMIT_MS = 600_000;

const PR_KEYS: ReadonlySet<string> = new Set([
	'root',
	'base',
	'head',
	'layers',
	'jobs',
	'budgetMs',
	'all',
	'baseDir',
	'out',
	'maxChars',
	'debug',
	'signal',
	'onEvent'
]);

/** The reasons the stop signal carries for the limit and the budget. */
const LIMIT = Symbol('limits.pr');
const BUDGET = Symbol('budget');

/** The default of `jobs`: the cores less one, at least 1. */
export function default_jobs(): number {
	return Math.max(1, availableParallelism() - 1);
}

/**
 * Count a change: both trees prepared, the bench files it reaches counted on each side, several
 * at once, each in a process of its own, merged and compared. Resolves with the result (a file
 * that was not counted is in it, never left out); rejects with a {@link HeisenbenchError} only
 * when no result could be made. When the promise settles, every process the call started has
 * ended, and every tree it wrote is gone.
 */
export async function pr(options: PrCommandOptions): Promise<PrOutput> {
	check_options(options);
	const stop = new AbortController();
	// formal Abort, Limit: the first of the two wins; an abort after the budget is still an abort
	let cause: { kind: 'abort'; reason: unknown } | { kind: 'limit' } | null = null;
	const abort = (reason: unknown): void => {
		cause ??= { kind: 'abort', reason };
		stop.abort(reason);
	};
	const outer = options.signal;
	if (outer?.aborted) throw aborted(outer.reason);
	const forward = (): void => abort(outer!.reason);
	outer?.addEventListener('abort', forward, { once: true });
	const event = (e: PrEvent): void => {
		if (options.onEvent === undefined || cause !== null) return;
		try {
			options.onEvent(e);
		} catch (thrown) {
			abort(thrown);
		}
	};
	const scratch = mkdtempSync(join(tmpdir(), 'heisenbench-pr-'));
	// @why the CLI's Ctrl-C exits from its handler (proc.ts), past the finally below; the trees
	// and their installs go too (test: pr-api.test.ts › heisenbench pr: SIGTERM while a file counts leaves no temp folder)
	const off_exit = on_process_exit(() => rmSync(scratch, { recursive: true, force: true }));
	let limit_timer: NodeJS.Timeout | undefined;
	let budget_timer: NodeJS.Timeout | undefined;
	try {
		const call = prepare(options);
		const limit = call.config?.limits?.pr;
		if (limit !== undefined)
			limit_timer = setTimeout(() => {
				cause ??= { kind: 'limit' };
				stop.abort(LIMIT);
			}, limit.timeoutMs);
		const stopped = (): HeisenbenchError | null => {
			const c = cause as typeof cause;
			if (c === null) return null;
			if (c.kind === 'abort') return aborted(c.reason);
			return new HeisenbenchError(
				'LIMIT_EXCEEDED',
				`heisenbench pr: stopped at the limit of ${limit!.timeoutMs} ms (limits.pr.timeoutMs in ${call.limit_where}), with every process it started`
			);
		};
		const step = async <T>(name: PrStep, f: () => Promise<T> | T): Promise<T> => {
			const s = stopped();
			if (s) throw s;
			event({ type: 'step', step: name, status: 'start' });
			const r = await f();
			const after = stopped();
			if (after) throw after;
			event({ type: 'step', step: name, status: 'done' });
			return r;
		};

		// the commits
		const top = call.top;
		const sha_of = (ref: string, flag: string): string => {
			const r = git(top, [
				'rev-parse',
				'--verify',
				'--quiet',
				'--end-of-options',
				`${ref}^{commit}`
			]);
			if (!r.ok || r.out.trim() === '')
				throw new HeisenbenchError(
					'INVALID_OPTIONS',
					`heisenbench pr: ${flag} ${ref}: no such commit in this clone (a shallow clone? fetch it, or fetch with depth 0)`
				);
			return r.out.trim();
		};
		const head_ref = options.head ?? 'HEAD';
		const head_sha = sha_of(head_ref, '--head');
		const base_sha = sha_of(options.base, '--base');
		const mb = git(top, ['merge-base', base_sha, head_sha]);
		if (!mb.ok || mb.out.trim() === '')
			throw new HeisenbenchError(
				'INVALID_OPTIONS',
				`heisenbench pr: the merge base of ${options.base} and ${head_ref} is not in this clone (a shallow clone? fetch with depth 0)`
			);
		const merge_base = mb.out.trim();
		const prefix = call.prefix;
		const in_tree = (dir: string): string => join(dir, ...(prefix === '' ? [] : prefix.split('/')));

		// the head: the working tree when `head` is its commit
		const working = git(top, ['rev-parse', 'HEAD']);
		const head_working = working.ok && working.out.trim() === head_sha;
		const head_dirty =
			head_working && dirty(top, call.out === null ? null : canonical_path_maybe(call.out));
		if (options.baseDir !== undefined) {
			const at = git(resolve(call.root, options.baseDir), ['rev-parse', 'HEAD']);
			if (!at.ok || at.out.trim() !== merge_base)
				throw new HeisenbenchError(
					'INVALID_OPTIONS',
					`heisenbench pr: --base-dir ${options.baseDir} is ${at.ok ? `at ${at.out.trim().slice(0, 12)}` : 'not a git checkout'}; the base to count is the merge base ${merge_base.slice(0, 12)}`
				);
		}

		// which bench files the change reaches, from the two commits
		let reach: AffectedRun = null;
		if (options.all !== true && !head_dirty)
			reach = await step('affected', async () => {
				try {
					return {
						result: await affected({
							root: call.root,
							base: merge_base,
							head: head_sha,
							signal: stop.signal,
							...(call.inline.benches !== undefined && { benches: call.inline.benches }),
							...(call.inline.alias !== undefined && { alias: call.inline.alias }),
							...(call.inline.conditions !== undefined && { conditions: call.inline.conditions }),
							...(call.inline.limits !== undefined && { limits: call.inline.limits })
						})
					};
				} catch (e) {
					// @why a stop is the call's; any other failure only widens the run to every file
					// (test: pr-api.test.ts › pr: when affected fails, every bench file runs, and the result says why)
					const s = stopped();
					if (s) throw s;
					return { error: hide_temp((e as Error).message, scratch) };
				}
			});
		// @why affected saw the whole change and it reaches no bench file: no tree, no install
		// (test: pr-api.test.ts › pr: a change that reaches no bench file writes no tree, installs nothing, and says so)
		const needs_trees =
			reach === null ||
			'error' in reach ||
			!reach.result.complete ||
			reach.result.benches.some((b) => b.state !== 'unaffected');

		// the head tree
		const head_top = head_working ? top : join(scratch, 'head');
		if (!head_working && needs_trees)
			await step('head-tree', () => tree_or_fail(checkout_tree(top, head_sha, head_top), 'head'));
		const head: PrHead = {
			ref: head_ref,
			sha: head_sha,
			tree: head_working ? 'working' : needs_trees ? 'written' : 'none',
			dirty: head_dirty
		};

		// the base tree
		let base_top: string;
		if (options.baseDir !== undefined) base_top = resolve(call.root, options.baseDir);
		else {
			base_top = join(scratch, 'base');
			if (needs_trees)
				await step('base-tree', () =>
					tree_or_fail(checkout_tree(top, merge_base, base_top), 'base')
				);
		}
		const written = (side: Side): boolean =>
			needs_trees && (side === 'base' ? options.baseDir === undefined : !head_working);

		// install each tree written from git
		const installs: Record<Side, PrBase['install']> = {
			base: { command: null, status: 'skipped', exit_code: null },
			head: { command: null, status: 'skipped', exit_code: null }
		};
		const to_install = (
			[
				['base', written('base') ? base_top : null],
				['head', written('head') ? head_top : null]
			] as const
		).flatMap(([side, t]) => {
			if (t === null) return [];
			const how = pick_install(t, in_tree(t), call.config?.pr?.install);
			return how === null ? [] : [{ side, how }];
		});
		if (to_install.length > 0)
			await step('install', async () => {
				for (const { side, how } of to_install) {
					const end = await start_child({
						args: [],
						shell: { command: how.command, cwd: how.cwd },
						env: git_env(),
						stdio: 'pipe',
						exec_argv: [],
						signal: stop.signal,
						on_event: (e) => event({ ...e, side } as PrEvent)
					});
					if (end.outcome === 'aborted' || end.outcome === 'limit') {
						const s = stopped();
						if (s) throw s;
					}
					const code = end.outcome === 'done' || end.outcome === 'exited' ? end.exit.code : null;
					installs[side] = {
						command: how.command,
						status: code === 0 ? 'done' : 'failed',
						exit_code: code
					};
				}
			});

		// the bench files of each side: from each tree's own config, or (no tree) from affected
		const roots: Record<Side, string> = { base: in_tree(base_top), head: in_tree(head_top) };
		const none: SideFiles = { files: [], limits: undefined, limit_ms: DEFAULT_FILE_LIMIT_MS };
		const sides = needs_trees
			? {
					base: side_of(roots.base, call.inline, 'base', false),
					head: side_of(roots.head, call.inline, 'head', true)
				}
			: { base: none, head: none };
		const every =
			needs_trees || reach === null || 'error' in reach
				? [...new Set([...sides.base.files, ...sides.head.files])].sort(cmp)
				: affected_files(reach.result, prefix);

		// which ones run
		const selection: PrSelection = select_benches({
			files: every,
			all: options.all === true,
			dirty: head_dirty,
			affected: reach,
			prefix
		});

		// counts: a job for each picked file on each side that has it and installed
		const ends: FileEnd[] = [];
		interface Job {
			readonly file: string;
			readonly side: Side;
			readonly out: string;
		}
		const jobs: Job[] = [];
		mkdirSync(join(scratch, 'out'));
		for (const file of selection.run)
			for (const side of ['base', 'head'] as const) {
				if (!sides[side].files.includes(file)) ends.push({ file, side, status: 'missing' });
				else if (installs[side].status === 'failed')
					ends.push({
						file,
						side,
						status: 'failed',
						error: `not run: the ${side} tree's install failed (${installs[side].command}, exit ${installs[side].exit_code})`
					});
				else jobs.push({ file, side, out: join(scratch, 'out', `${side}-${jobs.length}.json`) });
			}
		const outcomes = await step('counts', async () => {
			// the budget stops the counts only: the merge after it still runs
			const budget = new AbortController();
			if (call.budget_ms !== undefined)
				budget_timer = setTimeout(() => budget.abort(BUDGET), call.budget_ms);
			try {
				return await run_pool<Job, RunEnd>({
					jobs,
					slots: call.jobs,
					// formal Abort, Limit, Budget: one signal every running job listens to
					stop: AbortSignal.any([stop.signal, budget.signal]),
					start: (job, signal) =>
						run_command(
							{
								...call.inline,
								root: roots[job.side],
								files: [join(roots[job.side], ...job.file.split('/'))],
								out: job.out,
								limits: { ...sides[job.side].limits, run: { timeoutMs: sides[job.side].limit_ms } },
								...(options.debug && { debug: true }),
								signal,
								onEvent: (e) => event({ ...e, side: job.side, file: job.file } as PrEvent)
							},
							{ cli: false, env: git_env() }
						).then(
							(r): RunEnd => ({ report: r.report! }),
							(e: unknown): RunEnd => ({
								code: code_of(e),
								message: hide_temp((e as Error).message, scratch)
							})
						)
				});
			} finally {
				if (budget_timer) clearTimeout(budget_timer);
			}
		});
		const job_ends: JobEnd[] = jobs.map((j, i) => {
			const e = job_end({
				file: j.file,
				side: j.side,
				end: outcomes[i],
				limit_ms: sides[j.side].limit_ms
			});
			return e.error === undefined ? e : { ...e, error: hide_temp(e.error, scratch) };
		});

		// merge: each side's reports, the comparison, the section
		const result = await step('merge', async () => {
			const base_report = merge_side(job_ends.filter((e) => e.side === 'base'));
			const head_report = merge_side(job_ends.filter((e) => e.side === 'head'));
			const files = sorted_files([...ends, ...job_ends.map(file_of)]);
			let compared: PrDiff | null = null;
			let blocks = null;
			let no_diff: string | null = null;
			if (base_report !== null && head_report !== null) {
				try {
					const { markdown: _, ...d } = await diff(base_report, head_report, {
						repo: top,
						base: merge_base,
						head: head_sha,
						signal: stop.signal
					});
					compared = { schema: DIFF_SCHEMA, ...d };
					blocks = markdown_blocks(d as DiffResult);
				} catch (e) {
					throw stopped() ?? e;
				}
			} else
				no_diff =
					selection.run.length === 0
						? 'the change reaches no bench file'
						: base_report === null && head_report === null
							? 'no bench file was counted on either side'
							: `the ${base_report === null ? 'base' : 'head'} side counted no bench file`;
			const counted = complete({ files });
			const layers: PrLayer[] = [
				{
					layer: 'counts',
					status: counted ? 'done' : 'partial',
					...(!counted && { reason: 'some bench file was not counted on some side' })
				}
			];
			const section = render_section(
				{
					base: { ref: options.base, sha: merge_base },
					head: { ref: head_ref, sha: head_sha, dirty: head.dirty },
					selection: {
						mode: selection.mode,
						why: selection.why,
						run: selection.run.length,
						total: every.length
					},
					files,
					no_diff
				},
				blocks,
				call.max_chars
			);
			const r: PrResult = {
				schema: PR_SCHEMA,
				base: {
					ref: options.base,
					sha: base_sha,
					merge_base,
					tree: options.baseDir !== undefined ? 'given' : needs_trees ? 'written' : 'none',
					install: installs.base
				},
				head,
				selection,
				files,
				layers,
				diff: compared,
				section: {
					chars: section.chars,
					max_chars: section.max_chars,
					cut: section.cut,
					rows_dropped: section.rows_dropped,
					rows_from: section.rows_from
				}
			};
			if (call.out !== null)
				write_out(call.out, r, section.markdown, { base: base_report, head: head_report });
			return { ...r, markdown: section.markdown };
		});
		return result;
	} finally {
		if (limit_timer) clearTimeout(limit_timer);
		if (budget_timer) clearTimeout(budget_timer);
		outer?.removeEventListener('abort', forward);
		// formal Remove: after the pool resolved, so no process reads the trees
		rmSync(scratch, { recursive: true, force: true });
		off_exit();
	}
}

/** A call made ready. */
interface Call {
	readonly root: string;
	/** The repository's top (real path). */
	readonly top: string;
	/** `root` from the top, with `/`. */
	readonly prefix: string;
	readonly inline: HeisenbenchConfig;
	/** The working tree's config, the options' keys over it: `limits.pr` and `pr.install`. */
	readonly config: FoundConfig | null;
	readonly limit_where: string;
	readonly jobs: number;
	readonly budget_ms: number | undefined;
	readonly max_chars: number;
	/** Absolute, or null: no folder is written. */
	readonly out: string | null;
}

function prepare(options: PrCommandOptions): Call {
	const root = resolve(options.root ?? process.cwd());
	if (!(existsSync(root) && statSync(root).isDirectory()))
		throw new HeisenbenchError(
			'INVALID_OPTIONS',
			`heisenbench pr: root ${options.root} is not a directory`
		);
	const t = git(root, ['rev-parse', '--show-toplevel']);
	if (!t.ok)
		throw new HeisenbenchError(
			'INVALID_OPTIONS',
			`heisenbench pr: ${root} is not in a git repository (pr compares two commits)`
		);
	const top = canonical_path(t.out.trim());
	const prefix = relative(top, canonical_path(root)).split(sep).join('/');
	const found = guard(() => find_config(root));
	const given: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(options))
		if (is_config_key(k) && v !== undefined) given[k] = v;
	const inline = guard(() => check_keys(given, 'pr options'), 'INVALID_OPTIONS');
	const config = merge_inline(found, inline, root, 'pr options');
	// @why the API writes only where it is told: the config's outDir is the CLI's default
	// (test: pr-api.test.ts › pr: without out it writes nothing, even with outDir in the config)
	const out = options.out !== undefined ? resolve(root, options.out) : null;
	return {
		root,
		top,
		prefix,
		inline,
		config,
		limit_where: inline.limits !== undefined ? 'pr options' : (found?.file ?? 'pr options'),
		jobs: options.jobs ?? default_jobs(),
		budget_ms: options.budgetMs,
		max_chars: options.maxChars ?? DEFAULT_MAX_CHARS,
		out
	};
}

/** One side's bench files (relative to its root, with `/`), and its own limits. */
interface SideFiles {
	readonly files: readonly string[];
	readonly limits: FoundConfig['limits'];
	readonly limit_ms: number;
}

/**
 * The bench files of the tree rooted at `root`, read with that tree's own config (the options'
 * keys over it), and its `limits.run`. The head must have `benches`; a base with none, or whose
 * globs match nothing yet (a change that adds the first bench files), has no bench files.
 */
function side_of(
	root: string,
	inline: HeisenbenchConfig,
	side: Side,
	required: boolean
): SideFiles {
	const found = guard(() => find_config(root), undefined, side);
	const config = merge_inline(found, inline, root, 'pr options');
	const benches = inline.benches ?? found?.benches;
	const dir = inline.benches !== undefined ? root : (found?.dir ?? root);
	const limits = config?.limits;
	const limit_ms = limits?.run?.timeoutMs ?? DEFAULT_FILE_LIMIT_MS;
	if (benches === undefined) {
		if (required)
			throw new HeisenbenchError(
				'INVALID_OPTIONS',
				'heisenbench pr: which bench files? (no benches in the config or the options)'
			);
		return { files: [], limits, limit_ms };
	}
	const abs: string[] = [];
	for (const pattern of benches) {
		try {
			abs.push(...glob_benches([pattern], dir, `${side} ${found?.file ?? 'pr options'}`));
		} catch (e) {
			// a glob of the base that matches nothing yet: no bench file there
			if (required || !(e instanceof ConfigError)) throw guard_error(e, side);
		}
	}
	const files = [...new Set(abs.map((f) => relative(root, f).split(sep).join('/')))].sort(cmp);
	return { files, limits, limit_ms };
}

/** `p` with its folders' links resolved, as far as they exist (the out folder may not yet). */
function canonical_path_maybe(p: string): string {
	return existsSync(p)
		? canonical_path(p)
		: join(canonical_path_maybe(resolve(p, '..')), basename(p));
}

/** A job's end as `result.json` lists it: without its report. */
function file_of(e: JobEnd): FileEnd {
	return {
		file: e.file,
		side: e.side,
		status: e.status,
		...(e.error !== undefined && { error: e.error })
	};
}

function cmp(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** A tree that could not be checked out: the call fails, naming the side. */
function tree_or_fail(why: string | null, side: Side): void {
	if (why !== null)
		throw new HeisenbenchError(
			'FAILED',
			`heisenbench pr: the ${side} tree could not be written: ${why}`
		);
}

/** `message` without the temp folder's path, so the result reads the same on every run. */
function hide_temp(message: string, scratch: string): string {
	return message
		.split(scratch + sep)
		.join('')
		.split(scratch)
		.join('');
}

function guard_error(e: unknown, side?: Side): HeisenbenchError {
	if (e instanceof HeisenbenchError) return e;
	const m = (e as Error).message.replace(/^heisenbench: /, '');
	return new HeisenbenchError(
		code_of(e),
		`heisenbench pr: ${side === undefined ? '' : `the ${side} side: `}${m}`,
		{ cause: e }
	);
}

/** `fn`'s value; an error it throws as a HeisenbenchError (a config error as INVALID_CONFIG, or as `code`). */
function guard<T>(fn: () => T, code?: 'INVALID_OPTIONS', side?: Side): T {
	try {
		return fn();
	} catch (e) {
		const h = guard_error(e, side);
		throw code === undefined ? h : new HeisenbenchError(code, h.message, { cause: e });
	}
}

function aborted(reason: unknown): HeisenbenchError {
	return new HeisenbenchError(
		'ABORTED',
		'heisenbench pr: aborted, and every process it started is gone',
		{
			cause: reason
		}
	);
}

function check_options(o: PrCommandOptions): void {
	const bad = (m: string): never => {
		throw new HeisenbenchError('INVALID_OPTIONS', `heisenbench pr: ${m}`);
	};
	if (o === null || typeof o !== 'object') bad('options must be an object');
	for (const k of Object.keys(o))
		if (!PR_KEYS.has(k) && !is_config_key(k)) bad(`unknown option ${k}`);
	if (typeof o.base !== 'string' || o.base === '')
		bad('base is required: the branch or commit to compare with');
	for (const k of ['root', 'head', 'baseDir', 'out'] as const) {
		const v = o[k];
		if (v !== undefined && (typeof v !== 'string' || v === '')) bad(`${k} must be a string`);
	}
	for (const k of ['base', 'head'] as const) {
		const v = o[k];
		if (typeof v === 'string' && v.startsWith('-')) bad(`${k} ${v} is not a git revision`);
	}
	if (o.layers !== undefined) {
		if (!Array.isArray(o.layers) || o.layers.length === 0)
			bad("layers must be an array, like ['counts']");
		for (const l of o.layers)
			if (l !== 'counts')
				bad(
					['time', 'bytes', 'leaks'].includes(l as string)
						? `the ${l} layer of pr is not built yet; counts is`
						: `unknown layer ${String(l)} (known: counts)`
				);
	}
	if (o.jobs !== undefined && !(Number.isInteger(o.jobs) && o.jobs >= 1))
		bad('jobs must be a whole number above 0');
	if (o.budgetMs !== undefined && !(typeof o.budgetMs === 'number' && o.budgetMs > 0))
		bad('budgetMs must be a number above 0');
	if (o.maxChars !== undefined && !(Number.isInteger(o.maxChars) && o.maxChars >= MIN_MAX_CHARS))
		bad(`maxChars must be a whole number of at least ${MIN_MAX_CHARS}`);
	for (const k of ['all', 'debug'] as const)
		if (o[k] !== undefined && typeof o[k] !== 'boolean') bad(`${k} must be true or false`);
	if (o.signal !== undefined && !(o.signal instanceof AbortSignal))
		bad('signal must be an AbortSignal');
	if (o.onEvent !== undefined && typeof o.onEvent !== 'function') bad('onEvent must be a function');
}
