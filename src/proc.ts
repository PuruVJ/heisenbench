import { execFileSync, spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { with_conditions } from './loader/conditions-env.ts';
import type { EncodedBuild } from './loader/internal-env.ts';
import { own_url } from './own.ts';

/*
 * Child processes Heisenbench starts (measure layers, engine health, the counted app server), and the
 * rules that keep them from outliving the run:
 *
 * - each one is tracked while it runs; Ctrl-C or a kill of the parent (SIGINT, SIGTERM, SIGHUP)
 *   kills every tracked child, with its own children (its process group), before the parent exits;
 * - a child watches its parent and exits when the parent is gone (a SIGKILL that no handler sees);
 * - a child that runs past its time limit is killed with its whole group;
 * - a command run under a config limit or isolate (supervise) is killed with its whole tree: every
 *   process below it, in any process group, Heisenbench's own detached children included. That is
 *   so past its limit, on a signal to the supervisor, and when the supervisor is gone (a thread of
 *   the supervised command watches for it, so a main thread that never yields cannot stop it).
 */

/** Tracked children; `true`: killed with its whole tree (kill_process_tree), not only its group. */
const live = new Map<ChildProcess, boolean>();

const POSIX = process.platform !== 'win32';

function kill_tree(child: ChildProcess, signal: NodeJS.Signals): void {
	if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
	try {
		// A detached child leads its own process group: the minus sign reaches everything in it.
		if (POSIX) process.kill(-child.pid, signal);
		else child.kill(signal);
	} catch {
		try {
			child.kill(signal);
		} catch {
			// already gone
		}
	}
}

/**
 * Track a child until it exits (killed with the parent; see exit_on_signals). `whole_tree`: it is
 * killed with every process below it, whatever group each is in (supervise).
 */
export function track(child: ChildProcess, whole_tree = false): ChildProcess {
	live.set(child, whole_tree);
	child.once('exit', () => live.delete(child));
	return child;
}

/** Kill every tracked child and its group (or its whole tree, for a supervised one). */
export function kill_children(signal: NodeJS.Signals = 'SIGKILL'): void {
	for (const [c, whole_tree] of live) {
		if (whole_tree && c.pid !== undefined && c.exitCode === null && c.signalCode === null)
			kill_process_tree(c.pid);
		else kill_tree(c, signal);
	}
	live.clear();
}

const SIGNALS: Record<string, number> = { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 };
let handling = false;

/** In the CLI: a signal kills the children first, then exits with 128 + its number. */
export function exit_on_signals(): void {
	if (handling) return;
	handling = true;
	for (const [name, n] of Object.entries(SIGNALS)) {
		process.once(name as NodeJS.Signals, () => {
			kill_children();
			process.stderr.write(`\nheisenbench: stopped (${name})\n`);
			process.exit(128 + n);
		});
	}
	process.once('exit', () => kill_children());
}

/** How long a finished CLI waits for its event loop to empty before it exits anyway. */
export const IDLE_EXIT_MS = 2000;

/**
 * The CLI's way out once its work is written: exit code `code`, and the process ends when its event
 * loop is empty, the way Node ends a script (every handle Heisenbench opened is closed by then).
 * Something a bench left open (a timer, a socket, a server) must not keep it up: after `grace_ms`
 * it names what is still open and exits. By then the main thread has sat idle for `grace_ms`, so
 * no compile or GC work started by the run is still in flight (see v8-flags.ts).
 */
export function exit_when_idle(code: number, label: string, grace_ms = IDLE_EXIT_MS): void {
	process.exitCode = code;
	const t = setTimeout(() => {
		const counts = new Map<string, number>();
		for (const r of process.getActiveResourcesInfo()) counts.set(r, (counts.get(r) ?? 0) + 1);
		// stdout and stderr on a pipe or a terminal are listed, but do not keep the loop up
		for (const s of [process.stdout, process.stderr]) {
			const handle = (s as { _handle?: object })._handle;
			const name = handle ? `${handle.constructor.name}Wrap` : '';
			const n = counts.get(name) ?? 0;
			if (n > 1) counts.set(name, n - 1);
			else counts.delete(name);
		}
		const named = [...counts].map(([r, n]) => (n > 1 ? `${r} (${n})` : r)).join(', ');
		process.stderr.write(
			`${label}: done, but ${named || 'something'} still kept the process alive after ${grace_ms} ms (a bench left it open); exiting\n`,
			() => process.exit()
		);
	}, grace_ms);
	t.unref();
}

/**
 * In a supervised command (supervise): when the supervisor is gone, kill this process with its
 * whole tree. The watch runs in a thread of its own, so it works while the main thread is blocked
 * (a bench in `Atomics.wait`, a loop that never ends), where a timer of watch_parent never fires.
 * The thread loads no hook and no preload of the main thread's (`execArgv: []`).
 */
export function watch_supervisor(): void {
	const w = new Worker(own_url('watch-supervisor'), {
		workerData: { parent: process.ppid },
		execArgv: []
	});
	w.unref();
}

/** In a child: exit when the parent that started it is gone. */
export function watch_parent(): void {
	const parent = process.ppid;
	const t = setInterval(() => {
		if (process.ppid !== parent) process.exit(1);
	}, 500);
	t.unref();
	process.once('disconnect', () => process.exit(1));
}

export interface RunResult {
	stdout: string;
	stderr: string;
}

export class ProcessError extends Error {
	stdout: string;
	stderr: string;
	code: number | null;
	signal: NodeJS.Signals | null;
	timed_out: boolean;
	constructor(
		message: string,
		o: {
			stdout: string;
			stderr: string;
			code: number | null;
			signal: NodeJS.Signals | null;
			timed_out: boolean;
		}
	) {
		super(message);
		this.stdout = o.stdout;
		this.stderr = o.stderr;
		this.code = o.code;
		this.signal = o.signal;
		this.timed_out = o.timed_out;
	}
}

/** How a process Heisenbench starts is run (run_process). */
export interface ProcessOptions {
	/**
	 * The build settings the child builds code with (`import.meta.env`, `define`): those of the
	 * root the caller works on, read once when its entry started (transform/env.ts build_for), or
	 * null for a child that works on no root of the caller's (npm, a command that finds its own
	 * config). Always given: a child never takes them from a setting of this process, so two
	 * entries on two roots at once each give their own children their own.
	 */
	build: EncodedBuild | null;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	timeout_ms?: number;
	max_buffer?: number;
	/** false: the child gets none of this process's own `--conditions`, alias or `--svelte` (loader/internal-env.ts). */
	inherit?: boolean;
}

/**
 * The environment run_process starts a child with: `env` (default `process.env`) with the
 * command's own variables, `build` as its build settings, and the resolve loader first in its
 * NODE_OPTIONS when it has any (conditions-env.ts).
 */
export function child_env(o: Pick<ProcessOptions, 'build' | 'env' | 'inherit'>): NodeJS.ProcessEnv {
	return with_conditions(o.env ?? process.env, o.build, o.inherit ?? true);
}

/**
 * Run a command to its end, tracked, in its own process group, with a time limit that kills the
 * group. Output is kept up to `max_buffer` bytes per stream (the end is kept).
 */
export function run_process(
	cmd: string,
	args: readonly string[],
	o: ProcessOptions
): Promise<RunResult> {
	const max = o.max_buffer ?? 64 * 1024 * 1024;
	return new Promise((resolve, reject) => {
		const child = track(
			spawn(cmd, args, {
				cwd: o.cwd,
				env: child_env(o),
				stdio: ['ignore', 'pipe', 'pipe'],
				detached: POSIX
			})
		);
		let stdout = '';
		let stderr = '';
		const keep = (s: string, d: Buffer): string => {
			const t = s + d.toString('utf8');
			return t.length > max ? t.slice(t.length - max) : t;
		};
		child.stdout!.on('data', (d: Buffer) => (stdout = keep(stdout, d)));
		child.stderr!.on('data', (d: Buffer) => (stderr = keep(stderr, d)));
		let timed_out = false;
		const timer =
			o.timeout_ms === undefined
				? null
				: setTimeout(() => {
						timed_out = true;
						kill_tree(child, 'SIGKILL');
					}, o.timeout_ms);
		timer?.unref();
		child.once('error', (e) => {
			if (timer) clearTimeout(timer);
			reject(new ProcessError(e.message, { stdout, stderr, code: null, signal: null, timed_out }));
		});
		child.once('close', (code, signal) => {
			if (timer) clearTimeout(timer);
			if (code === 0 && !timed_out) return resolve({ stdout, stderr });
			const why = timed_out
				? `did not finish within ${Math.round((o.timeout_ms ?? 0) / 1000)} s`
				: signal
					? `was killed (${signal})`
					: `exited with ${code}`;
			reject(new ProcessError(why, { stdout, stderr, code, signal, timed_out }));
		});
	});
}

/** One row of the process table. */
interface Row {
	pid: number;
	ppid: number;
	pgid: number;
}

/**
 * The process table (pid, parent, group), or null when `ps` cannot give it. The `ps` that reads it
 * is left out: it is a child of this process while it runs, and gone once it has printed.
 */
function process_table(): Row[] | null {
	const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,pgid='], {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'ignore']
	});
	// @why on its own process, kill_process_tree would find each ps it ran as a new child, read
	// the table 50 times and signal pids that had exited (test: proc-tree.test.ts › kill_process_tree
	// on its own process ... never its own ps)
	if (r.error !== undefined || r.status !== 0) return null;
	const rows: Row[] = [];
	for (const line of r.stdout.split('\n')) {
		const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number);
		if (pid === r.pid) continue;
		if (Number.isInteger(pid) && Number.isInteger(ppid) && Number.isInteger(pgid))
			rows.push({ pid: pid!, ppid: ppid!, pgid: pgid! });
	}
	return rows;
}

function signal(target: number, sig: NodeJS.Signals): void {
	try {
		process.kill(target, sig);
	} catch {
		// already gone, or never ours
	}
}

/** How many times the tree is read again while it still grows. */
const TREE_ROUNDS = 50;

/**
 * Kill `root` and every process below it, whatever process group each one leads. Each process
 * found is stopped first (SIGSTOP), so it cannot start another one, and the table is read again
 * until nothing new turns up; then each one, and each group led by one of them, gets SIGKILL.
 *
 * `root` may be this process (watch-supervisor.ts): it is not stopped, and is killed last. It
 * runs on while the tree is read, so a process it starts after the last read is not found; a
 * detached one (a group of its own) survives.
 *
 * Bounds: a process whose parent exited before the first read hangs from pid 1, not from the tree,
 * and is reached only through a group that is (the root's own, or one a stopped process leads).
 * Without `ps`, only the root's group is killed. On Windows, `taskkill /T` does the work.
 *
 * `o.spare_root`: everything below `root` is killed, and `root` and its own group are not (a
 * child of `run` ending itself, api/launch.ts): a process left in that group whose parent is gone
 * is the caller's to kill, when it sees the root exit. Not on Windows, where nothing is killed.
 */
export function kill_process_tree(root: number, o: { spare_root?: boolean } = {}): void {
	if (!POSIX && o.spare_root) return;
	if (!POSIX) {
		try {
			execFileSync('taskkill', ['/pid', String(root), '/T', '/F'], { stdio: 'ignore' });
		} catch {
			// already gone
		}
		return;
	}
	const self = root === process.pid;
	if (!self && !o.spare_root) signal(root, 'SIGSTOP');
	// a supervised command leads its own group (supervise starts it detached)
	const found = new Map<number, number>([[root, root]]);
	for (let round = 0; round < TREE_ROUNDS; round++) {
		const table = process_table();
		if (table === null) break;
		const me = table.find((r) => r.pid === root);
		if (me !== undefined) found.set(root, me.pgid);
		let grew = false;
		const queue = [root];
		const seen = new Set<number>(queue);
		while (queue.length > 0) {
			const p = queue.pop()!;
			for (const r of table) {
				if (r.ppid !== p || seen.has(r.pid)) continue;
				seen.add(r.pid);
				queue.push(r.pid);
				if (!found.has(r.pid)) {
					found.set(r.pid, r.pgid);
					signal(r.pid, 'SIGSTOP');
					grew = true;
				}
			}
		}
		if (!grew) break;
	}
	// the root last: when it is this process, nothing after it runs
	const groups = new Set([...found.values()].filter((g) => found.has(g)));
	for (const pgid of groups) if (pgid !== root) signal(-pgid, 'SIGKILL');
	for (const pid of found.keys()) if (pid !== root) signal(pid, 'SIGKILL');
	if (o.spare_root) return;
	if (groups.has(root)) signal(-root, 'SIGKILL');
	signal(root, 'SIGKILL');
}

/** How a supervised command ended. */
export interface SupervisedExit {
	code: number | null;
	signal: NodeJS.Signals | null;
	/** It ran past its limit and its tree was killed. */
	timed_out: boolean;
}

/**
 * Run `args` with this Node (same flags), output passed through, in a process group of its own,
 * tracked; past `timeout_ms` (when given), or on a signal to this process, it is killed with its
 * whole tree (kill_process_tree). The command calls watch_supervisor, so it goes too when this
 * process is killed in a way no handler sees.
 */
export function supervise(
	args: readonly string[],
	o: { env?: NodeJS.ProcessEnv; timeout_ms?: number; cwd?: string } = {}
): Promise<SupervisedExit> {
	return new Promise((resolve, reject) => {
		const child = track(
			spawn(process.execPath, [...process.execArgv, ...args], {
				cwd: o.cwd,
				env: o.env ?? process.env,
				stdio: 'inherit',
				detached: POSIX
			}),
			true
		);
		let timed_out = false;
		const timer =
			o.timeout_ms === undefined
				? null
				: setTimeout(() => {
						timed_out = true;
						if (child.pid !== undefined) kill_process_tree(child.pid);
					}, o.timeout_ms);
		child.once('error', (e) => {
			if (timer) clearTimeout(timer);
			reject(e);
		});
		child.once('close', (code, sig) => {
			if (timer) clearTimeout(timer);
			resolve({ code, signal: sig, timed_out });
		});
	});
}
