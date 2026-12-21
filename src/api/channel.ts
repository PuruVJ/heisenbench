import { closeSync, writeSync } from 'node:fs';
import type { HeisenbenchErrorCode } from './errors.ts';
import type { RunEvent } from './events.ts';

/*
 * How a child that `run` or `diff` started talks to the caller: one JSON object per line on fd 3,
 * a pipe the caller opened (api/launch.ts). The child's stdout and stderr stay what the CLI writes.
 *
 *   { t: 'event', e }           a RunEvent (file, case) as it happens
 *   { t: 'error', code, message } the error the command stopped on, as the CLI printed it
 *   { t: 'done', code }         written last, from the child's `exit` listener, with its exit code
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
/** The channel's file descriptor in the child. */
export const CHANNEL_FD = 3;

/** A line on the channel. */
export type ChannelMessage =
	| { t: 'event'; e: RunEvent }
	| { t: 'error'; code: HeisenbenchErrorCode; message: string }
	| { t: 'done'; code: number };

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

/** The last message: `done`, then the channel is closed. */
export function send_done(code: number): void {
	if (!open) return;
	send({ t: 'done', code });
	open = false;
	try {
		closeSync(CHANNEL_FD);
	} catch {
		// already closed
	}
}

/** Lines of the channel, as they come in pieces: each whole line parsed, the rest kept. */
export function line_reader(on: (m: ChannelMessage) => void): (chunk: string) => void {
	let rest = '';
	return (chunk) => {
		rest += chunk;
		let nl: number;
		while ((nl = rest.indexOf('\n')) !== -1) {
			const line = rest.slice(0, nl);
			rest = rest.slice(nl + 1);
			if (line !== '') on(JSON.parse(line) as ChannelMessage);
		}
	};
}
