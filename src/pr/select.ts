import type { AffectedResult } from '../affected/types.ts';
import type { PrSelection, PrSkipped } from './result.ts';

/*
 * Which bench files `pr` runs. Only the ones `affected` says the change reaches, when it could
 * see the whole change; every one otherwise, and the result says why. A layer that cannot see
 * something runs more, never less: a bench file `affected` did not judge always runs.
 */

/** What `affected` gave: its result, the error it failed with, or null when it did not run. */
export type AffectedRun = { readonly result: AffectedResult } | { readonly error: string } | null;

/** What the selection is made from. */
export interface SelectInput {
	/** Every bench file of either side, relative to the root, with `/`, sorted. */
	readonly files: readonly string[];
	/** `--all`. */
	readonly all: boolean;
	/** The head is the working tree, and it has changes not committed. */
	readonly dirty: boolean;
	readonly affected: AffectedRun;
	/** The root from the repository top, with `/` ('' is the top): `affected` names files from the top. */
	readonly prefix: string;
}

/** Why a bench file `affected` judged unaffected does not run. */
export const UNAFFECTED_REASON = 'no change reaches it, and its whole graph was seen';

/** The bench files `pr` runs, and the ones it leaves out with why. */
export function select_benches(i: SelectInput): PrSelection {
	const all = (why: string, complete: boolean | null): PrSelection => ({
		mode: 'all',
		why,
		complete,
		run: [...i.files],
		skipped: []
	});
	if (i.all) return all('asked for every one (--all)', null);
	if (i.dirty)
		return all('the working tree has changes not committed, and affected reads only commits', null);
	if (i.affected === null) return all('affected did not run', null);
	if ('error' in i.affected) return all(`affected failed: ${i.affected.error}`, null);
	const a = i.affected.result;
	if (!a.complete) {
		const unknown = a.benches.filter((b) => b.state === 'unknown').length;
		const parts = [
			...(unknown > 0 ? [`${unknown} bench ${unknown === 1 ? 'file' : 'files'} unknown`] : []),
			...(a.unreached.length > 0
				? [
						`${a.unreached.length} changed ${a.unreached.length === 1 ? 'file' : 'files'} no bench was seen to reach`
					]
				: [])
		];
		return all(`affected could not see the whole change (${parts.join(', ')})`, false);
	}
	const state = new Map<string, string>();
	for (const b of a.benches) {
		const rel = from_root(b.file, i.prefix);
		if (rel !== null) state.set(rel, b.state);
	}
	const run: string[] = [];
	const skipped: PrSkipped[] = [];
	for (const f of i.files) {
		// @why a file affected did not judge runs: never a measured zero
		// (test: pr-select.test.ts › pr select: a bench file affected did not judge runs)
		if (state.get(f) === 'unaffected')
			skipped.push({ file: f, state: 'unaffected', reason: UNAFFECTED_REASON });
		else run.push(f);
	}
	return {
		mode: 'affected',
		why:
			skipped.length === 0
				? 'the change reaches every one'
				: `the others are unaffected: ${UNAFFECTED_REASON}`,
		complete: true,
		run,
		skipped
	};
}

/**
 * The bench files `affected` names (the head's, and the base's it calls removed), relative to
 * the root, sorted: the files of a call that needs no tree.
 */
export function affected_files(a: AffectedResult, prefix: string): string[] {
	const files = new Set<string>();
	for (const b of a.benches) {
		const rel = from_root(b.file, prefix);
		if (rel !== null) files.add(rel);
	}
	return [...files].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
}

/** `file` (from the repository top) relative to the root at `prefix`, or null when outside it. */
function from_root(file: string, prefix: string): string | null {
	if (prefix === '') return file;
	return file.startsWith(`${prefix}/`) ? file.slice(prefix.length + 1) : null;
}
