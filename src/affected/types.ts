/*
 * What `heisenbench affected` answers: its JSON, and the object `affected()` resolves with. Every
 * path is from the repository top, and every list is sorted, so the same two commits give the
 * same bytes on every machine.
 */

/** The schema of {@link AffectedResult}. */
export const AFFECTED_SCHEMA = 'heisenbench-affected/1';

/** How a file changed from the merge base to the head. */
export type AffectedChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed';

/** One changed path between the merge base and the head. */
export interface AffectedChange {
	/** The path at the head; for a deleted file, its path at the base. */
	readonly path: string;
	readonly status: AffectedChangeStatus;
	/** A renamed file's path at the base. */
	readonly from?: string;
}

/**
 * Why a bench or package is in the state it is. `chain` runs from the bench (or the package's
 * file) to the file the cause is in, one import at a time: the shortest chain, ties broken by
 * path. A chain of one is the file itself.
 *
 * - `changed`: the file itself changed.
 * - `imports`: it imports, through `chain`, a file that changed. `side`: the commit whose graph
 *   has the chain (`base` for a file the head deleted or no longer imports).
 * - `resolution`: an import the file kept points somewhere else at the head (an `exports` or
 *   alias change). `base` and `head` name where it went (null: not seen).
 * - `manifest`: a package.json (or the workspace file) changed `fields` that change how the
 *   file at the chain's end resolves or runs: `dependencies.<name>`, `exports`, `type`, ...
 * - `lockfile`: the lockfile changed, and the chain's end imports `package` from the registry.
 *   `rule: 'coarse'`: which versions moved is not read, so every such import counts.
 * - `config`: the run's `heisenbench.config.ts` changed (every bench).
 * - `unknown`: the file at the chain's end has an import Heisenbench cannot see, at `line`.
 */
export type AffectedReason =
	| {
			readonly kind: 'changed' | 'imports';
			readonly chain: readonly string[];
			readonly file: string;
			readonly status: AffectedChangeStatus;
			readonly from?: string;
			readonly side: 'base' | 'head';
	  }
	| {
			readonly kind: 'resolution';
			readonly chain: readonly string[];
			readonly file: string;
			readonly line: number;
			readonly specifier: string;
			readonly base: string | null;
			readonly head: string | null;
	  }
	| {
			readonly kind: 'manifest';
			readonly chain: readonly string[];
			readonly manifest: string;
			readonly fields: readonly string[];
	  }
	| {
			readonly kind: 'lockfile';
			readonly chain: readonly string[];
			readonly lockfile: string;
			readonly package: string;
			readonly rule: 'coarse';
	  }
	| {
			readonly kind: 'config';
			readonly chain: readonly string[];
			readonly file: string;
	  }
	| {
			readonly kind: 'unknown';
			readonly chain: readonly string[];
			readonly file: string;
			readonly line: number;
			readonly why: string;
	  };

/**
 * - `affected`: a change reaches it (`reasons` say how).
 * - `unknown`: no change is seen to reach it, but its graph has an import Heisenbench cannot see.
 * - `unaffected`: no change reaches it, and its whole graph was seen.
 * - `removed`: a bench file at the base that is no bench at the head (deleted, or the head's
 *   config no longer matches it), or a workspace package at the base the head no longer has.
 */
export type AffectedState = 'affected' | 'unknown' | 'unaffected' | 'removed';

/**
 * A bench file: one the `benches` globs of the head's config match at the head (or, `removed`,
 * one the base's config matches at the base).
 */
export interface AffectedBench {
	readonly file: string;
	readonly state: AffectedState;
	readonly reasons: readonly AffectedReason[];
}

/**
 * A workspace package at the head (or, `removed`, at the base): the test packages a change
 * reaches.
 */
export interface AffectedPackage {
	/** Its package.json `name` (its directory when it has none). */
	readonly name: string;
	/** Its directory from the repository top ('' is the top). */
	readonly dir: string;
	readonly state: AffectedState;
	readonly reasons: readonly AffectedReason[];
}

/** A changed file no bench and no package was seen to reach. */
export interface AffectedUnreached {
	readonly path: string;
	readonly why: string;
}

/** What `heisenbench affected` writes, and `affected()` resolves with. */
export interface AffectedResult {
	readonly schema: typeof AFFECTED_SCHEMA;
	/** `--base` as given, and its commit. */
	readonly base: { readonly ref: string; readonly sha: string };
	/** `--head` as given, and its commit. */
	readonly head: { readonly ref: string; readonly sha: string };
	/** The merge base of the two: the change is from here to the head, as a pull request's is. */
	readonly mergeBase: string;
	/** The run's root, from the repository top ('' is the top). */
	readonly root: string;
	readonly changes: readonly AffectedChange[];
	readonly benches: readonly AffectedBench[];
	readonly packages: readonly AffectedPackage[];
	readonly unreached: readonly AffectedUnreached[];
	/** False when any bench or package is `unknown`, or any changed file is unreached. */
	readonly complete: boolean;
}
