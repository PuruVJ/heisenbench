import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { DiffOutput } from '../api/diff.ts';
import type { MarkdownBlockName } from '../diff/markdown.ts';
import { write_json } from '../json-out.ts';
import type { Report } from '../report.ts';
import type { FileEnd } from './merge.ts';

/*
 * What `heisenbench pr` writes into its out folder (`heisenbench-pr` by default):
 *
 *   result.json   PrResult, schema heisenbench-pr/1
 *   section.md    the capped section (section.ts)
 *   base.json     the base side's report, every file merged (merge.ts), when one was written
 *   head.json     the head side's
 *
 * Each file is written whole or not at all (temp and rename). result.json holds no time of day
 * and no duration, so a run of counts gives the same bytes every time, whatever `jobs` is.
 */

/**
 * The schema of `result.json`. It embeds a diff ({@link PrResult.diff}) that carries its own
 * schema, {@link DIFF_SCHEMA}: the diff can change version without this one changing.
 */
export const PR_SCHEMA = 'heisenbench-pr/1';

/** The schema of the diff `result.json` embeds: the object `heisenbench diff --json` writes. */
export const DIFF_SCHEMA = 'heisenbench-diff/1';

/** The diff in `result.json`: `heisenbench diff --json`'s object, with its schema. */
export type PrDiff = { readonly schema: typeof DIFF_SCHEMA } & Omit<DiffOutput, 'markdown'>;

/** The base tree, and how it was prepared. */
export interface PrBase {
	/** As given (`--base`). */
	readonly ref: string;
	/** The commit `ref` names. */
	readonly sha: string;
	/** `merge-base(ref, head)`: the commit the base side counts. */
	readonly merge_base: string;
	/**
	 * `written`: from git into a temp folder; `given`: `--base-dir`; `none`: not needed, since
	 * `affected` saw the whole change and it reaches no bench file.
	 */
	readonly tree: 'written' | 'given' | 'none';
	/** The install in the written tree: the command (null: none was needed), how it went. */
	readonly install: {
		readonly command: string | null;
		readonly status: 'done' | 'failed' | 'skipped';
		readonly exit_code: number | null;
	};
}

/** The head tree. */
export interface PrHead {
	readonly ref: string;
	readonly sha: string;
	/**
	 * `working`: the working tree as it is; `written`: from git into a temp folder; `none`: not
	 * needed (see {@link PrBase.tree}).
	 */
	readonly tree: 'working' | 'written' | 'none';
	/** The working tree has changes not committed (always false for `written`). */
	readonly dirty: boolean;
}

/** A bench file `pr` did not run, and why. */
export interface PrSkipped {
	readonly file: string;
	/** What `affected` said: only an unaffected bench file is left out (a removed one runs on the base). */
	readonly state: 'unaffected';
	readonly reason: string;
}

/** Which bench files ran. */
export interface PrSelection {
	/** `affected`: those the change reaches (affected or unknown); `all`: every one. */
	readonly mode: 'affected' | 'all';
	/** Why this mode (`--all`, or `affected` was not complete). */
	readonly why: string;
	/** `affected`'s `complete`, or null when it did not run. */
	readonly complete: boolean | null;
	/** The bench files run, sorted. */
	readonly run: readonly string[];
	readonly skipped: readonly PrSkipped[];
}

/** A layer and how far it got. */
export interface PrLayer {
	readonly layer: 'counts' | 'time' | 'bytes' | 'leaks';
	/** `partial`: some file was not counted on some side. */
	readonly status: 'done' | 'partial' | 'not-run';
	readonly reason?: string;
}

/** How `section.md` was capped. */
export interface PrSectionInfo {
	readonly chars: number;
	readonly max_chars: number;
	/** Blocks left out whole. */
	readonly cut: readonly MarkdownBlockName[];
	readonly rows_dropped: number;
	readonly rows_from: MarkdownBlockName | null;
}

/** `result.json`. */
export interface PrResult {
	readonly schema: typeof PR_SCHEMA;
	readonly base: PrBase;
	readonly head: PrHead;
	readonly selection: PrSelection;
	/** Every bench file run, once per side, sorted by file then side (base first). */
	readonly files: readonly FileEnd[];
	readonly layers: readonly PrLayer[];
	/**
	 * What `heisenbench diff --json` gives for the two sides, with its own `schema`
	 * ({@link DIFF_SCHEMA}), or null when a side wrote no report.
	 */
	readonly diff: PrDiff | null;
	readonly section: PrSectionInfo;
}

/** `files` in the result's order: by file, then base before head. */
export function sorted_files(files: readonly FileEnd[]): FileEnd[] {
	const side = (s: FileEnd['side']): number => (s === 'base' ? 0 : 1);
	return [...files].sort((a, b) =>
		a.file < b.file ? -1 : a.file > b.file ? 1 : side(a.side) - side(b.side)
	);
}

/**
 * Whether a file on a side counted, or had nothing to count there (`missing`): `failed`,
 * `stopped` and `budget` did not.
 */
export function file_counted(f: Pick<FileEnd, 'status'>): boolean {
	return f.status === 'ok' || f.status === 'no-cases' || f.status === 'missing';
}

/** Whether every picked file was counted on both sides: else `pr` exits 1. */
export function complete(r: Pick<PrResult, 'files'>): boolean {
	return r.files.every(file_counted);
}

function write_text(path: string, text: string): void {
	const temp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
	try {
		writeFileSync(temp, text);
		renameSync(temp, path);
	} catch (e) {
		rmSync(temp, { force: true });
		throw e;
	}
}

/**
 * Write the out folder: result.json, section.md (with a last newline), and base.json and
 * head.json when the side has a report. A side with none leaves no file of that name behind
 * from an earlier run.
 */
export function write_out(
	dir: string,
	result: PrResult,
	markdown: string,
	reports: { readonly base: Report | null; readonly head: Report | null }
): void {
	mkdirSync(dir, { recursive: true });
	for (const side of ['base', 'head'] as const) {
		const path = join(dir, `${side}.json`);
		const report = reports[side];
		if (report === null) rmSync(path, { force: true });
		else write_json(path, report);
	}
	write_text(join(dir, 'section.md'), markdown + '\n');
	write_json(join(dir, 'result.json'), result);
}
