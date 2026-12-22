import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { check_keys, find_config, glob_benches, is_config_key } from '../config.ts';
import type { FoundConfig, HeisenbenchConfig } from '../config.ts';
import { write_json } from '../json-out.ts';
import type { Report } from '../report.ts';
import {
	base_commit,
	renames_since,
	repo_of,
	submodules_of,
	without_submodules,
	write_base_tree
} from '../coverage/base.ts';
import type { BaseCommit, BaseTree, Repo } from '../coverage/base.ts';
import { canonical_path } from '../canonical.ts';
import { bench_reached, gate as gate_of, measurement_sources } from '../coverage/gate.ts';
import type { SourceInventory } from '../coverage/gate.ts';
import {
	gate_cases,
	gate_report,
	render_gate_report,
	replay_counts
} from '../coverage/gate-report.ts';
import type { GateBase, GateReport, GateTests } from '../coverage/gate-report.ts';
import type { ReplayResult } from '../coverage/recorder.ts';
import { read_record_dir } from '../coverage/replay-run.ts';
import { CHANNEL_ENV, CONFIG_ENV } from './channel.ts';
import { start_child } from './launch.ts';
import type { ChildEnd } from './launch.ts';
import { HeisenbenchError, code_of } from './errors.ts';
import type { RunEvent } from './events.ts';
import { merge_inline, run_command } from './run.ts';

/*
 * `gate`: the measurement-source gate in one call. Each step runs in a process of its own, one
 * after another (formal/GateSteps.tla):
 *
 *   run        the bench files counted (`run`, in its child): the functions a bench ran, and the
 *              cases that threw or were unstable
 *   inventory  every function of `unmeasured.sources` outside the repository's submodules, and
 *              the ones no bench ran (the record targets)
 *   tests      `tests.command`, with HEISENBENCH_RECORD (the targets file) and
 *              HEISENBENCH_RECORD_OUT (a directory for sample files) set: a test config that reads
 *              them records those functions' inputs (coverage/plugin.ts)
 *   replay     what the tests recorded, replayed: inputs that give the same output again measure
 *              the function
 *   base       the base commit's sources, taken stock of the same way
 *
 * Before each step the call checks its stop signal (the caller's `signal`, and the limit's timer,
 * which aborts it too): once stopped, no step starts, and the running step's whole tree is
 * killed (launch.ts). The promise settles only when no step runs.
 */

/** The steps of {@link gate}, in order. */
export type GateStep = 'run' | 'inventory' | 'tests' | 'replay' | 'base';

/**
 * What `gate` reports while it works, through `onEvent`: the `run` step's events as {@link run}
 * sends them, `output` from every step (the test command's too), and each step's start and end.
 * A step that has nothing to do (no `benches`, nothing to record or replay) sends neither.
 */
export type GateEvent =
	| RunEvent
	| { readonly type: 'step'; readonly step: GateStep; readonly status: 'start' | 'done' };

/**
 * Options of {@link gate}: every `heisenbench.config.ts` key, which replaces the config file's key
 * of the same name (never merged into it), and the flags of `heisenbench gate`. Relative paths are
 * from `root`.
 */
export interface GateCommandOptions extends HeisenbenchConfig {
	/** The directory gated. The config is the nearest at or above it. Default: the current directory. */
	readonly root?: string;
	/**
	 * Also fail on functions unmeasured on the base already, on exemptions that name no function,
	 * on bench cases that threw or were unstable, on bench files that did not load, and on a test
	 * command that failed or recorded nothing (`--strict`). Default false.
	 */
	readonly strict?: boolean;
	/** The commit to compare with (`--base`). Default: the merge base of HEAD and `origin/HEAD`. */
	readonly base?: string;
	/** Also write the JSON report here (`--out`). Without it and without `outDir`, none is written. */
	readonly out?: string;
	/** Also write the Markdown here (`--md`). Without it and without `outDir`, none is written. */
	readonly md?: string;
	/** Every frame of a failure in the log (`--debug`). */
	readonly debug?: boolean;
	/** Aborting kills the call's whole process tree; the promise rejects with `ABORTED`. */
	readonly signal?: AbortSignal;
	/** Progress, as it happens. A throw stops the gate like an abort. */
	readonly onEvent?: (e: GateEvent) => void;
}

/** What {@link gate} resolves with: the JSON report, and its Markdown. */
export type GateOutput = GateReport & {
	/** The Markdown `heisenbench gate` prints and writes to `md` (without the last newline). */
	readonly markdown: string;
};

const GATE_KEYS: ReadonlySet<string> = new Set([
	'root',
	'strict',
	'base',
	'out',
	'md',
	'debug',
	'signal',
	'onEvent'
]);

/** The reason an abort carries when it is the limit's. */
const LIMIT = Symbol('limits.gate');

/**
 * The measurement-source gate on a project: its benches counted, its sources taken stock of, its
 * tests run with the recorder on, what they recorded replayed, and the functions nothing measures
 * compared with the base commit's. Each step runs in a process Heisenbench owns. Resolves with
 * the report, `pass: false` included; rejects (with a {@link HeisenbenchError}) only when no
 * report could be made. When the promise settles, every process the call started has ended, the
 * test command's whole tree among them.
 */
export async function gate(options: GateCommandOptions = {}): Promise<GateOutput> {
	check_options(options);
	const stop = new AbortController();
	const outer = options.signal;
	if (outer?.aborted) throw aborted(outer.reason);
	const forward = (): void => stop.abort(outer!.reason);
	outer?.addEventListener('abort', forward, { once: true });
	const event = (e: GateEvent): void => {
		if (options.onEvent === undefined || stop.signal.aborted) return;
		try {
			options.onEvent(e);
		} catch (thrown) {
			stop.abort(thrown);
		}
	};
	const scratch = mkdtempSync(join(tmpdir(), 'heisenbench-gate-'));
	let timer: NodeJS.Timeout | undefined;
	try {
		const call = prepare(options);
		const limit = call.config?.limits?.gate;
		if (limit !== undefined) timer = setTimeout(() => stop.abort(LIMIT), limit.timeoutMs);
		const stopped = (): HeisenbenchError | null =>
			stop.signal.aborted
				? stop.signal.reason === LIMIT
					? new HeisenbenchError(
							'LIMIT_EXCEEDED',
							`heisenbench gate: stopped at the limit of ${limit!.timeoutMs} ms (limits.gate.timeoutMs in ${call.limit_where}), with every process it started`
						)
					: aborted(stop.signal.reason)
				: null;
		// Each step: this check, the `start` event (the caller's code, which may stop the call), then
		// start_child, whose own check and spawn run with nothing between them. That check is formal
		// Begin; this one is formal Ready, and only saves the event (formal/GateSteps.tla).
		const step = async <T>(name: GateStep, f: () => Promise<T>): Promise<T> => {
			const s = stopped();
			if (s) throw s;
			event({ type: 'step', step: name, status: 'start' });
			const r = await f();
			// @why a step whose child was stopped resolves (done() returns on `aborted`); this check
			// makes it reject before anything reads the files the child did not write (test:
			// gate-api.test.ts › gate: an abort from onEvent when a step starts rejects with ABORTED, ...)
			const after = stopped();
			if (after) throw after;
			event({ type: 'step', step: name, status: 'done' });
			return r;
		};
		const child = (args: string[], config: FoundConfig | null, file: string): Promise<ChildEnd> => {
			writeFileSync(file, JSON.stringify(config));
			return start_child({
				args,
				env: { ...process.env, [CHANNEL_ENV]: '1', [CONFIG_ENV]: file } as NodeJS.ProcessEnv,
				stdio: 'pipe',
				exec_argv: [],
				signal: stop.signal,
				on_event: event
			});
		};

		// run: the bench files counted
		let report: Report | null = null;
		if (call.benches) {
			report = await step('run', async () => {
				try {
					return await run_command(
						{
							...call.inline,
							root: call.root,
							out: join(scratch, 'report.json'),
							...(options.debug && { debug: true }),
							signal: stop.signal,
							onEvent: event
						},
						{ cli: false }
					).then((r) => r.report!);
				} catch (e) {
					throw stopped() ?? as_gate(e);
				}
			});
		}

		// inventory: every function of the sources outside the submodules, and the ones no bench ran
		const repo = repo_of(call.root);
		// @why one real path, made once, places every file on both sides: a root given through a
		// symbolic link reads as its real one (test: gate-api.test.ts › gate: a root given through a
		// symbolic link still leaves the submodule out)
		const globs_dir =
			repo === null
				? null
				: relative(repo.top, canonical_path(call.globs_from)).split(sep).join('/');
		// @why a submodule's files are another repository's, and the base leaves them out (base.ts
		// write_base_tree): read on this side only, each of its functions would read as new (test:
		// gate-api.test.ts › gate: files in a submodule the sources reach are left out of both trees, ...)
		const { files: sources, skipped: skipped_submodules } =
			repo === null || globs_dir === null
				? { files: call.sources, skipped: [] }
				: without_submodules(call.sources, call.globs_from, globs_dir, submodules_of(repo));
		const inv_file = join(scratch, 'inventory.json');
		const targets_file = join(scratch, 'targets.json');
		const list_file = join(scratch, 'sources.txt');
		const report_file = join(scratch, 'report.json');
		let inv: SourceInventory = { functions: [], errors: [] };
		let targets: Record<string, string[]> = {};
		// @why the inventory child refuses an empty list (test: gate-api.test.ts › gate: files in a
		// submodule the sources reach are left out of both trees, ...)
		if (sources.length > 0) {
			writeFileSync(list_file, sources.join('\n') + '\n');
			await step('inventory', async () =>
				done(
					await child(
						[
							'inventory',
							`--list=${list_file}`,
							`--root=${call.root}`,
							`--out=${inv_file}`,
							`--targets=${targets_file}`,
							...(report ? [`--reports=${report_file}`] : [])
						],
						call.config,
						join(scratch, 'config.json')
					),
					'inventory'
				)
			);
			inv = read_json<SourceInventory>(inv_file);
			targets = read_json<Record<string, string[]>>(targets_file);
		}
		const target_count = Object.values(targets).reduce((n, l) => n + l.length, 0);

		// tests: the test command, recording the functions no bench ran
		const records_dir = join(scratch, 'records');
		mkdirSync(records_dir);
		let tests: GateTests = {
			command: call.tests,
			status: 'not run',
			exit_code: null,
			signal: null,
			sample_files: 0,
			recorded: 0
		};
		if (call.tests !== null && target_count > 0) {
			const command = call.tests;
			const end = await step('tests', () =>
				start_child({
					args: [],
					shell: { command, cwd: call.root },
					env: {
						...process.env,
						HEISENBENCH_RECORD: targets_file,
						HEISENBENCH_RECORD_OUT: records_dir
					},
					stdio: 'pipe',
					exec_argv: [],
					signal: stop.signal,
					on_event: event
				})
			);
			if (end.outcome !== 'exited' && end.outcome !== 'done')
				throw (
					stopped() ??
					new HeisenbenchError('FAILED', 'heisenbench gate: the test command did not end')
				);
			if (end.outcome === 'exited' && end.spawn_error !== undefined)
				throw new HeisenbenchError(
					'FAILED',
					`heisenbench gate: the test command did not start: ${end.spawn_error}`
				);
			const sample_files = readdirSync(records_dir).filter((f) => f.endsWith('.bin')).length;
			tests = {
				command,
				status: end.exit.code === 0 && end.exit.signal === null ? 'passed' : 'failed',
				exit_code: end.exit.code,
				signal: end.exit.signal,
				sample_files,
				recorded: 0
			};
		}
		const records = tests.sample_files > 0 ? read_record_dir(records_dir) : [];
		tests = { ...tests, recorded: records.length };

		// replay: what the tests recorded, called again
		const replay_file = join(scratch, 'replay.json');
		let replays: ReplayResult[] = [];
		if (records.length > 0) {
			await step('replay', async () =>
				done(
					await child(
						['replay', `--records=${records_dir}`, `--root=${call.root}`, `--out=${replay_file}`],
						call.config,
						join(scratch, 'config.json')
					),
					'replay'
				)
			);
			replays = read_json<ReplayResult[]>(replay_file);
		}

		// base: the base commit's sources, taken stock of the same way
		let commit: BaseCommit = base_commit(repo, options.base);
		let base_inv: SourceInventory | null = null;
		let renames = new Map<string, string>();
		if (commit.status === 'read' && repo !== null && globs_dir !== null) {
			const read = read_base(repo, commit, call, globs_dir, scratch);
			if (read.status === 'unknown') commit = read;
			else {
				renames = renames_since(repo, commit.sha);
				const { tree, config: base_config } = read;
				const base_inv_file = join(scratch, 'base-inventory.json');
				if (tree.files.length === 0) base_inv = { functions: [], errors: [] };
				else {
					const base_list = join(scratch, 'base-sources.txt');
					writeFileSync(base_list, tree.files.join('\n') + '\n');
					await step('base', async () =>
						done(
							await child(
								[
									'inventory',
									`--list=${base_list}`,
									`--root=${tree.root}`,
									`--out=${base_inv_file}`
								],
								base_config,
								join(scratch, 'base-config.json')
							),
							'base'
						)
					);
					base_inv = read_json<SourceInventory>(base_inv_file);
				}
			}
		}
		// @why an onEvent throw (or an abort it makes) on the last step's `done` stops the call after
		// every step's own check: formal Settle, a stop before the promise settles rejects (test:
		// gate-api.test.ts › gate: a throw from onEvent after the last step rejects with ABORTED)
		const s = stopped();
		if (s) throw s;

		const all = measurement_sources(inv, bench_reached(report ? [report] : []), records, replays);
		const base_unreadable = new Set((base_inv?.errors ?? []).map((e) => e.file));
		const g = gate_of(
			all,
			base_inv ? new Set(base_inv.functions.map((f) => f.id)) : null,
			call.exempt,
			{
				renames,
				unreadable: inv.errors.filter((e) => !base_unreadable.has(e.file)),
				inventory_errors: inv.errors,
				contracts: inv.contracts
			}
		);
		const base: GateBase =
			commit.status === 'read'
				? { ref: commit.ref, sha: commit.sha, status: 'read' }
				: { ref: commit.ref, sha: null, status: 'unknown', reason: commit.reason };
		const out = gate_report({
			g,
			all,
			base,
			skipped_submodules,
			strict: options.strict === true,
			cases: gate_cases(report),
			tests,
			replay: replay_counts(replays),
			targets: target_count
		});
		const markdown = render_gate_report(out);
		if (call.out !== null) write_json(call.out, out);
		if (call.md !== null) write_text(call.md, markdown + '\n');
		return { ...out, markdown };
	} finally {
		if (timer) clearTimeout(timer);
		outer?.removeEventListener('abort', forward);
		rmSync(scratch, { recursive: true, force: true });
	}
}

/** A call made ready. */
interface Call {
	readonly root: string;
	/** The config keys given inline (for the run step, which merges them itself). */
	readonly inline: HeisenbenchConfig;
	/** The merged config every child gets. */
	readonly config: FoundConfig | null;
	readonly limit_where: string;
	/** There are bench files to count. */
	readonly benches: boolean;
	/** The source files (absolute), sorted. */
	readonly sources: string[];
	readonly source_globs: readonly string[];
	/** The directory the globs are from (absolute). */
	readonly globs_from: string;
	readonly exempt: NonNullable<NonNullable<HeisenbenchConfig['unmeasured']>['exempt']>;
	readonly tests: string | null;
	readonly out: string | null;
	readonly md: string | null;
}

function prepare(options: GateCommandOptions): Call {
	const root = resolve(options.root ?? process.cwd());
	if (!(existsSync(root) && statSync(root).isDirectory()))
		throw new HeisenbenchError(
			'INVALID_OPTIONS',
			`heisenbench gate: root ${options.root} is not a directory`
		);
	const found = guard(() => find_config(root));
	const given: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(options))
		if (is_config_key(k) && v !== undefined) given[k] = v;
	const inline = guard(() => check_keys(given, 'gate options'), 'INVALID_OPTIONS');
	const config = merge_inline(found, inline, root, 'gate options');
	const unmeasured = inline.unmeasured ?? found?.unmeasured;
	const where = inline.unmeasured !== undefined ? 'gate options' : (found?.file ?? 'gate options');
	if (unmeasured === undefined)
		throw new HeisenbenchError(
			'INVALID_OPTIONS',
			'heisenbench gate: which sources? (no unmeasured.sources in the config or the options)'
		);
	const seen = new Set<string>();
	for (const e of unmeasured.exempt ?? []) {
		// @why gate_of refuses it too, but only after every step has run, and as a plain Error (test:
		// gate-api.test.ts › gate: two exemptions with the same id are refused as a config or option
		// error before any step starts)
		if (seen.has(e.id))
			throw new HeisenbenchError(
				inline.unmeasured !== undefined ? 'INVALID_OPTIONS' : 'INVALID_CONFIG',
				`heisenbench gate: ${where}: two exemptions name ${JSON.stringify(e.id)}; keep one, with one reason`
			);
		seen.add(e.id);
	}
	const dir = inline.unmeasured !== undefined ? root : found!.dir;
	const sources = guard(
		() => glob_benches(unmeasured.sources, dir, where, 'unmeasured.sources'),
		inline.unmeasured !== undefined ? 'INVALID_OPTIONS' : undefined
	);
	const tests = inline.tests ?? found?.tests;
	const from_root = (p: string): string => resolve(root, p);
	const out_dir = config?.outDir;
	if (out_dir !== undefined && (options.out === undefined || options.md === undefined))
		mkdirSync(out_dir, { recursive: true });
	const out =
		options.out !== undefined
			? from_root(options.out)
			: out_dir !== undefined
				? join(out_dir, 'heisenbench-gate.json')
				: null;
	const md =
		options.md !== undefined
			? from_root(options.md)
			: out_dir !== undefined
				? join(out_dir, 'heisenbench-gate.md')
				: null;
	for (const [k, f] of [
		['out', out],
		['md', md]
	] as const)
		if (f !== null && !existsSync(dirname(f)))
			throw new HeisenbenchError(
				'INVALID_OPTIONS',
				`heisenbench gate: ${k} ${f}: no directory ${dirname(f)}`
			);
	return {
		root,
		inline,
		config,
		limit_where: inline.limits !== undefined ? 'gate options' : (found?.file ?? 'gate options'),
		benches: (inline.benches ?? found?.benches) !== undefined,
		sources,
		source_globs: unmeasured.sources,
		globs_from: dir,
		exempt: unmeasured.exempt ?? [],
		tests: tests?.command ?? null,
		out,
		md
	};
}

/**
 * The base commit's tree written out and its config read, or why the base cannot be read: a file
 * git cannot give (base.ts write_base_tree), or a config that does not read. The base's files are
 * chosen with the tree's globs from the same folder, from the top of the repository.
 */
function read_base(
	repo: Repo,
	commit: Extract<BaseCommit, { status: 'read' }>,
	call: Call,
	globs_dir: string,
	scratch: string
):
	| { status: 'read'; tree: Extract<BaseTree, { status: 'read' }>; config: FoundConfig | null }
	| Extract<BaseCommit, { status: 'unknown' }> {
	const tree = write_base_tree(
		repo,
		commit.sha,
		call.source_globs,
		globs_dir,
		join(scratch, 'base')
	);
	if (tree.status === 'unknown') return { status: 'unknown', ref: commit.ref, reason: tree.reason };
	try {
		return { status: 'read', tree, config: find_config(tree.root) };
	} catch (e) {
		const m = (e as Error).message.replace(/^heisenbench: /, '');
		const at = m.startsWith(join(scratch, 'base')) ? m.slice(join(scratch, 'base').length + 1) : m;
		return {
			status: 'unknown',
			ref: commit.ref,
			reason: `the base commit's config does not read: ${at.split(sep).join('/')}`
		};
	}
}

function check_options(o: GateCommandOptions): void {
	const bad = (m: string): never => {
		throw new HeisenbenchError('INVALID_OPTIONS', `heisenbench gate: ${m}`);
	};
	if (o === null || typeof o !== 'object') bad('options must be an object');
	for (const k of Object.keys(o))
		if (!GATE_KEYS.has(k) && !is_config_key(k)) bad(`unknown option ${k}`);
	for (const k of ['root', 'base', 'out', 'md'] as const) {
		const v = o[k];
		if (v !== undefined && (typeof v !== 'string' || v === '')) bad(`${k} must be a string`);
	}
	for (const k of ['strict', 'debug'] as const)
		if (o[k] !== undefined && typeof o[k] !== 'boolean') bad(`${k} must be true or false`);
	if (o.signal !== undefined && !(o.signal instanceof AbortSignal))
		bad('signal must be an AbortSignal');
	if (o.onEvent !== undefined && typeof o.onEvent !== 'function') bad('onEvent must be a function');
}

/** A step's child ended: its error as the gate's, or nothing when it sent its result. */
function done(end: ChildEnd, step: GateStep): void {
	if (end.outcome === 'done') {
		if (end.error) throw new HeisenbenchError(end.error.code, end.error.message);
		return;
	}
	if (end.outcome === 'aborted' || end.outcome === 'limit') return; // the step checks the signal
	if (end.outcome === 'bad_channel')
		throw new HeisenbenchError(
			'FAILED',
			`heisenbench gate: the ${step} step wrote something that is not a message on its channel: ${JSON.stringify(end.line)}`
		);
	throw new HeisenbenchError(
		'PROCESS_EXITED',
		`heisenbench gate: the ${step} step ${end.spawn_error ?? `${end.exit.signal !== null ? `was killed (${end.exit.signal})` : `exited with ${end.exit.code}`} before it sent its result`}`
	);
}

/** An error of the run step, told as the gate's. */
function as_gate(e: unknown): HeisenbenchError {
	const code = code_of(e);
	const m = (e as Error).message;
	return new HeisenbenchError(
		code,
		m.startsWith('heisenbench run: ') ? `heisenbench gate: run: ${m.slice(17)}` : m,
		{ cause: e }
	);
}

/** `fn`'s value; an error it throws as a HeisenbenchError (a config error as INVALID_CONFIG, or as `code`). */
function guard<T>(fn: () => T, code?: 'INVALID_OPTIONS'): T {
	try {
		return fn();
	} catch (e) {
		const c = code ?? code_of(e);
		const m = (e as Error).message;
		throw new HeisenbenchError(
			c,
			`heisenbench gate: ${m.startsWith('heisenbench: ') ? m.slice('heisenbench: '.length) : m}`,
			{ cause: e }
		);
	}
}

function aborted(reason: unknown): HeisenbenchError {
	return new HeisenbenchError(
		'ABORTED',
		'heisenbench gate: aborted, and every process it started is gone',
		{ cause: reason }
	);
}

function read_json<T>(file: string): T {
	return JSON.parse(readFileSync(file, 'utf8')) as T;
}

/** `text` at `path`, through a temporary file beside it, so a failure leaves the old file. */
function write_text(path: string, text: string): void {
	const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
	try {
		writeFileSync(tmp, text);
		renameSync(tmp, path);
	} catch (e) {
		rmSync(tmp, { force: true });
		throw e;
	}
}
