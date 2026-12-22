import type { PrSelection } from './result.ts';

/*
 * Which bench files `pr` runs. With `affected` (#8): those the change reaches (affected or
 * unknown); every one when `affected` is not complete, or with `--all`. Until `affected` is in
 * this build, every bench file runs, and the result says why.
 */

/** What the selection is made from. */
export interface SelectInput {
	/** Every bench file of either side, relative to the root, with `/`, sorted. */
	readonly files: readonly string[];
	/** `--all`. */
	readonly all: boolean;
}

/** The bench files `pr` runs, and the ones it leaves out with why. */
export async function select_benches(i: SelectInput): Promise<PrSelection> {
	return {
		mode: 'all',
		why: i.all ? 'asked for every one (--all)' : 'affected is not in this build yet',
		complete: null,
		run: [...i.files],
		skipped: []
	};
}
