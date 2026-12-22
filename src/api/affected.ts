import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { alias_is_path, check_keys, find_config } from '../config.ts';
import type { FoundConfig, HeisenbenchConfig } from '../config.ts';
import type { AffectedResult } from '../affected/types.ts';
import { CHANNEL_ENV, CHANNEL_FD, CONFIG_ENV } from './channel.ts';
import { start_child } from './launch.ts';
import { HeisenbenchError, code_of } from './errors.ts';
import type { CallMode, RunOutcome } from './run.ts';

/**
 * Options of {@link affected}: the flags of `heisenbench affected`, and the config keys it reads,
 * which replace the key of the same name in each commit's config (never merged into it).
 * Relative paths are from `root`. `limits` replaces the working tree's config's: it is how long
 * this call may run, not part of either commit.
 */
export interface AffectedOptions extends Pick<
	HeisenbenchConfig,
	'benches' | 'alias' | 'conditions' | 'limits'
> {
	/** The directory whose config and benches are read, in a git repository. Default: the current directory. */
	readonly root?: string;
	/** The commit the change is from (`--base`): the change starts at its merge base with `head`. */
	readonly base: string;
	/** The commit the change goes to (`--head`). Default: `HEAD`. */
	readonly head?: string;
	/** Aborting kills the call's whole process tree; the promise rejects with `ABORTED`. */
	readonly signal?: AbortSignal;
}

const KEYS: ReadonlySet<string> = new Set([
	'root',
	'base',
	'head',
	'signal',
	'benches',
	'alias',
	'conditions',
	'limits'
]);

/**
 * Which bench files and workspace packages the change from `base` to `head` reaches, with the
 * reasons, in a child process Heisenbench owns. A bench whose graph has an import Heisenbench
 * cannot see is `unknown`, never `unaffected`. When the promise settles, every process the call
 * started has ended.
 */
export async function affected(options: AffectedOptions): Promise<AffectedResult> {
	const r = await affected_command(options, { cli: false });
	return r.result!;
}

/** What the CLI prints and writes besides the call: `--json` and `--out`. */
export interface AffectedCliOutput {
	readonly json?: boolean;
	readonly out?: string;
}

/** {@link affected}, and the CLI's `heisenbench affected` (mode.cli: an exit code; the child prints). */
export async function affected_command(
	options: Partial<AffectedOptions>,
	mode: CallMode,
	cli: AffectedCliOutput = {}
): Promise<{ code: number; signal?: RunOutcome['signal']; result: AffectedResult | null }> {
	const bad = (m: string): never => {
		throw new HeisenbenchError('INVALID_OPTIONS', `heisenbench affected: ${m}`);
	};
	if (!mode.cli) {
		if (options === null || typeof options !== 'object') bad('options must be an object');
		for (const k of Object.keys(options)) if (!KEYS.has(k)) bad(`unknown option ${k}`);
		if (options.base === undefined) bad('base is required');
		for (const k of ['root', 'base', 'head'] as const) {
			const v = options[k];
			if (v !== undefined && (typeof v !== 'string' || v === '')) bad(`${k} must be a string`);
		}
		if (options.signal !== undefined && !(options.signal instanceof AbortSignal))
			bad('signal must be an AbortSignal');
	}
	if (options.signal?.aborted) throw aborted(options.signal.reason);
	const root = resolve(options.root ?? process.cwd());
	if (!mode.cli && !(existsSync(root) && statSync(root).isDirectory()))
		bad(`root ${options.root} is not a directory`);
	let found: FoundConfig | null;
	try {
		found = find_config(root);
	} catch (e) {
		throw new HeisenbenchError(code_of(e), `heisenbench affected: ${message(e)}`, { cause: e });
	}
	const inline: Record<string, unknown> = {};
	for (const k of ['benches', 'alias', 'conditions', 'limits'] as const)
		if (options[k] !== undefined) inline[k] = options[k];
	let keys: HeisenbenchConfig;
	try {
		keys = check_keys(inline, 'affected options');
	} catch (e) {
		throw new HeisenbenchError('INVALID_OPTIONS', `heisenbench affected: ${message(e)}`, {
			cause: e
		});
	}
	// the child gets only the inline keys: each commit's own config gives the rest
	// (affected/index.ts); the working tree's config gives only this call's limit
	const config: Record<string, unknown> | null =
		Object.keys(keys).length === 0 ? null : { file: 'affected options', dir: root };
	if (config !== null) {
		if (keys.benches !== undefined) config.benches = keys.benches;
		if (keys.alias !== undefined)
			config.alias = Object.fromEntries(
				Object.entries(keys.alias).map(([a, p]) => [a, alias_is_path(p) ? resolve(root, p) : p])
			);
		if (keys.conditions !== undefined) config.conditions = keys.conditions;
	}
	const limit = keys.limits !== undefined ? keys.limits.affected : found?.limits?.affected;
	const where =
		keys.limits !== undefined ? 'affected options' : (found?.file ?? 'affected options');

	const scratch = mkdtempSync(join(tmpdir(), 'heisenbench-affected-'));
	try {
		const out = mode.cli ? cli.out : join(scratch, 'affected.json');
		const flags: string[] = [];
		const put = (k: string, v: string | undefined): void => {
			if (v !== undefined) flags.push(`--${k}=${v}`);
		};
		put('root', mode.cli ? options.root : root);
		put('base', options.base);
		put('head', options.head);
		put('out', out);
		if (cli.json) flags.push('--json');
		const config_json = join(scratch, 'config.json');
		writeFileSync(config_json, JSON.stringify(config));
		const end = await start_child({
			args: ['affected', ...flags],
			env: { ...process.env, [CHANNEL_ENV]: '1', [CONFIG_ENV]: config_json } as NodeJS.ProcessEnv,
			stdio: mode.cli ? 'inherit' : 'pipe',
			exec_argv: mode.cli ? process.execArgv : [],
			signal: options.signal,
			timeout_ms: limit?.timeoutMs
		});
		if (end.outcome === 'aborted') throw aborted(end.reason);
		if (end.outcome === 'limit') {
			const line = `heisenbench affected: stopped at the limit of ${limit!.timeoutMs} ms (limits.affected.timeoutMs in ${where}), with every process it started`;
			if (mode.cli) {
				console.error(line);
				return { code: 1, result: null };
			}
			throw new HeisenbenchError('LIMIT_EXCEEDED', line);
		}
		const bad_line =
			end.outcome === 'bad_channel'
				? `heisenbench affected: its process wrote something that is not a message on its channel (fd ${CHANNEL_FD}): ${JSON.stringify(end.line)}`
				: null;
		if (mode.cli) {
			if (bad_line !== null) console.error(bad_line);
			const exit = end.exit;
			if (exit.signal !== null) return { code: 1, signal: exit.signal, result: null };
			const code = exit.code ?? 1;
			return { code: bad_line !== null && code === 0 ? 1 : code, result: null };
		}
		if (end.outcome === 'bad_channel') throw new HeisenbenchError('FAILED', bad_line!);
		if (end.outcome === 'exited') {
			const how =
				end.spawn_error ??
				(end.exit.signal !== null
					? `was killed (${end.exit.signal})`
					: `exited with ${end.exit.code}`);
			throw new HeisenbenchError(
				'PROCESS_EXITED',
				`heisenbench affected: its process ${how} before it sent its result`
			);
		}
		if (end.error) throw new HeisenbenchError(end.error.code, end.error.message);
		return { code: 0, result: JSON.parse(readFileSync(out!, 'utf8')) as AffectedResult };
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
		'heisenbench affected: aborted, and every process it started is gone',
		{ cause: reason }
	);
}
