import { closeSync, writeSync } from 'node:fs';
import type { HeisenbenchErrorCode } from './errors.ts';
import type { RunEvent } from './events.ts';

/*
 * How a child that `run` or `diff` started talks to the caller: one JSON object per line on fd 3,
 * a pipe the caller opened (api/launch.ts). The child's stdout and stderr stay what the CLI writes.
 *
 *   { t: 'event', e }             a RunEvent (file, case) as it happens
 *   { t: 'result' }               the command's files are written whole (run's report, diff's
 *                                 section and JSON): only now may the caller read them
 *   { t: 'error', code, message } the error the command stopped on, as the CLI printed it
 *
 * A child that ends with neither `result` nor `error` ended before it had an answer
 * (PROCESS_EXITED), whatever its exit code: a file at `out` is then not this call's.
 *
 * The child learns it is one from CHANNEL_ENV, and where its config is from CONFIG_ENV (a JSON
 * file of the merged FoundConfig, or `null`). The CLI takes both out of `process.env` before any
 * code under test loads.
 */

/** Set in a child of `run` or `diff`: it writes on fd 3. */
export const CHANNEL_ENV = 'HEISENBENCH_CHANNEL';
/** The JSON file holding the child's config (config.ts FoundConfig, or null). */
export const CONFIG_ENV = 'HEISENBENCH_CONFIG_INPUT';
/**
 * Set in a command the CLI runs as a child of its own (config `limits`, a child of `run` or
 * `diff`): the child runs the command itself. `file`: one bench file of an isolated `run`.
 */
export const SUPERVISED_ENV = 'HEISENBENCH_SUPERVISED';
/**
 * The channel's file descriptor in the child.
 *
 * @why Not a higher fd: the caller would have to hold every fd below it open while the child
 * starts (Node aborts on an `ignore` slot it has no fd for), which races the caller's other
 * threads (test: api.test.ts › starting calls while a worker thread opens and closes files
 * neither aborts nor hangs the caller). So a bench that writes on fd 3 writes on the channel.
 */
export const CHANNEL_FD = 3;

/** A line on the channel. */
export type ChannelMessage =
	| { t: 'event'; e: RunEvent }
	| { t: 'result' }
	| { t: 'error'; code: HeisenbenchErrorCode; message: string };

let open = false;

/** In the child: the channel is fd 3 from now on. */
export function open_channel(): void {
	open = true;
}

/** Whether this process is a child of `run` or `diff`. */
export function channel_open(): boolean {
	return open;
}

/** Write one message (nothing when this process has no channel, or the caller is gone). */
export function send(m: ChannelMessage): void {
	if (!open) return;
	try {
		writeSync(CHANNEL_FD, JSON.stringify(m) + '\n');
	} catch {
		// the caller is gone: the watch thread ends this process
	}
}

/** A RunEvent from the counting code (runner.ts, cache/), when this process has a channel. */
export function emit(e: RunEvent): void {
	if (open) send({ t: 'event', e });
}

/** The command's files are written whole: the caller may read them now. */
export function send_result(): void {
	send({ t: 'result' });
}

/** The channel is done with: closed, and nothing more is written. */
export function close_channel(): void {
	if (!open) return;
	open = false;
	try {
		closeSync(CHANNEL_FD);
	} catch {
		// already closed
	}
}

const KINDS: ReadonlySet<unknown> = new Set(['event', 'result', 'error']);

/**
 * Lines of the channel, as they come in pieces: each whole line parsed, the rest kept. A line
 * that is not a message (code under test can write on fd 3 too) goes to `bad`, never thrown.
 */
export function line_reader(
	on: (m: ChannelMessage) => void,
	bad: (line: string) => void
): (chunk: string) => void {
	let rest = '';
	return (chunk) => {
		rest += chunk;
		let nl: number;
		while ((nl = rest.indexOf('\n')) !== -1) {
			const line = rest.slice(0, nl);
			rest = rest.slice(nl + 1);
			if (line === '') continue;
			let m: unknown;
			try {
				m = JSON.parse(line);
			} catch {
				bad(line);
				continue;
			}
			if (m !== null && typeof m === 'object' && KINDS.has((m as { t?: unknown }).t))
				on(m as ChannelMessage);
			else bad(line);
		}
	};
}
