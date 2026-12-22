import type { HeisenbenchErrorCode } from '../api/errors.ts';
import { append_cases } from '../report-file.ts';
import type { LoadError, Report } from '../report.ts';
import { HeisenbenchError } from '../api/errors.ts';

/*
 * How each job of `pr` (one bench file on one side) ends up in the result: its status, and its
 * report merged into its side's. A file is `ok` only when its own run sent its report before its
 * limit passed and before anything stopped it (formal/PrPool.tla `Status`, OkInTime).
 */

/** The two trees `pr` compares. */
export type Side = 'base' | 'head';

/**
 * How one bench file on one side ended:
 *
 * - `ok`: it was counted (cases that threw or were unstable are in its report, as `run` gives them);
 * - `no-cases`: it was counted and calls no `bench()` (or the filter matched none);
 * - `failed`: it did not load, or its process ended before its report was written;
 * - `stopped`: past its own limit (`limits.run.timeoutMs`), or running when the budget ran out;
 * - `budget`: not started before the budget ran out;
 * - `missing`: this side has no such file (a bench file the change adds or removes).
 */
export type FileStatus = 'ok' | 'no-cases' | 'failed' | 'stopped' | 'budget' | 'missing';

/** One bench file on one side, in `result.json`'s `files`. */
export interface FileEnd {
	/** Relative to the side's root, with `/`. */
	readonly file: string;
	readonly side: Side;
	readonly status: FileStatus;
	/** Why, for every status but `ok`, `no-cases` and `missing`. */
	readonly error?: string;
}

/** A job's end, with the report it wrote when it is `ok` or `no-cases`. */
export interface JobEnd extends FileEnd {
	readonly report?: Report;
}

/**
 * How a job's `run` (one file, `limits.run` as its limit, the call's stop as its signal) ended:
 * the report it resolved with, or the code and message it rejected with. Undefined: it never
 * started.
 */
export type RunEnd =
	| { readonly report: Report }
	| { readonly code: HeisenbenchErrorCode; readonly message: string }
	| undefined;

/** A job and how its run ended. */
export interface JobOutcome {
	/** Relative to the side's root, with `/`, as the report names it. */
	readonly file: string;
	readonly side: Side;
	readonly end: RunEnd;
	/** limits.run.timeoutMs, for the words of a file stopped at it. */
	readonly limit_ms: number;
}

/** The status of one job, and its report when it was counted. */
export function job_end(o: JobOutcome): JobEnd {
	const at = { file: o.file, side: o.side };
	const end = o.end;
	if (end === undefined)
		return { ...at, status: 'budget', error: 'not started: the budget ran out first' };
	if ('code' in end) {
		// formal Status: a job killed by its own limit or by the stop is stopped, whatever it sent
		if (end.code === 'ABORTED')
			return { ...at, status: 'stopped', error: 'stopped: the budget ran out while it ran' };
		if (end.code === 'LIMIT_EXCEEDED')
			return {
				...at,
				status: 'stopped',
				error: `stopped at the limit of ${o.limit_ms} ms (limits.run.timeoutMs)`
			};
		return { ...at, status: 'failed', error: end.message };
	}
	const report = end.report;
	const load = (report.load_errors ?? []).find((e) => e.file === o.file);
	if (load) return { ...at, status: 'failed', error: load.error, report };
	return { ...at, status: report.cases.length === 0 ? 'no-cases' : 'ok', report };
}

/**
 * One side's report: the reports of its jobs appended in the order of their files (never the
 * order they finished in), as `run --append` one file after another (isolate) writes it. A file
 * that wrote no report and is not `missing` is a load error that says why, never a file with no
 * cases. Null when no job wrote a report.
 */
export function merge_side(ends: readonly JobEnd[]): Report | null {
	const sorted = [...ends].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
	let merged: Report | null = null;
	const unwritten: LoadError[] = [];
	for (const e of sorted) {
		if (e.report === undefined) {
			if (e.status !== 'missing') unwritten.push({ file: e.file, error: e.error ?? e.status });
			continue;
		}
		if (merged === null) {
			merged = e.report;
			continue;
		}
		const next = append_cases(merged, e.report);
		if (next === null)
			throw new HeisenbenchError(
				'FAILED',
				`heisenbench pr: ${e.side} ${e.file} was counted at another commit or with other prices than the files before it (a commit made while pr ran?)`
			);
		merged = next;
	}
	if (merged === null || unwritten.length === 0) return merged;
	const names = new Set(unwritten.map((e) => e.file));
	return {
		...merged,
		load_errors: [...(merged.load_errors ?? []).filter((e) => !names.has(e.file)), ...unwritten]
	};
}
