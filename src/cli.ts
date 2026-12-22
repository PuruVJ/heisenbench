#!/usr/bin/env node
import './v8-flags.ts';
import './warnings.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import { constants } from 'node:os';
import { join, resolve } from 'node:path';
import {
	exit_on_signals,
	exit_when_idle,
	kill_process_tree,
	supervise,
	watch_supervisor
} from './proc.ts';
import {
	CHANNEL_ENV,
	CONFIG_ENV,
	SUPERVISED_ENV,
	close_channel,
	open_channel,
	send
} from './api/channel.ts';
import { HeisenbenchError, code_of, is_usage } from './api/errors.ts';
import { run_command } from './api/run.ts';
import type { RunOutcome } from './api/run.ts';
import { diff_command } from './api/diff.ts';
import { affected_command } from './api/affected.ts';
import type { Layer } from './measure/index.ts';
import { find_config } from './config.ts';
import { set_build } from './transform/env.ts';
import type { Command, FoundConfig, Limit } from './config.ts';
import { UsageError } from './usage.ts';
import { one_line } from './one-line.ts';
import { own_file } from './own.ts';
import {
	HELP,
	SPECS,
	apply_config,
	check_args,
	check_dirs,
	deps_of,
	parse_flags
} from './cli-args.ts';

/*
 * The CLI's entry. It loads what reads the command line and the config, and the programmatic
 * API's `run`, `diff` and `affected`, which `heisenbench run`, `diff` and `affected` are; every
 * other command (and a child of `run` or `diff`) loads cli-main.ts once the config is read (a
 * child of `affected` loads only affected/). Start cost: a plain
 * `heisenbench run` loads the commands once, in its child.
 */

/**
 * This process's HEISENBENCH_SUPERVISED, and whether it is a child of `run` or `diff` (with its
 * config), out of `process.env` before any code under test loads: code that walks the environment
 * counts the same in a child and from the command line.
 */
const SUPERVISED = process.env[SUPERVISED_ENV];
const CHANNEL = process.env[CHANNEL_ENV] !== undefined;
const CHANNEL_CONFIG = process.env[CONFIG_ENV];
delete process.env[SUPERVISED_ENV];
delete process.env[CHANNEL_ENV];
delete process.env[CONFIG_ENV];

/** A child's config, as `run` or `diff` merged it (api/run.ts): no file is searched for. */
function channel_config(): FoundConfig | null {
	if (CHANNEL_CONFIG === undefined) throw new Error('heisenbench: a child with no config input');
	return JSON.parse(readFileSync(CHANNEL_CONFIG, 'utf8')) as FoundConfig | null;
}

async function main(argv: string[]): Promise<number> {
	const [cmd, ...rest] = argv;
	if (cmd === undefined || cmd === 'help' || cmd === '--help' || cmd === '-h') {
		console.log(HELP);
		return cmd === undefined ? 2 : 0;
	}
	if (!Object.hasOwn(SPECS, cmd)) {
		throw new UsageError(
			cmd.startsWith('-') ? `give a command before ${cmd}` : `unknown command ${cmd}`
		);
	}
	const command = cmd as Command;
	// a command under limits, or a child of run or diff: it goes, with its whole tree, when its
	// supervisor does
	if (SUPERVISED !== undefined || CHANNEL) watch_supervisor();
	const parsed = parse_flags(command, rest);
	if (parsed.flags.has('help')) {
		console.log(HELP);
		return 0;
	}
	// one config per run: the nearest at or above the run's root, for every setting and every file
	const config = CHANNEL
		? channel_config()
		: find_config(resolve(parsed.flags.get('root') ?? process.cwd()));
	set_build(config);
	const { positional, flags } = check_args(command, parsed, config);
	if (config !== null) apply_config(command, flags, config);
	check_dirs(cmd, flags);
	// `run` and `diff` from the command line: the programmatic API, its child printing here
	if (!CHANNEL && command === 'run') return cli_run(positional, flags);
	if (!CHANNEL && command === 'diff') return cli_diff(positional, flags);
	if (command === 'affected') {
		if (!CHANNEL) return cli_affected(flags);
		const { affected_main } = await import('./affected/cli.ts');
		return affected_main(flags, config);
	}
	if (command === 'gate') return cli_gate(flags);
	if (command === 'pr') return cli_pr(flags, config);
	if (config !== null && SUPERVISED === undefined && !CHANNEL) {
		const limit = config.limits?.[command];
		if (limit !== undefined) return supervised_command(command, argv, config, limit);
	}
	const { command_main } = await import('./cli-main.ts');
	return command_main(command, positional, flags, config, SUPERVISED);
}

/** `heisenbench run`: {@link run_command}, its child writing to this process's stdout and stderr. */
async function cli_run(files: string[], flags: Map<string, string>): Promise<number> {
	const list = (k: string): string[] | undefined => flags.get(k)?.split(',');
	const num = (k: string): number | undefined => (flags.has(k) ? Number(flags.get(k)) : undefined);
	const measure = flags.get('measure');
	const r = await run_command(
		{
			root: flags.get('root'),
			files,
			filter: flags.get('filter'),
			out: flags.get('out') ?? 'heisenbench-report.json',
			deps: flags.has('deps') ? deps_of(flags.get('deps'), true) : undefined,
			sha: flags.get('sha'),
			state: flags.get('state') as 'fresh' | 'shared' | undefined,
			measure:
				measure === undefined || measure === 'all' ? measure : (measure.split(',') as Layer[]),
			timeMs: num('time-ms'),
			sourceFrom: flags.get('source-from'),
			cacheVerify: num('cache-verify'),
			svelte: flags.get('svelte') as 'client' | 'server' | undefined,
			append: flags.has('append'),
			debug: flags.has('debug'),
			import: list('import'),
			conditions: list('conditions'),
			cache: flags.get('cache')
		},
		{ cli: true }
	);
	return exit_code(r);
}

/**
 * `heisenbench diff`: {@link diff_command} on the two files (read here first, so a file that is not
 * a report is told as before), its section printed or written here.
 */
async function cli_diff(files: string[], flags: Map<string, string>): Promise<number> {
	const { read_report } = await import('./report-file.ts');
	read_report(files[0]);
	read_report(files[1]);
	const num = (k: string): number | undefined => (flags.has(k) ? Number(flags.get(k)) : undefined);
	const r = await diff_command(
		{ paths: [files[0], files[1]] },
		{
			repo: flags.get('repo'),
			base: flags.get('base'),
			head: flags.get('head'),
			time: flags.get('time'),
			weights: flags.get('weights')?.split(','),
			requestsPerDay: num('requests-per-day'),
			superlinearOdds: num('superlinear-odds')
		},
		{ cli: true }
	);
	if (r.output === null) return exit_code(r);
	const out = flags.get('out');
	if (out) writeFileSync(out, r.output.markdown + '\n');
	else console.log(r.output.markdown);
	const json = flags.get('json');
	if (json) writeFileSync(json, r.json_text!);
	return 0;
}
/** `heisenbench affected`: {@link affected_command}, its child printing here. */
async function cli_affected(flags: Map<string, string>): Promise<number> {
	const r = await affected_command(
		{ root: flags.get('root'), base: flags.get('base'), head: flags.get('head') },
		{ cli: true },
		{ json: flags.has('json'), out: flags.get('out') }
	);
	return exit_code(r);
}

/** What `heisenbench gate` prints when each step starts. */
const GATE_STEPS = {
	run: 'counting the bench files',
	inventory: 'taking stock of the sources',
	tests: 'running the tests with the recorder on',
	replay: 'replaying what the tests recorded',
	base: "taking stock of the base commit's sources"
} as const;

/**
 * `heisenbench gate`: {@link gate}, its steps' output written here as it comes, then its
 * Markdown. Exits 1 when the gate fails.
 */
async function cli_gate(flags: Map<string, string>): Promise<number> {
	const { gate } = await import('./api/gate.ts');
	const from_here = (k: string): string | undefined =>
		flags.has(k) ? resolve(flags.get(k)!) : undefined;
	const r = await gate({
		root: flags.get('root'),
		strict: flags.has('strict'),
		base: flags.get('base'),
		out: from_here('out'),
		md: from_here('md'),
		debug: flags.has('debug'),
		onEvent: (e) => {
			if (e.type === 'output')
				(e.stream === 'stdout' ? process.stdout : process.stderr).write(e.text);
			else if (e.type === 'step' && e.status === 'start')
				console.log(`heisenbench gate: ${GATE_STEPS[e.step]}`);
		}
	});
	console.log(r.markdown);
	return r.pass ? 0 : 1;
}

/** What `heisenbench pr` prints when each step starts. */
const PR_STEPS = {
	affected: 'finding the bench files the change reaches',
	'head-tree': 'writing the head tree from git',
	'base-tree': 'writing the base tree from git',
	install: 'installing the trees written from git',
	counts: 'counting the bench files on both sides',
	merge: 'merging and comparing'
} as const;

/**
 * `heisenbench pr`: {@link pr}, its steps and the install's output written here as they come,
 * then its section. Writes the out folder (`heisenbench-pr`, or the config's outDir). Exits 1
 * when a bench file was not counted on a side.
 */
async function cli_pr(flags: Map<string, string>, config: FoundConfig | null): Promise<number> {
	const { pr } = await import('./api/pr.ts');
	const { complete } = await import('./pr/result.ts');
	const base = flags.get('base');
	if (base === undefined)
		throw new UsageError('pr needs --base, the branch or commit to compare with');
	const num = (k: string): number | undefined => {
		if (!flags.has(k)) return undefined;
		const n = Number(flags.get(k));
		if (!Number.isFinite(n)) throw new UsageError(`--${k} takes a number`);
		return n;
	};
	const out = flags.get('out');
	const root = resolve(flags.get('root') ?? '.');
	const r = await pr({
		root,
		base,
		head: flags.get('head'),
		layers: flags.get('layers')?.split(',') as Array<'counts'> | undefined,
		jobs: num('jobs'),
		budgetMs: num('budget-ms'),
		all: flags.has('all') || undefined,
		baseDir: flags.has('base-dir') ? resolve(flags.get('base-dir')!) : undefined,
		// the config is the one at --root (main): its outDir, else heisenbench-pr in the root
		out: out !== undefined ? resolve(out) : join(config?.outDir ?? root, 'heisenbench-pr'),
		maxChars: num('max-chars'),
		debug: flags.has('debug') || undefined,
		onEvent: (e) => {
			if (e.type === 'output' && e.file === undefined)
				(e.stream === 'stdout' ? process.stdout : process.stderr).write(e.text);
			else if (e.type === 'step' && e.status === 'start')
				console.log(`heisenbench pr: ${PR_STEPS[e.step]}`);
		}
	});
	console.log(r.markdown);
	return complete(r) ? 0 : 1;
}

/** A signal that killed the child: this process ends by it too, once its own work is done. */
let reraise: NodeJS.Signals | undefined;

/** The CLI's exit code for a call that ended; a signal that killed the child, re-raised at the end. */
function exit_code(r: Pick<RunOutcome, 'code' | 'signal'>): number {
	if (r.signal === undefined) return r.code;
	reraise = r.signal;
	return 128 + (constants.signals[r.signal] ?? 0);
}

/** How a limit trip is told: the key that set it, and what was killed. */
function limit_words(cmd: Command, limit: Limit, config: FoundConfig): string {
	return `stopped at the limit of ${limit.timeoutMs} ms (limits.${cmd}.timeoutMs in ${config.file}), with every process it started`;
}

/**
 * A command under the config's `limits`: the same command line in a child of its own, killed with
 * its whole tree (proc.ts kill_process_tree) when it runs past the limit. Its exit code is the
 * child's; past the limit, 1.
 */
async function supervised_command(
	cmd: Command,
	argv: readonly string[],
	config: FoundConfig,
	limit: Limit
): Promise<number> {
	const r = await supervise([own_file('cli'), ...argv], {
		env: { ...process.env, [SUPERVISED_ENV]: '1' },
		timeout_ms: limit.timeoutMs
	});
	if (r.timed_out) {
		console.error(`heisenbench ${cmd}: ${limit_words(cmd, limit, config)}`);
		return 1;
	}
	return r.code ?? 1;
}

/**
 * In a child of `run` or `diff`: once this process is leaving and every `exit` listener has run
 * (the code under test's too, which may start a process), kill every process below it, then close
 * the channel (formal/ProcessShutdown.tla `Final`).
 *
 * @why An `exit` listener of this module's runs before those the bench adds later, and a process
 * one of those starts would outlive the call (test: api.test.ts › a process a bench starts from an
 * exit listener of its own). So the kill runs after `process.emit('exit')` returns: Node emits
 * `exit` through `process.emit`, from `process.exit` and from the natural end alike. An `exit`
 * listener that calls `process.exit` again goes straight to `process.reallyExit`, so that runs it
 * too (test: api.test.ts › an exit listener that starts a process and then calls process.exit).
 * `emit` is set on the prototype `process` has of its own (not on `process`), so the code under
 * test sees the same own keys.
 *
 * @why Only the real exit runs it: Node sets `process._exiting` before it emits `exit`, on the
 * natural end and in `process.exit` (Node 26.4 on), and a bench or library that calls
 * `process.emit('exit')` by hand does not. A hand call inside a real `exit` listener is nested:
 * only the outermost `exit` emit runs it (test: api.test.ts › a bench that emits exit by hand is
 * not ended by it). formal `HandEmit`.
 */
function channel_exit(): void {
	let done = false;
	const final = (): void => {
		if (done) return;
		done = true;
		kill_process_tree(process.pid, { spare_root: true });
		close_channel();
	};
	const exiting = (): boolean => (process as unknown as { _exiting?: boolean })._exiting === true;
	let depth = 0;
	const emit = process.emit;
	Object.defineProperty(Object.getPrototypeOf(process) as object, 'emit', {
		value: function (this: NodeJS.Process, event: string | symbol, ...args: unknown[]): boolean {
			if (event !== 'exit')
				return (emit as (e: string | symbol, ...a: unknown[]) => boolean).call(
					this,
					event,
					...args
				);
			depth++;
			try {
				return (emit as (e: string | symbol, ...a: unknown[]) => boolean).call(
					this,
					event,
					...args
				);
			} finally {
				depth--;
				if (depth === 0 && exiting()) final();
			}
		},
		writable: true,
		configurable: true,
		enumerable: false
	});
	const p = process as unknown as { reallyExit: (code?: number) => never };
	const really = p.reallyExit;
	p.reallyExit = (code?: number): never => {
		final();
		return really.call(process, code);
	};
}

const ERROR_PREFIX = 'heisenbench: ';

/** Errors as Heisenbench prints them: one line, `heisenbench <cmd>: ...`; the stack only with --debug. */
function message_of(e: unknown): string {
	const m = one_line(e);
	return m.startsWith(ERROR_PREFIX) ? m.slice(ERROR_PREFIX.length) : m;
}

const argv = process.argv.slice(2);
const debug = argv.includes('--debug') || process.env.HEISENBENCH_DEBUG === '1';
const command = argv[0] !== undefined && Object.hasOwn(SPECS, argv[0]) ? argv[0] : null;
const prefix = command ? `heisenbench ${command}` : 'heisenbench';
let stray = 0;
// Code a bench file started and nobody awaited (a rejected promise, a throwing timer) is reported
// and the run goes on; the exit code says something went wrong.
const stray_error = (e: unknown): void => {
	stray++;
	// after the end too: a bench's timer that throws while the process winds down
	process.exitCode = 1;
	console.error(
		`${prefix}: an error outside any case: ${debug && e instanceof Error ? e.stack : message_of(e)}`
	);
};
process.on('unhandledRejection', stray_error);
process.on('uncaughtException', stray_error);
exit_on_signals();

if (CHANNEL) {
	open_channel();
	channel_exit();
}

let code: number;
try {
	code = await main(argv);
} catch (e) {
	if (CHANNEL) send({ t: 'error', code: code_of(e), message: `${prefix}: ${message_of(e)}` });
	if (e instanceof HeisenbenchError) {
		// run or diff from the command line, refused before its child started
		console.error(
			is_usage(e.code)
				? `${e.message}\nRun \`heisenbench --help\` for every command and option.`
				: e.message
		);
		code = is_usage(e.code) ? 2 : 1;
	} else if (e instanceof UsageError) {
		console.error(
			`${prefix}: ${message_of(e)}\nRun \`heisenbench --help\` for every command and option.`
		);
		code = 2;
	} else {
		// Heisenbench's own errors say what to fix; anything else may need the stack.
		const own = one_line(e).startsWith('heisenbench');
		console.error(
			debug && e instanceof Error
				? (e.stack ?? e.message)
				: `${prefix}: ${message_of(e)}${own ? '' : ' (--debug shows where)'}`
		);
		code = 1;
	}
}
if (stray > 0 && code === 0) code = 1;
// the child of `run` or `diff` was killed by a signal: so is this process, as when it counted
// itself (a signal it handles exits with 128 + its number, as `code` already is)
if (reraise !== undefined) process.kill(process.pid, reraise);
exit_when_idle(code, prefix);
