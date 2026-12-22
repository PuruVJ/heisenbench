import { ConfigError, ReportError, UsageError } from '../usage.ts';

/**
 * What went wrong in a `run`, `diff` or `affected` call:
 *
 * - `INVALID_OPTIONS`: an option has a wrong type or value, a file is missing, there are no bench
 *   files, `append` targets a report of another commit, or (`affected`) there is no git
 *   repository, a revision is not in it, or a shallow clone lacks the merge base.
 * - `INVALID_CONFIG`: `heisenbench.config.ts` does not parse, is not plain data, or has an
 *   unknown key or a bad value.
 * - `INVALID_REPORT`: a report given to `diff` (or the report `append` adds to) is not a
 *   Heisenbench report of this schema.
 * - `ABORTED`: `signal` aborted (or `onEvent` threw) before the promise settled; the call's whole
 *   process tree was killed first.
 * - `LIMIT_EXCEEDED`: `limits.run.timeoutMs` (without `isolate`), `limits.diff.timeoutMs` or
 *   `limits.affected.timeoutMs` passed; the tree was killed first. With `isolate`, a file past its limit is a load error in
 *   the report instead.
 * - `PROCESS_EXITED`: the child ended before it sent its result (killed from outside, out of
 *   memory); the message names the exit code or signal.
 * - `FAILED`: Heisenbench stopped on an error of its own that is not about the options.
 */
export type HeisenbenchErrorCode =
	| 'INVALID_OPTIONS'
	| 'INVALID_CONFIG'
	| 'INVALID_REPORT'
	| 'ABORTED'
	| 'LIMIT_EXCEEDED'
	| 'PROCESS_EXITED'
	| 'FAILED';

/** Every {@link HeisenbenchErrorCode}. */
export const ERROR_CODES: readonly HeisenbenchErrorCode[] = [
	'INVALID_OPTIONS',
	'INVALID_CONFIG',
	'INVALID_REPORT',
	'ABORTED',
	'LIMIT_EXCEEDED',
	'PROCESS_EXITED',
	'FAILED'
];

/**
 * The one error `run`, `diff` and `affected` reject with. `message` is the line the CLI prints for the same
 * failure; `cause` is `signal.reason` for an abort, or what `onEvent` threw.
 */
export class HeisenbenchError extends Error {
	readonly code: HeisenbenchErrorCode;
	constructor(code: HeisenbenchErrorCode, message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = 'HeisenbenchError';
		this.code = code;
	}
}

/** The code for an error the CLI would print: a config, report or usage error, else FAILED. */
export function code_of(e: unknown): HeisenbenchErrorCode {
	if (e instanceof HeisenbenchError) return e.code;
	if (e instanceof ConfigError) return 'INVALID_CONFIG';
	if (e instanceof ReportError) return 'INVALID_REPORT';
	if (e instanceof UsageError) return 'INVALID_OPTIONS';
	return 'FAILED';
}

/** Whether the CLI treats `code` as a usage error (exit 2, with the pointer to --help). */
export function is_usage(code: HeisenbenchErrorCode): boolean {
	return code === 'INVALID_OPTIONS' || code === 'INVALID_CONFIG' || code === 'INVALID_REPORT';
}
