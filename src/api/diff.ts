import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { check_keys, find_config } from '../config.ts';
import type { HeisenbenchConfig } from '../config.ts';
import type { DiffResult } from '../diff/index.ts';
import type { TimeComparison } from '../measure/time.ts';
import type { Report } from '../report.ts';
import type { SectionsDiff } from '../sections.ts';
import type { Ranking } from '../weight/rank.ts';
import { CHANNEL_ENV, CHANNEL_FD, CONFIG_ENV } from './channel.ts';
import { start_child } from './launch.ts';
import { HeisenbenchError, code_of } from './errors.ts';
import type { CallMode, RunOutcome } from './run.ts';

/** Options of {@link diff}: the flags of `heisenbench diff`, and the config's `limits`. */
export interface DiffCommandOptions {
	/** Where the config is looked up (for `limits.diff`). Default: the current directory. */
	readonly root?: string;
	/** A git checkout: the changed line ranges between `base` and `head` place each finding (`--repo`). */
	readonly repo?: string;
	/** The base commit (`--base`). Default: the base report's. */
	readonly base?: string;
	/** The head commit (`--head`). Default: the PR report's. */
	readonly head?: string;
	/** A `heisenbench time` comparison to append: its file, or the object (`--time`). */
	readonly time?: string | TimeComparison;
	/** App or real-traffic weights files: the change's real cost (`--weights`). */
	readonly weights?: readonly string[];
	/** Requests per day the weights stand for (`--requests-per-day`). */
	readonly requestsPerDay?: number;
	/** The odds of quadratic or worse a growth finding needs (`--superlinear-odds`). */
	readonly superlinearOdds?: number;
	/** Replaces the config's `limits`; only `limits.diff` is read. */
	readonly limits?: HeisenbenchConfig['limits'];
	/** Aborting kills the call's whole process tree; the promise rejects with `ABORTED`. */
	readonly signal?: AbortSignal;
}

/** What `heisenbench diff --json` writes, and the markdown `heisenbench diff` prints. */
export type DiffOutput = DiffResult &
	SectionsDiff & {
		readonly ranking?: Ranking;
		/** The markdown section, as `heisenbench diff` prints it (without the last newline). */
		readonly markdown: string;
	};

const KEYS: ReadonlySet<string> = new Set([
	'root',
	'repo',
	'base',
	'head',
	'time',
	'weights',
	'requestsPerDay',
	'superlinearOdds',
	'limits',
	'signal'
]);

/**
 * Compare two reports, in a child process Heisenbench owns: the findings, every section of
 * `heisenbench diff --json`, and its markdown. When the promise settles, every process the call
 * started has ended.
 */
export async function diff(
	base: Report,
	pr: Report,
	options: DiffCommandOptions = {}
): Promise<DiffOutput> {
	return diff_command({ base, pr }, options, { cli: false }).then((r) => r.output!);
}

/** The reports, as objects or (from the CLI) as the files they were read from. */
type Sides = { base: Report; pr: Report } | { paths: readonly [string, string] };

/** {@link diff}, and the CLI's `heisenbench diff` (mode.cli: an exit code; the child prints its errors). */
export async function diff_command(
	sides: Sides,
	options: DiffCommandOptions,
	mode: CallMode
): Promise<{
	code: number;
	signal?: RunOutcome['signal'];
	output: DiffOutput | null;
	json_text?: string;
}> {
	const bad = (m: string): never => {
		throw new HeisenbenchError('INVALID_OPTIONS', `heisenbench diff: ${m}`);
	};
	if (!mode.cli) {
		for (const k of Object.keys(options)) if (!KEYS.has(k)) bad(`unknown option ${k}`);
		for (const k of ['root', 'repo', 'base', 'head'] as const) {
			const v = options[k];
			if (v !== undefined && (typeof v !== 'string' || v === '')) bad(`${k} must be a string`);
		}
		for (const k of ['root', 'repo'] as const) {
			const v = options[k];
			if (v !== undefined && !(existsSync(v) && statSync(v).isDirectory()))
				bad(`${k} ${v} is not a directory`);
		}
		if (
			options.weights !== undefined &&
			!(Array.isArray(options.weights) && options.weights.every((w) => typeof w === 'string'))
		)
			bad('weights must be an array of paths');
		if (
			options.requestsPerDay !== undefined &&
			!(typeof options.requestsPerDay === 'number' && options.requestsPerDay > 0)
		)
			bad('requestsPerDay must be a number above 0');
		if (
			options.superlinearOdds !== undefined &&
			!(
				typeof options.superlinearOdds === 'number' &&
				options.superlinearOdds > 0 &&
				options.superlinearOdds <= 1
			)
		)
			bad('superlinearOdds must be a number in (0, 1]');
		if (options.signal !== undefined && !(options.signal instanceof AbortSignal))
			bad('signal must be an AbortSignal');
	}
	if (options.signal?.aborted) throw aborted(options.signal.reason);
	const root = resolve(options.root ?? process.cwd());
	let found;
	try {
		found = find_config(root);
	} catch (e) {
		throw new HeisenbenchError(code_of(e), `heisenbench diff: ${message(e)}`, { cause: e });
	}
	let limits = found?.limits;
	let where = found?.file ?? 'diff options';
	if (options.limits !== undefined) {
		try {
			limits = check_keys({ limits: options.limits }, 'diff options').limits;
		} catch (e) {
			throw new HeisenbenchError('INVALID_OPTIONS', `heisenbench diff: ${message(e)}`, {
				cause: e
			});
		}
		where = 'diff options';
	}
	const limit = limits?.diff;

	const scratch = mkdtempSync(join(tmpdir(), 'heisenbench-diff-'));
	try {
		let paths: readonly [string, string];
		if ('paths' in sides) paths = sides.paths;
		else {
			const { checked_report } = await import('../report-file.ts');
			const write = (side: 'base' | 'pr', r: Report): string => {
				let text: string | undefined;
				try {
					text = JSON.stringify(r);
				} catch {
					// below
				}
				if (text === undefined)
					throw new HeisenbenchError('INVALID_REPORT', `heisenbench diff: ${side} is not JSON`);
				try {
					checked_report(JSON.parse(text), side);
				} catch (e) {
					throw new HeisenbenchError('INVALID_REPORT', `heisenbench diff: ${message(e)}`);
				}
				const file = join(scratch, `${side}.json`);
				writeFileSync(file, text);
				return file;
			};
			paths = [write('base', sides.base), write('pr', sides.pr)];
		}
		const md = join(scratch, 'section.md');
		const json = join(scratch, 'diff.json');
		const flags: string[] = [`--out=${md}`, `--json=${json}`];
		const put = (k: string, v: string | number | undefined): void => {
			if (v !== undefined) flags.push(`--${k}=${v}`);
		};
		put('repo', options.repo);
		put('base', options.base);
		put('head', options.head);
		if (typeof options.time === 'object' && options.time !== null) {
			const t = join(scratch, 'time.json');
			writeFileSync(t, JSON.stringify(options.time));
			put('time', t);
		} else put('time', options.time);
		put('weights', options.weights?.join(','));
		put('requests-per-day', options.requestsPerDay);
		put('superlinear-odds', options.superlinearOdds);
		const config = join(scratch, 'config.json');
		writeFileSync(config, JSON.stringify(found ?? null));
		const end = await start_child({
			args: ['diff', paths[0], paths[1], ...flags],
			env: { ...process.env, [CHANNEL_ENV]: '1', [CONFIG_ENV]: config } as NodeJS.ProcessEnv,
			stdio: mode.cli ? 'inherit' : 'pipe',
			exec_argv: mode.cli ? process.execArgv : [],
			signal: options.signal,
			timeout_ms: limit?.timeoutMs
		});
		if (end.outcome === 'aborted') throw aborted(end.reason);
		if (end.outcome === 'limit') {
			const line = `heisenbench diff: stopped at the limit of ${limit!.timeoutMs} ms (limits.diff.timeoutMs in ${where}), with every process it started`;
			if (mode.cli) {
				console.error(line);
				return { code: 1, output: null };
			}
			throw new HeisenbenchError('LIMIT_EXCEEDED', line);
		}
		const bad =
			end.outcome === 'bad_channel'
				? `heisenbench diff: its process wrote something that is not a message on its channel (fd ${CHANNEL_FD}): ${JSON.stringify(end.line)}`
				: null;
		// told as the API's FAILED is, and the command fails, never a quiet exit 0
		if (mode.cli && bad !== null) {
			console.error(bad);
			if (end.exit.signal !== null) return { code: 1, signal: end.exit.signal, output: null };
			return { code: end.exit.code || 1, output: null };
		}
		if (mode.cli && (end.outcome !== 'done' || end.exit.code !== 0)) {
			// the child printed its own errors; a signal that killed it, the CLI re-raises
			if (end.exit.signal !== null) return { code: 1, signal: end.exit.signal, output: null };
			return { code: end.exit.code ?? 1, output: null };
		}
		if (end.outcome === 'bad_channel') throw new HeisenbenchError('FAILED', bad!);
		if (end.outcome === 'exited') {
			const how =
				end.spawn_error ??
				(end.exit.signal !== null
					? `was killed (${end.exit.signal})`
					: `exited with ${end.exit.code}`);
			throw new HeisenbenchError(
				'PROCESS_EXITED',
				`heisenbench diff: its process ${how} before it sent its result`
			);
		}
		// it sent its result, or the error it stopped on
		if (end.error) throw new HeisenbenchError(end.error.code, end.error.message);
		const text = readFileSync(md, 'utf8');
		const json_text = readFileSync(json, 'utf8');
		const output = {
			...(JSON.parse(json_text) as object),
			markdown: text.endsWith('\n') ? text.slice(0, -1) : text
		} as DiffOutput;
		return { code: 0, output, json_text };
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

function message(e: unknown): string {
	const m = e instanceof Error ? e.message : String(e);
	return m.startsWith('heisenbench: ') ? m.slice('heisenbench: '.length) : m;
}

function aborted(reason: unknown): HeisenbenchError {
	return new HeisenbenchError(
		'ABORTED',
		'heisenbench diff: aborted, and every process it started is gone',
		{
			cause: reason
		}
	);
}
