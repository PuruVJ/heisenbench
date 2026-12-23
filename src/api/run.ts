import {
	constants,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import type { Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { alias_is_path, check_keys, find_config, glob_benches, is_config_key } from '../config.ts';
import type { FoundConfig, HeisenbenchConfig, Limit } from '../config.ts';
import { write_json } from '../json-out.ts';
import type { Layer } from '../measure/index.ts';
import type { LoadError, Report } from '../report.ts';
import { CHANNEL_ENV, CHANNEL_FD, CONFIG_ENV, SUPERVISED_ENV } from './channel.ts';
import { on_process_exit, start_child } from './launch.ts';
import type { ChildEnd, ChildExit } from './launch.ts';
import { HeisenbenchError, code_of } from './errors.ts';
import type { RunEvent } from './events.ts';

/**
 * Options of {@link run}: every `heisenbench.config.ts` key, which replaces the config file's key
 * of the same name (never merged into it), and the flags of `heisenbench run`. Relative paths,
 * `files` and `out` among them, are from `root`.
 */
export interface RunCommandOptions extends HeisenbenchConfig {
	/** The directory measured. The config is the nearest at or above it. Default: the current directory. */
	readonly root?: string;
	/** Exact bench files (no globs), relative to `root`. When given, `benches` is not read. */
	readonly files?: readonly string[];
	/** Only cases whose name contains this (`--filter`). */
	readonly filter?: string;
	/** Also write the report here (`--out`), relative to `root`. Without it and without `outDir`, no file is written. */
	readonly out?: string;
	/** Dependencies counted: all (`true`, the default), none, or these packages (`--deps`). */
	readonly deps?: boolean | readonly string[];
	/** The commit the report is of (`--sha`). Default: the root's `HEAD`. */
	readonly sha?: string;
	/** Fresh module state for every run of a case (default), or shared (`--state`). */
	readonly state?: 'fresh' | 'shared';
	/** The plain-build layers to measure too (`--measure`). */
	readonly measure?: 'all' | readonly Layer[];
	/** Milliseconds of timing per case for the time layer (`--time-ms`). */
	readonly timeMs?: number;
	/** Count these bench files on that commit's code (`--source-from`). */
	readonly sourceFrom?: string;
	/** How many reused cases to count again as a check of the cache (`--cache-verify`). */
	readonly cacheVerify?: number;
	/** The output `.svelte` files compile to (`--svelte`). */
	readonly svelte?: 'client' | 'server';
	/** Add these cases to the report already in `out`, of the same commit (`--append`). */
	readonly append?: boolean;
	/** Every frame of a failure in the log (`--debug`). */
	readonly debug?: boolean;
	/** Aborting kills the call's whole process tree; the promise rejects with `ABORTED`. */
	readonly signal?: AbortSignal;
	/** Progress, as it happens. A throw stops the run like an abort. */
	readonly onEvent?: (e: RunEvent) => void;
}

/** The keys of {@link RunCommandOptions} that are not config keys. */
const RUN_KEYS: ReadonlySet<string> = new Set([
	'root',
	'files',
	'filter',
	'out',
	'deps',
	'sha',
	'state',
	'measure',
	'timeMs',
	'sourceFrom',
	'cacheVerify',
	'svelte',
	'append',
	'debug',
	'signal',
	'onEvent'
]);

const LAYERS: readonly string[] = ['time', 'bytes', 'leaks'];

/** Where `run` was called from. */
export interface CallMode {
	/** The CLI: the child writes to its stdout and stderr, and the call answers with an exit code. */
	readonly cli: boolean;
}

/** How a call ended, for the CLI. */
export interface RunOutcome {
	readonly code: number;
	/** The child was killed by this signal: the CLI ends the same way. */
	readonly signal?: NodeJS.Signals;
	readonly report: Report | null;
}

/**
 * Count the cases of a project's bench files, in a child process Heisenbench owns: this process
 * loads no code under test and patches nothing. Resolves with the report, the same object the
 * JSON report file holds. Failed or unstable cases are in the report; the promise rejects (with a
 * {@link HeisenbenchError}) only when no report could be made. When the promise settles, every
 * process the call started has ended.
 */
export async function run(options: RunCommandOptions = {}): Promise<Report> {
	const r = await run_command(options, { cli: false });
	return r.report!;
}

/** {@link run}, and the CLI's `heisenbench run` (mode.cli). */
export async function run_command(options: RunCommandOptions, mode: CallMode): Promise<RunOutcome> {
	if (!mode.cli) check_options(options);
	const stop = new AbortController();
	const outer = options.signal;
	if (outer?.aborted) throw aborted(outer.reason);
	const forward = (): void => stop.abort(outer!.reason);
	outer?.addEventListener('abort', forward, { once: true });
	const event = (e: RunEvent): void => {
		if (options.onEvent === undefined || stop.signal.aborted) return;
		try {
			options.onEvent(e);
		} catch (thrown) {
			stop.abort(thrown);
		}
	};
	// Heisenbench's own lines from this side: printed by the CLI, `output` events for a caller
	const say = (stream: 'stdout' | 'stderr', line: string): void => {
		if (mode.cli) (stream === 'stdout' ? console.log : console.error)(line);
		else event({ type: 'output', stream, text: line + '\n' });
	};
	const scratch = mkdtempSync(join(tmpdir(), 'heisenbench-run-'));
	try {
		const call = prepare(options, mode, scratch);
		event({
			type: 'start',
			root: call.root,
			config: call.config_file,
			files: call.files,
			isolate: call.isolate
		});
		const common = {
			env: {
				...process.env,
				[CHANNEL_ENV]: '1',
				[CONFIG_ENV]: call.config_json
			} as NodeJS.ProcessEnv,
			stdio: mode.cli ? ('inherit' as const) : ('pipe' as const),
			exec_argv: mode.cli ? process.execArgv : [],
			signal: stop.signal,
			timeout_ms: call.limit?.timeoutMs,
			on_event: event
		};
		let r: RunOutcome;
		if (call.isolate) r = await isolated(call, common, mode, say, scratch);
		else {
			// what was at out before, put back if the child writes a bad line on the channel
			const put_back = call.scratch_out ? null : keep_out(call.out, join(scratch, 'before'));
			const end = await start_child({
				...common,
				args: ['run', ...call.files, ...call.flags, `--out=${call.out}`].concat(
					options.append ? ['--append'] : []
				)
			});
			const told = end.outcome === 'bad_channel' && put_back !== null ? put_back() : null;
			const not_kept = (): void => {
				if (told !== null) say('stderr', `heisenbench run: ${call.out} ${told}`);
			};
			// after the line that says why, on the CLI; before the rejection, for a caller
			if (!mode.cli) not_kept();
			r = mode.cli ? cli_outcome(end, call, say) : { code: 0, report: api_result(end, call) };
			if (mode.cli) not_kept();
		}
		// formal AbortRejects: an abort (or an onEvent throw) before the promise settles rejects,
		// even one that came after the last child ended
		if (stop.signal.aborted) throw aborted(stop.signal.reason);
		return r;
	} finally {
		outer?.removeEventListener('abort', forward);
		rmSync(scratch, { recursive: true, force: true });
	}
}

/** A call made ready: its files, flags for the child, config, where the report goes. */
interface Call {
	readonly root: string;
	readonly files: readonly string[];
	readonly flags: readonly string[];
	readonly config_file: string | null;
	/** The JSON file of the child's config. */
	readonly config_json: string;
	readonly isolate: boolean;
	readonly limit: Limit | undefined;
	/** Where `limits` came from, for its message. */
	readonly limit_where: string;
	readonly out: string;
	/** `out` is this call's own scratch file, not the caller's. */
	readonly scratch_out: boolean;
	readonly append: boolean;
}

function prepare(options: RunCommandOptions, mode: CallMode, scratch: string): Call {
	const root = resolve(options.root ?? process.cwd());
	if (!(existsSync(root) && statSync(root).isDirectory()))
		throw new HeisenbenchError(
			'INVALID_OPTIONS',
			`heisenbench run: root ${options.root} is not a directory`
		);
	const found = guard(() => find_config(root));
	const inline: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(options))
		if (is_config_key(k) && v !== undefined) inline[k] = v;
	// the CLI's --import, --conditions and --cache are flags, and go to the child as flags
	const as_flags = mode.cli ? ['import', 'conditions', 'cache'] : [];
	const keys = guard(() => check_keys(inline, 'run options'), 'INVALID_OPTIONS');
	const from_root = (p: string): string => resolve(root, p);
	const merged = merge_inline(found, keys, root, 'run options', as_flags);
	if (!mode.cli)
		for (const f of (merged?.import as string[] | undefined) ?? [])
			if (keys.import !== undefined && !(existsSync(f) && statSync(f).isFile()))
				throw new HeisenbenchError('INVALID_OPTIONS', `heisenbench run: import: no such file ${f}`);
	const config = merged as FoundConfig | null;

	// the CLI's files and out are the command line's, from the current directory (the child's too)
	const from_call = (p: string): string => (mode.cli ? p : from_root(p));
	let files: string[];
	if (options.files !== undefined) files = options.files.map(from_call);
	else if (keys.benches !== undefined)
		files = guard(() => glob_benches(keys.benches!, root, 'run options'), 'INVALID_OPTIONS').map(
			(p) => relative(process.cwd(), p) || p
		);
	else if (found?.benches !== undefined)
		files = guard(() => glob_benches(found.benches!, found.dir, found.file)).map(
			(p) => relative(process.cwd(), p) || p
		);
	else
		throw new HeisenbenchError(
			'INVALID_OPTIONS',
			'heisenbench run: which files? (none given, and no benches)'
		);
	if (!mode.cli) {
		if (files.length === 0)
			throw new HeisenbenchError('INVALID_OPTIONS', 'heisenbench run: which files? (none given)');
		for (const f of files)
			if (!(existsSync(f) && statSync(f).isFile()))
				throw new HeisenbenchError('INVALID_OPTIONS', `heisenbench run: no such file: ${f}`);
	}

	let out = options.out === undefined ? undefined : from_call(options.out);
	let scratch_out = false;
	if (out === undefined && config?.outDir !== undefined) {
		mkdirSync(config.outDir, { recursive: true });
		out = join(config.outDir, 'heisenbench-report.json');
	}
	if (out === undefined) {
		if (options.append)
			throw new HeisenbenchError('INVALID_OPTIONS', 'heisenbench run: append needs out');
		out = join(scratch, 'report.json');
		scratch_out = true;
	} else if (!mode.cli && !existsSync(dirname(resolve(out))))
		throw new HeisenbenchError(
			'INVALID_OPTIONS',
			`heisenbench run: out ${out}: no directory ${dirname(resolve(out))}`
		);

	const flags: string[] = [];
	const put = (k: string, v: string | number | undefined): void => {
		if (v !== undefined) flags.push(`--${k}=${v}`);
	};
	put('root', options.root);
	put('filter', options.filter);
	put(
		'deps',
		options.deps === undefined
			? undefined
			: options.deps === true
				? 'all'
				: options.deps === false
					? 'none'
					: options.deps.join(',')
	);
	put('sha', options.sha);
	put('state', options.state);
	put(
		'measure',
		options.measure === undefined
			? undefined
			: typeof options.measure === 'string'
				? options.measure
				: options.measure.join(',')
	);
	put('time-ms', options.timeMs);
	put('source-from', options.sourceFrom);
	put('cache-verify', options.cacheVerify);
	put('svelte', options.svelte);
	if (mode.cli) {
		put('import', options.import?.join(','));
		put('conditions', options.conditions?.join(','));
		put('cache', options.cache);
	}
	if (options.debug) flags.push('--debug');

	const config_json = join(scratch, 'config.json');
	writeFileSync(config_json, JSON.stringify(config));
	const limit = config?.limits?.run;
	return {
		root,
		files,
		flags,
		config_file: found?.file ?? null,
		config_json,
		isolate: config?.isolate === 'file',
		limit,
		limit_where: keys.limits !== undefined ? 'run options' : (found?.file ?? 'run options'),
		out,
		scratch_out,
		append: options.append === true
	};
}

/**
 * The config a call's children get: the config file's (`found`), each key given inline replacing
 * it whole, with the inline paths from `root`. Null when there is neither. `benches` and the keys
 * in `skip` are left out (the call passes them another way).
 */
export function merge_inline(
	found: FoundConfig | null,
	keys: HeisenbenchConfig,
	root: string,
	where: string,
	skip: readonly string[] = []
): FoundConfig | null {
	const from_root = (p: string): string => resolve(root, p);
	if (found === null && Object.keys(keys).length === 0) return null;
	const merged: Record<string, unknown> = { ...(found ?? { file: where, dir: root }) };
	for (const [k, v] of Object.entries(keys) as Array<[keyof HeisenbenchConfig, unknown]>) {
		if (skip.includes(k) || k === 'benches') continue;
		if (k === 'alias')
			merged.alias = Object.fromEntries(
				Object.entries(v as Record<string, string>).map(([a, p]) => [
					a,
					alias_is_path(p) ? from_root(p) : p
				])
			);
		else if (k === 'import') merged.import = (v as string[]).map(from_root);
		else if (k === 'cache' || k === 'outDir') merged[k] = from_root(v as string);
		else merged[k] = v;
	}
	return merged as unknown as FoundConfig;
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
			m.startsWith('heisenbench: ')
				? `heisenbench run: ${m.slice('heisenbench: '.length)}`
				: `heisenbench run: ${m}`,
			{ cause: e }
		);
	}
}

/** What the CLI exits with when its child ended: the child's exit code, or its signal. */
function cli_outcome(
	end: ChildEnd,
	call: Call,
	say: (s: 'stdout' | 'stderr', l: string) => void
): RunOutcome {
	if (end.outcome === 'aborted') throw aborted(end.reason);
	if (end.outcome === 'limit') {
		say('stderr', `heisenbench run: ${limit_words(call)}`);
		return { code: 1, report: null };
	}
	if (end.outcome === 'bad_channel') return told_bad_channel(end, say);
	return exit_outcome(end.exit);
}

/**
 * A child that wrote a line that is not a message on its channel, from the CLI: told on stderr
 * as the API's FAILED is, and the command fails (its signal, if one killed it, re-raised).
 *
 * @why Its exit code alone made `heisenbench run` end 0 with nothing said (test: api.test.ts ›
 * a line on the channel that is not a message is told and fails the command).
 */
/**
 * Without isolate, a bad channel line cannot be put on one file: the report the child wrote
 * is not kept, so no file at `out` reads as a clean run (isolate makes it a load error instead).
 *
 * @why The child wrote its report as if nothing broke, and only the exit code and stderr said
 * otherwise (test: api.test.ts › heisenbench run without isolate: after a line on fd 3, out is
 * left as it was before the run, never a report that looks clean).
 */
const KEPT_NOT =
	"is left as it was before this run: its process wrote on the channel, and which bench file did is not known (with isolate: 'file' that file is a load error and the rest are kept)";

/** An out that could not be copied before the run, and that is gone when the run looks. */
const COPY_GONE =
	"could not be kept before this run (it could not be copied), and nothing is there now: its process wrote on the channel, and which bench file did is not known (with isolate: 'file' that file is a load error and the rest are kept)";

/**
 * An out that could not be copied before the run, and that the child's report then replaced:
 * that report is removed, since the old out cannot be put back.
 *
 * @why Keeping out must never stop a clean run, and a report left after a bad channel line reads
 * as clean (test: api.test.ts › heisenbench run without isolate: after a line on fd 3, an out it
 * could not keep is never left as a report that looks clean, and nothing it did not write is
 * removed).
 */
const COPY_NOT =
	"could not be kept before this run (it could not be copied), so the report this run wrote there is removed: its process wrote on the channel, and which bench file did is not known (with isolate: 'file' that file is a load error and the rest are kept)";

/**
 * What is at `out` before a call, kept so it can be put back as it was: the function returned
 * puts it back, and says what it did, for stderr. A regular file (or the regular file a link
 * names, which is what write_json replaces) is copied to `kept` and put back whole, by a rename.
 * A link that names nothing, which write_json replaces with a file, is made again. Nothing there:
 * the file made since is removed. Anything else (`/dev/null`, a directory) is never touched.
 * A regular file that cannot be copied (no read access) is not kept: the run goes on, and the
 * file the child wrote in its place, if it wrote one, is removed.
 *
 * @why A copy that threw failed every run on an out it could not read, even a clean one, which
 * write_json writes by a rename (test: api.test.ts › run without isolate: an out it cannot read is
 * written over by a clean run, as before out was kept).
 *
 * @why A bare remove when out was not a regular file unlinked `--out /dev/null`, or failed and
 * hid the channel error (test: api.test.ts › heisenbench run without isolate: after a line on
 * fd 3, an out that is not a regular file is left as it was, and the channel error is what is
 * told). Between the child's write and the put back, `out` holds the child's report: a reader in
 * that window sees it.
 */
function keep_out(out: string, kept: string): () => string {
	let st: Stats;
	try {
		st = lstatSync(out);
	} catch (e) {
		// nothing there before: what is there now is the child's report
		if ((e as NodeJS.ErrnoException).code === 'ENOENT')
			return () => {
				rmSync(out, { force: true });
				return KEPT_NOT;
			};
		return () => KEPT_NOT;
	}
	let file = out;
	if (st.isSymbolicLink()) {
		let real: string;
		try {
			real = realpathSync(out);
		} catch {
			const link = readlinkSync(out);
			return () => {
				replace_whole(out, (temp) => symlinkSync(link, temp));
				return KEPT_NOT;
			};
		}
		st = statSync(real);
		if (!st.isFile()) return () => KEPT_NOT;
		file = real;
	} else if (!st.isFile()) return () => KEPT_NOT;
	try {
		copyFileSync(file, kept, constants.COPYFILE_FICLONE);
	} catch {
		const was = same_file(file);
		return () => {
			const now = same_file(file);
			if (now === null) return COPY_GONE;
			if (now === was) return KEPT_NOT;
			rmSync(file, { force: true });
			return COPY_NOT;
		};
	}
	return () => {
		replace_whole(file, (temp) => copyFileSync(kept, temp));
		return KEPT_NOT;
	};
}

/**
 * What tells one file at `path` from another put there by a rename: its inode and its change
 * time, in nanoseconds. Null when nothing is there.
 *
 * @why The inode alone is fooled: with `--measure` the child writes out twice, and on ext4 the
 * second file gets the inode the first rename freed; a new file's change time is when it was made
 * (test: api.test.ts › heisenbench run without isolate: after a line on fd 3, an out it could not
 * keep is never left as a report that looks clean, and nothing it did not write is removed). The
 * inode stays for a file system whose clock is too coarse to part the two times.
 */
function same_file(path: string): string | null {
	const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	return st === undefined ? null : `${st.dev}:${st.ino}:${st.ctimeNs}`;
}

/** Put `target` in place whole or not at all: made beside it by `make`, then renamed over it. */
function replace_whole(target: string, make: (temp: string) => void): void {
	const temp = join(dirname(target), `.${basename(target)}.${process.pid}.restore.tmp`);
	try {
		make(temp);
		renameSync(temp, target);
	} catch (e) {
		rmSync(temp, { force: true });
		throw e;
	}
}

function told_bad_channel(
	end: Extract<ChildEnd, { outcome: 'bad_channel' }>,
	say: (s: 'stdout' | 'stderr', l: string) => void
): RunOutcome {
	say('stderr', bad_channel(end.line).message);
	const r = exit_outcome(end.exit);
	return r.signal !== undefined || r.code !== 0 ? r : { code: 1, report: null };
}

/** A child's exit, as the CLI exits: its code, or (killed) its signal, which the CLI re-raises. */
function exit_outcome(exit: ChildExit): RunOutcome {
	if (exit.signal !== null) return { code: 1, signal: exit.signal, report: null };
	return { code: exit.code ?? 1, report: null };
}

/**
 * The report of a child that ended (for a caller), or the error it ended on. Only a child that
 * sent `result` wrote its report: one that ended without it (a bench that calls `process.exit`
 * first) is PROCESS_EXITED, whatever its exit code, and the file at `out` is never read.
 */
function api_result(end: ChildEnd, call: Call): Report {
	if (end.outcome === 'aborted') throw aborted(end.reason);
	if (end.outcome === 'limit')
		throw new HeisenbenchError('LIMIT_EXCEEDED', `heisenbench run: ${limit_words(call)}`);
	if (end.outcome === 'bad_channel') throw bad_channel(end.line);
	if (end.outcome === 'exited')
		throw new HeisenbenchError(
			'PROCESS_EXITED',
			`heisenbench run: ${end.spawn_error ?? `its process ${how(end.exit.code, end.exit.signal)} before it sent its result`}`
		);
	if (end.error) throw new HeisenbenchError(end.error.code, end.error.message);
	return read_result(call.out);
}

function bad_channel(line: string): HeisenbenchError {
	return new HeisenbenchError(
		'FAILED',
		`heisenbench run: its process wrote something that is not a message on its channel (fd ${CHANNEL_FD}): ${JSON.stringify(line)}`
	);
}

function how(code: number | null, signal: NodeJS.Signals | null): string {
	return signal !== null ? `was killed (${signal})` : `exited with ${code}`;
}

function aborted(reason: unknown): HeisenbenchError {
	return new HeisenbenchError(
		'ABORTED',
		'heisenbench run: aborted, and every process it started is gone',
		{ cause: reason }
	);
}

/** How a limit trip is told: the key that set it, and what was killed. */
function limit_words(call: Call): string {
	return `stopped at the limit of ${call.limit!.timeoutMs} ms (limits.run.timeoutMs in ${call.limit_where}), with every process it started`;
}

/** The report a child wrote (it sent `result`, or the isolated run moved it into place). */
function read_result(out: string): Report {
	if (!existsSync(out))
		throw new HeisenbenchError('FAILED', `heisenbench run: the child wrote no report to ${out}`);
	return JSON.parse(readFileSync(out, 'utf8')) as Report;
}

/**
 * `isolate: 'file'`: each bench file counts in a child of its own, one after another, each with
 * `--append` onto one report, so the report is the one `run <file> --append` per file writes,
 * byte for byte. The files' report is built in a scratch directory beside `out` and moved into
 * place at the end (with `append`, it starts from the report already there): a file that stops
 * early never leaves the report of an earlier run behind as if it were this one's.
 *
 * Under `limits.run`, each file has that long. A file stopped at its limit, or whose process ended
 * some other way before it wrote, is in the report as a load error that says so, never as a file
 * with no cases, and the run fails. So is a file whose process wrote a line on the channel that is
 * not a message: whatever it wrote to the report is undone, the files after it still count, and
 * the API then rejects with FAILED, as without isolate.
 *
 * @why One file's bad channel line used to stop the call and drop every other file's report
 * (test: api.test.ts › heisenbench run with isolate: a file that writes on fd 3 is a load error,
 * and the files before and after it are kept).
 */
async function isolated(
	call: Call,
	common: Omit<Parameters<typeof start_child>[0], 'args'>,
	mode: CallMode,
	say: (s: 'stdout' | 'stderr', l: string) => void,
	scratch: string
): Promise<RunOutcome> {
	const { read_report } = await import('../report-file.ts');
	const { existing_report_text } = await import('../sections.ts');
	const out = call.out;
	const dir = mkdtempSync(join(dirname(resolve(out)), '.heisenbench-isolate-'));
	const merged = join(dir, basename(out));
	// Ctrl-C exits from its handler (proc.ts), past the finally below
	const clean = (): void => rmSync(dir, { recursive: true, force: true });
	const off_exit = on_process_exit(clean);
	try {
		if (call.append && existing_report_text(out) !== null) {
			guard(() => read_report(out));
			writeFileSync(merged, readFileSync(out));
		}
		// files whose process ended before writing: load errors, never files with no cases
		const stopped: LoadError[] = [];
		let limited = 0;
		// the first line a file wrote on the channel that is not a message: the API's FAILED
		let bad_line: string | undefined;
		// in the call's scratch, never in `dir`, where the report is named as `out` is
		const kept = join(scratch, 'isolate-before.json');
		for (const file of call.files) {
			// the report before this file, put back if the file writes on the channel
			let before: string | null = null;
			if (existsSync(merged)) {
				copyFileSync(merged, kept, constants.COPYFILE_FICLONE);
				before = kept;
			}
			const end = await start_child({
				...common,
				env: { ...common.env, [SUPERVISED_ENV]: 'file' },
				args: ['run', file, ...call.flags, `--out=${merged}`, '--append']
			});
			const name = relative(call.root, resolve(file)).split(sep).join('/');
			const stop = (error: string): void => {
				stopped.push({ file: name, error });
				common.on_event?.({ type: 'file', file: name, status: 'stopped', error });
			};
			if (end.outcome === 'aborted') throw aborted(end.reason);
			if (end.outcome === 'limit') {
				say('stderr', `heisenbench run: ${file}: ${limit_words(call)}`);
				stop(`stopped at the limit of ${call.limit!.timeoutMs} ms (limits.run.timeoutMs)`);
				limited++;
				continue;
			}
			// a load error, as a file stopped at its limit: what it wrote is undone, the rest go on
			if (end.outcome === 'bad_channel') {
				if (before === null) rmSync(merged, { force: true });
				else copyFileSync(before, merged);
				const told = bad_channel(end.line).message;
				say('stderr', told);
				stop(told.slice('heisenbench run: '.length));
				bad_line ??= end.line;
				continue;
			}
			// as `run <file> --append` per file: by its exit code
			const code = end.exit.code;
			if (code === 2) {
				if (mode.cli) return { code: 2, report: null };
				const e = end.outcome === 'done' ? end.error : undefined;
				throw new HeisenbenchError(
					e?.code ?? 'INVALID_OPTIONS',
					e?.message ?? `heisenbench run: ${file}: exited with 2`
				);
			}
			if (code !== 0 && code !== 1) {
				// `run` exits 0 or 1 once its report is written: anything else ended before that
				const h =
					end.outcome === 'exited' && end.spawn_error !== undefined
						? end.spawn_error
						: how(end.exit.code, end.exit.signal);
				say('stderr', `heisenbench run: ${file}: its process ${h} before its cases were written`);
				stop(`its process ${h} before its cases were written`);
			}
		}
		// an onEvent that threw on the last file's events: nothing more is written
		if (common.signal?.aborted) throw aborted(common.signal.reason);
		if (!existsSync(merged)) {
			const line = 'heisenbench run: no file wrote a report';
			if (mode.cli) {
				say('stderr', line);
				return { code: 1, report: null };
			}
			if (bad_line !== undefined) throw bad_channel(bad_line);
			throw new HeisenbenchError(
				limited === call.files.length ? 'LIMIT_EXCEEDED' : 'PROCESS_EXITED',
				line
			);
		}
		const report = read_report(merged);
		if (stopped.length > 0) {
			const names = new Set(stopped.map((e) => e.file));
			report.load_errors = [
				...(report.load_errors ?? []).filter((e) => !names.has(e.file)),
				...stopped
			];
			write_json(merged, report);
		}
		renameSync(merged, out);
		if (!call.scratch_out)
			say(
				'stdout',
				`wrote ${out}: ${report.cases.length} cases from ${call.files.length} file(s), each in a process of its own`
			);
		if (report.cases.length === 0 && (report.load_errors ?? []).length === 0)
			say(
				'stderr',
				'heisenbench run: no bench cases (no file calls bench(), or --filter matched none)'
			);
		if (bad_line !== undefined && !mode.cli) throw bad_channel(bad_line);
		const bad =
			report.cases.length === 0 ||
			(report.load_errors ?? []).length > 0 ||
			report.cases.some((c) => c.error !== null || c.measure?.errors !== undefined);
		return { code: bad ? 1 : 0, report: mode.cli ? null : read_result(out) };
	} finally {
		off_exit();
		clean();
	}
}

/** The options a caller gave, checked: an unknown key or a wrong type is INVALID_OPTIONS. */
function check_options(o: RunCommandOptions): void {
	const bad = (m: string): never => {
		throw new HeisenbenchError('INVALID_OPTIONS', `heisenbench run: ${m}`);
	};
	if (o === null || typeof o !== 'object') bad('options must be an object');
	for (const k of Object.keys(o))
		if (!RUN_KEYS.has(k) && !is_config_key(k)) bad(`unknown option ${k}`);
	const text = (k: keyof RunCommandOptions): void => {
		const v = o[k];
		if (v !== undefined && (typeof v !== 'string' || v === '')) bad(`${k} must be a string`);
	};
	for (const k of ['root', 'filter', 'out', 'sha', 'sourceFrom'] as const) text(k);
	for (const k of ['append', 'debug'] as const)
		if (o[k] !== undefined && typeof o[k] !== 'boolean') bad(`${k} must be true or false`);
	if (
		o.files !== undefined &&
		!(Array.isArray(o.files) && o.files.every((f) => typeof f === 'string' && f !== ''))
	)
		bad('files must be an array of paths');
	if (
		o.deps !== undefined &&
		typeof o.deps !== 'boolean' &&
		!(Array.isArray(o.deps) && o.deps.every((d) => typeof d === 'string' && /^[^,\s]+$/.test(d)))
	)
		bad('deps must be true, false or an array of package names');
	if (o.state !== undefined && o.state !== 'fresh' && o.state !== 'shared')
		bad("state must be 'fresh' or 'shared'");
	if (o.svelte !== undefined && o.svelte !== 'client' && o.svelte !== 'server')
		bad("svelte must be 'client' or 'server'");
	if (
		o.measure !== undefined &&
		o.measure !== 'all' &&
		!(
			Array.isArray(o.measure) &&
			o.measure.length > 0 &&
			o.measure.every((l) => LAYERS.includes(l))
		)
	)
		bad(`measure must be 'all' or an array of ${LAYERS.join(', ')}`);
	if (o.timeMs !== undefined && !(typeof o.timeMs === 'number' && o.timeMs > 0))
		bad('timeMs must be a number above 0');
	if (
		o.cacheVerify !== undefined &&
		!(Number.isInteger(o.cacheVerify) && (o.cacheVerify as number) >= 0)
	)
		bad('cacheVerify must be a whole number');
	if (o.signal !== undefined && !(o.signal instanceof AbortSignal))
		bad('signal must be an AbortSignal');
	if (o.onEvent !== undefined && typeof o.onEvent !== 'function') bad('onEvent must be a function');
}
