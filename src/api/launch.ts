import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import { kill_process_tree, track } from '../proc.ts';
import { own_file } from '../own.ts';
import { line_reader } from './channel.ts';
import type { ChannelMessage } from './channel.ts';
import type { HeisenbenchErrorCode } from './errors.ts';
import type { RunEvent } from './events.ts';

/*
 * One child of `run` or `diff`: the CLI, in a process group of its own, with a channel on fd 3
 * (channel.ts). How it ends is formal/ProcessShutdown.tla, step for step:
 *
 *   - the child ends by itself: its last `exit` listener kills what is below it, writes `done`
 *     (cli.ts channel_exit);
 *   - abort, or the limit: kill_process_tree on the child while it runs (`Abort`, `Limit`);
 *   - the child's `exit`: kill its group, which reaches a process left in it whose parent is gone
 *     (`ExitSeen`);
 *   - settle on `close`, which Node emits after `exit` and once every pipe is closed (`Settle`),
 *     and never on `exit`: an abort first, then the limit, then `done`, else exited (`Outcome`);
 *   - this process's `exit`: kill the tree of a child whose `exit` it has not seen
 *     (`CallerExit`). A caller killed with no handler run is the child's watch thread's
 *     (proc.ts watch_supervisor, `Watch`).
 *
 * Bounds (formal/README.md): an orphan whose group leader exited (#43), and a detached grandchild
 * of a child that died with no handler run, outlive the call; one that holds a pipe keeps `close`
 * from firing.
 */

const POSIX = process.platform !== 'win32';

/** How a child is started. */
export interface ChildOptions {
	/** The CLI's arguments: the command and its flags. */
	readonly args: readonly string[];
	readonly env: NodeJS.ProcessEnv;
	/** `inherit`: the child writes to this process's stdout and stderr (the CLI). `pipe`: as `output` events. */
	readonly stdio: 'inherit' | 'pipe';
	/** Node flags for the child (the CLI passes its own; a library caller's are never passed on). */
	readonly exec_argv: readonly string[];
	readonly signal?: AbortSignal;
	readonly timeout_ms?: number;
	/** The child's events, and its output when piped. A throw stops the child like an abort. */
	readonly on_event?: (e: RunEvent) => void;
}

/** How a child ended. */
export type ChildEnd =
	| {
			readonly outcome: 'done';
			/** The child's exit code. */
			readonly code: number;
			/** The error it stopped on, as it printed it. */
			readonly error?: { readonly code: HeisenbenchErrorCode; readonly message: string };
	  }
	| { readonly outcome: 'aborted'; readonly reason: unknown }
	| { readonly outcome: 'limit' }
	| {
			readonly outcome: 'exited';
			readonly code: number | null;
			readonly signal: NodeJS.Signals | null;
			/** It never started (spawn failed). */
			readonly spawn_error?: string;
	  };

/** Start the CLI as a child (see the top of this file). Resolves once its whole tree is gone. */
export function start_child(o: ChildOptions): Promise<ChildEnd> {
	if (o.signal?.aborted) return Promise.resolve({ outcome: 'aborted', reason: o.signal.reason });
	return new Promise((resolve) => {
		const child = track(
			spawn(process.execPath, [...o.exec_argv, own_file('cli'), ...o.args], {
				env: o.env,
				stdio: ['ignore', o.stdio, o.stdio, 'pipe'],
				detached: POSIX
			}),
			true
		);
		let aborted = false;
		let reason: unknown;
		let limited = false;
		let exit_seen = false;
		let settled = false;
		let done: number | undefined;
		let error: { code: HeisenbenchErrorCode; message: string } | undefined;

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
		const on_caller_exit = (): void => kill_tree();
		process.on('exit', on_caller_exit);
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
		const read = line_reader((m: ChannelMessage) => {
			if (m.t === 'event') event(m.e);
			else if (m.t === 'error') error = { code: m.code, message: m.message };
			else done = m.code;
		});
		const channel = child.stdio[3] as Readable;
		channel.setEncoding('utf8');
		channel.on('data', read);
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
		const settle = (code: number | null, sig: NodeJS.Signals | null): void => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			o.signal?.removeEventListener('abort', on_abort);
			process.off('exit', on_caller_exit);
			if (aborted) resolve({ outcome: 'aborted', reason });
			else if (limited) resolve({ outcome: 'limit' });
			else if (done !== undefined)
				resolve(error ? { outcome: 'done', code: done, error } : { outcome: 'done', code: done });
			else
				resolve({
					outcome: 'exited',
					code,
					signal: sig,
					...(spawn_error !== undefined && { spawn_error })
				});
		};
		child.once('error', (e) => {
			// it never started: no exit and no close follow
			spawn_error = e.message;
			exit_seen = true;
			settle(null, null);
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
		child.once('close', (code, sig) => settle(code, sig));
	});
}
