import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import { kill_process_tree, track } from '../proc.ts';
import { own_file } from '../own.ts';
import { CHANNEL_FD, line_reader } from './channel.ts';
import type { ChannelMessage } from './channel.ts';
import type { HeisenbenchErrorCode } from './errors.ts';
import type { RunEvent } from './events.ts';

/*
 * One child of `run`, `diff` or a step of `gate`: the CLI, in a process group of its own, with a
 * channel on fd 3 (channel.ts), or the shell of gate's `tests.command` (no channel; it ends as
 * `exited`, with its code; formal/GateSteps.tla). How it ends is formal/ProcessShutdown.tla, step for step:
 *
 *   - the child sends `result` once its files are written (`Result`), or the error it stopped on;
 *   - the child ends by itself: its `exit` event runs every `exit` listener, the bench's too
 *     (`Exit`), and only then does it kill what is below it (cli.ts channel_exit, `Final`);
 *   - abort, or the limit: kill_process_tree on the child, until its `exit` is seen (`Abort`,
 *     `Limit`);
 *   - the child's `exit`: kill its group, which reaches a process left in it whose parent is gone
 *     (`ExitSeen`);
 *   - settle on `close`, which Node emits after `exit` and once every pipe is closed (`Settle`),
 *     and never on `exit`: an abort first, then the limit, then `result` or `error`, else exited
 *     (`Outcome`);
 *   - this process's `exit`: kill the tree of every child whose `exit` it has not seen
 *     (`CallerExit`). A caller killed with no handler run is the child's watch thread's
 *     (proc.ts watch_supervisor, `Watch`).
 *
 * Bounds (formal/README.md): an orphan whose group leader exited (#43), and a detached grandchild
 * of a child that died with no handler run, outlive the call; one that holds a pipe keeps `close`
 * from firing.
 */

const POSIX = process.platform !== 'win32';

/** What this process does on its `exit`, for every call still running: one listener for all. */
const at_exit = new Set<() => void>();
const run_at_exit = (): void => {
	for (const f of at_exit) f();
};

/**
 * Run `f` when this process exits, until the returned function is called. One `exit` listener
 * serves every call, so many calls at once add one listener, and none is left once they end.
 */
export function on_process_exit(f: () => void): () => void {
	if (at_exit.size === 0) process.on('exit', run_at_exit);
	at_exit.add(f);
	return () => {
		if (!at_exit.delete(f)) return;
		if (at_exit.size === 0) process.off('exit', run_at_exit);
	};
}

/** How a child is started. */
export interface ChildOptions {
	/** The CLI's arguments: the command and its flags. */
	readonly args: readonly string[];
	/**
	 * In place of the CLI: this command line, run by the shell in `cwd` (gate's `tests.command`).
	 * It has no channel, so it never sends `result`: a normal end is `exited`, with its exit code.
	 */
	readonly shell?: { readonly command: string; readonly cwd: string };
	readonly env: NodeJS.ProcessEnv;
	/** `inherit`: the child writes to this process's stdout and stderr, and reads its stdin (the CLI). `pipe`: as `output` events, with no stdin. */
	readonly stdio: 'inherit' | 'pipe';
	/** Node flags for the child (the CLI passes its own; a library caller's are never passed on). */
	readonly exec_argv: readonly string[];
	readonly signal?: AbortSignal;
	readonly timeout_ms?: number;
	/** The child's events, and its output when piped. A throw stops the child like an abort. */
	readonly on_event?: (e: RunEvent) => void;
}

/** How the child process ended: its exit code, or the signal that killed it. */
export interface ChildExit {
	readonly code: number | null;
	readonly signal: NodeJS.Signals | null;
}

/** How a child ended. */
export type ChildEnd =
	| {
			/** It sent `result` (its files are written) or the error it stopped on. */
			readonly outcome: 'done';
			readonly exit: ChildExit;
			/** The error it stopped on, as it printed it. */
			readonly error?: { readonly code: HeisenbenchErrorCode; readonly message: string };
	  }
	| { readonly outcome: 'aborted'; readonly reason: unknown }
	| { readonly outcome: 'limit' }
	| {
			/** It ended before it sent either: nothing it wrote is an answer. */
			readonly outcome: 'exited';
			readonly exit: ChildExit;
			/** It never started (spawn failed). */
			readonly spawn_error?: string;
	  }
	| {
			/** Something on its channel was not a message (code under test wrote on fd 3). */
			readonly outcome: 'bad_channel';
			readonly exit: ChildExit;
			/** The first such line, cut short. */
			readonly line: string;
	  };

/** Start the CLI as a child (see the top of this file). Resolves once its whole tree is gone. */
export function start_child(o: ChildOptions): Promise<ChildEnd> {
	// formal/GateSteps.tla Begin: this check and the spawn below run with nothing between them, so
	// a stop that came before (in gate's `start` event, say) starts no step (test: gate-api.test.ts
	// › gate: an abort from onEvent when the tests step starts keeps the test command from starting)
	if (o.signal?.aborted) return Promise.resolve({ outcome: 'aborted', reason: o.signal.reason });
	return new Promise((resolve) => {
		const child = track(
			o.shell === undefined
				? spawn(process.execPath, [...o.exec_argv, own_file('cli'), ...o.args], {
						env: o.env,
						stdio: [o.stdio === 'inherit' ? 'inherit' : 'ignore', o.stdio, o.stdio, 'pipe'],
						detached: POSIX
					})
				: spawn(o.shell.command, {
						shell: true,
						cwd: o.shell.cwd,
						env: o.env,
						stdio: [o.stdio === 'inherit' ? 'inherit' : 'ignore', o.stdio, o.stdio],
						detached: POSIX
					}),
			true
		);
		let aborted = false;
		let reason: unknown;
		let limited = false;
		let exit_seen = false;
		let settled = false;
		let result = false;
		let error: { code: HeisenbenchErrorCode; message: string } | undefined;
		let bad: string | undefined;

		const kill_tree = (): void => {
			if (!exit_seen && child.pid !== undefined) kill_process_tree(child.pid);
		};
		const stop = (why: unknown): void => {
			if (settled || aborted || limited) return;
			aborted = true;
			reason = why;
			kill_tree();
		};
		const on_abort = (): void => stop(o.signal!.reason);
		o.signal?.addEventListener('abort', on_abort, { once: true });
		// formal CallerExit: this process is leaving with the child still there
		const off_exit = on_process_exit(kill_tree);
		// formal Limit: until the child's `exit` is seen (cleared there, and on settle)
		const timer =
			o.timeout_ms === undefined
				? null
				: setTimeout(() => {
						if (settled || aborted || limited || exit_seen) return;
						limited = true;
						kill_tree();
					}, o.timeout_ms);

		const event = (e: RunEvent): void => {
			if (o.on_event === undefined || aborted || settled) return;
			try {
				o.on_event(e);
			} catch (thrown) {
				stop(thrown);
			}
		};
		const read = line_reader(
			(m: ChannelMessage) => {
				if (bad !== undefined) return;
				if (m.t === 'event') event(m.e);
				else if (m.t === 'error') error = { code: m.code, message: m.message };
				else result = true;
			},
			(line) => {
				bad ??= line.length > 80 ? `${line.slice(0, 80)}...` : line;
			}
		);
		const channel = child.stdio[CHANNEL_FD] as Readable | null | undefined;
		if (channel) {
			channel.setEncoding('utf8');
			channel.on('data', read);
		}
		const pipe = (s: Readable | null, stream: 'stdout' | 'stderr'): void => {
			if (s === null) return;
			s.setEncoding('utf8');
			s.on('data', (text: string) => event({ type: 'output', stream, text }));
		};
		if (o.stdio === 'pipe') {
			pipe(child.stdout, 'stdout');
			pipe(child.stderr, 'stderr');
		}

		let spawn_error: string | undefined;
		const settle = (exit: ChildExit): void => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			o.signal?.removeEventListener('abort', on_abort);
			off_exit();
			// formal Outcome
			if (aborted) resolve({ outcome: 'aborted', reason });
			else if (limited) resolve({ outcome: 'limit' });
			else if (bad !== undefined) resolve({ outcome: 'bad_channel', exit, line: bad });
			else if (result || error)
				resolve(error ? { outcome: 'done', exit, error } : { outcome: 'done', exit });
			else
				resolve({
					outcome: 'exited',
					exit,
					...(spawn_error !== undefined && { spawn_error })
				});
		};
		child.once('error', (e) => {
			// it never started: no exit and no close follow
			spawn_error = e.message;
			exit_seen = true;
			settle({ code: null, signal: null });
		});
		// formal ExitSeen: the group, for a process left in it whose parent is gone
		child.once('exit', () => {
			exit_seen = true;
			if (timer) clearTimeout(timer);
			if (POSIX && child.pid !== undefined) {
				try {
					process.kill(-child.pid, 'SIGKILL');
				} catch {
					// the group is empty
				}
			}
		});
		// formal Settle: on close, never on exit
		child.once('close', (code, signal) => settle({ code, signal }));
	});
}
