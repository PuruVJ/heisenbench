import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, matchesGlob, posix, relative, sep } from 'node:path';
import { CONFIG_FILE } from '../config.ts';
import { canonical_path } from '../canonical.ts';

/*
 * The base of `heisenbench gate`: which commit the PR's functions are compared with, and that
 * commit's source files, written out so they can be taken stock of the same way as the tree's.
 *
 * The base is `base` when given, else the merge base of HEAD and `origin/HEAD`. A base that
 * cannot be read (no git, a ref that names no commit, a commit a shallow clone does not have) is
 * `unknown`, with the reason: the gate then cannot tell new functions from old ones, and says so
 * instead of passing.
 */

/** The commit the gate compares with, or why there is none. */
export type BaseCommit =
	| { readonly status: 'read'; readonly ref: string; readonly sha: string }
	| { readonly status: 'unknown'; readonly ref: string | null; readonly reason: string };

/** Where `root` is in its repository. */
export interface Repo {
	/** The repository's top level (real path). */
	readonly top: string;
	/** `root` relative to it, with `/` ('' at the top). */
	readonly prefix: string;
}

/** The output of `git args`, or null when it fails (or git is not there). */
const try_git = (cwd: string, args: readonly string[]): string | null => {
	const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
		cwd,
		encoding: 'utf8',
		maxBuffer: 1 << 28,
		stdio: ['ignore', 'pipe', 'pipe']
	});
	return r.status === 0 ? r.stdout : null;
};

/** The repository `root` is in, or null outside git (or with no git installed). */
export function repo_of(root: string): Repo | null {
	const top = try_git(root, ['rev-parse', '--show-toplevel']);
	if (top === null) return null;
	const real_top = canonical_path(top.trim());
	return { top: real_top, prefix: relative(real_top, canonical_path(root)).split(sep).join('/') };
}

/** The base commit: `ref` when given, else the merge base of HEAD and `origin/HEAD`. */
export function base_commit(repo: Repo | null, ref: string | undefined): BaseCommit {
	if (repo === null)
		return { status: 'unknown', ref: ref ?? null, reason: 'the root is not in a git repository' };
	if (ref !== undefined) {
		if (ref === '' || ref.startsWith('-'))
			return { status: 'unknown', ref, reason: `${JSON.stringify(ref)} is not a git revision` };
		const sha = try_git(repo.top, [
			'rev-parse',
			'--verify',
			'--quiet',
			'--end-of-options',
			`${ref}^{commit}`
		]);
		if (sha === null)
			return {
				status: 'unknown',
				ref,
				reason: `no commit ${ref} in this clone (a shallow clone? fetch it, or fetch with depth 0)`
			};
		return { status: 'read', ref, sha: sha.trim() };
	}
	const origin = try_git(repo.top, ['rev-parse', '--verify', '--quiet', 'origin/HEAD^{commit}']);
	if (origin === null)
		return {
			status: 'unknown',
			ref: null,
			reason: 'origin/HEAD is not set (pass --base, or run git remote set-head origin --auto)'
		};
	const sha = try_git(repo.top, ['merge-base', 'HEAD', 'origin/HEAD']);
	if (sha === null)
		return {
			status: 'unknown',
			ref: 'origin/HEAD',
			reason:
				'the merge base of HEAD and origin/HEAD is not in this clone (a shallow clone? fetch with depth 0)'
		};
	return { status: 'read', ref: 'origin/HEAD', sha: sha.trim() };
}

/** `path` (relative to the root, with `/`) matches one of `globs`, outside node_modules. */
export function source_match(path: string, globs: readonly string[]): boolean {
	if (path.split('/').includes('node_modules')) return false;
	return globs.some((g) => matchesGlob(path, g));
}

/**
 * The submodules of `repo`: the commits its index holds (mode 160000), as paths from the top with
 * `/`. A submodule nested in one of them is in that submodule's index, not this one: its files
 * are under the outer path, so leaving the outer one out leaves it out too. Empty when git cannot
 * read the index: nothing is left out then, so a submodule's functions read as new and the gate
 * fails, never passes.
 */
export function submodules_of(repo: Repo): string[] {
	const listing = try_git(repo.top, ['ls-files', '--stage', '-z']);
	// @why an index git cannot read leaves nothing out (test: gate-api.test.ts › gate: when git cannot read the index, nothing is left out: ...)
	if (listing === null) return [];
	const out: string[] = [];
	for (const entry of listing.split('\0')) {
		// `<mode> <object> <stage>\t<path>`
		if (entry.startsWith('160000 ')) out.push(entry.slice(entry.indexOf('\t') + 1));
	}
	return out;
}

/**
 * `file` (absolute, found from `from`) as a path from the repository's top, with `/`: `from_top`
 * is `from` from the top, made once from `from`'s real path. The rest is lexical, the way the
 * base's files are chosen ({@link write_base_tree}), so a root given through a symbolic link
 * gives the same paths as its real one. A file outside the top starts with `../`.
 */
export function path_from_top(from: string, from_top: string, file: string): string {
	return posix.join(from_top, relative(from, file).split(sep).join('/'));
}

/**
 * `files` (absolute, found from `from`, which is `from_top` from the top) without those inside
 * one of `submodules` (as {@link submodules_of} gives them), and the submodules that held one,
 * sorted. A file is inside a submodule only when its path from the top is under the submodule's
 * folder: `src/sub.ts` and `src/sub-x/a.ts` are not inside `src/sub`.
 */
export function without_submodules(
	files: readonly string[],
	from: string,
	from_top: string,
	submodules: readonly string[]
): { files: string[]; skipped: string[] } {
	if (submodules.length === 0) return { files: [...files], skipped: [] };
	const kept: string[] = [];
	const skipped = new Set<string>();
	for (const f of files) {
		const p = path_from_top(from, from_top, f);
		// @why a path that only starts like the submodule's is outside it (test: gate-api.test.ts › gate: files in a submodule the sources reach are left out of both trees, ...)
		const sub = submodules.find((s) => p.startsWith(`${s}/`));
		if (sub === undefined) kept.push(f);
		else skipped.add(sub);
	}
	// @why files are read in glob order, not path order (test: gate-api.test.ts › gate: skipped submodules are named in path order, ...)
	return { files: kept, skipped: [...skipped].sort() };
}

/** What {@link write_base_tree} wrote, or why the base commit could not be read whole. */
export type BaseTree =
	| {
			readonly status: 'read';
			/** Where the root is in the written tree. */
			readonly root: string;
			/** The source files written (absolute), sorted. */
			readonly files: string[];
	  }
	| { readonly status: 'unknown'; readonly reason: string };

/** `path` (from the top, with `/`) as seen from `dir` (from the top too): never from the current folder. */
const from_dir = (dir: string, path: string): string => posix.relative(`/${dir}`, `/${path}`);

/**
 * The base commit's source files and configs, written under `dir` as they are in the repository.
 *
 * The files are those whose path from `globs_dir` matches `globs`, anywhere in the repository:
 * the same folder and the same globs the tree's sources are found with (gate.ts), so a file
 * outside the root is read on both sides alike. `globs_dir` is from the top, with `/`, so the
 * choice does not depend on the current folder. The configs are every `heisenbench.config.ts`
 * from the root up to the top, so the base is read with its own config.
 *
 * A submodule entry (a commit in the tree, mode 160000) is left out on purpose: its files are in
 * another repository, which this clone may not have. The tree's side leaves the same files out
 * ({@link without_submodules}), so a function in a submodule is in neither tree.
 * A file whose blob this clone lacks (a partial clone) makes the whole base `unknown`, with the
 * reason: never a silent pass.
 *
 * `dir` gets an empty `.git`, so a config search there stops at its top as it does in the
 * repository (config.ts find_config).
 */
export function write_base_tree(
	repo: Repo,
	sha: string,
	globs: readonly string[],
	globs_dir: string,
	dir: string
): BaseTree {
	mkdirSync(join(dir, '.git'), { recursive: true });
	const root = join(dir, ...(repo.prefix === '' ? [] : repo.prefix.split('/')));
	const listing = try_git(repo.top, [
		'ls-tree',
		'-r',
		'-z',
		'--full-tree',
		'--end-of-options',
		sha
	]);
	if (listing === null)
		return { status: 'unknown', reason: `the tree of ${sha.slice(0, 12)} could not be listed` };
	const configs = new Set<string>();
	const parts = repo.prefix === '' ? [] : repo.prefix.split('/');
	for (let i = parts.length; i >= 0; i--)
		configs.add([...parts.slice(0, i), CONFIG_FILE].join('/'));
	const files: string[] = [];
	const wanted: string[] = [];
	for (const entry of listing.split('\0')) {
		if (entry === '') continue;
		// `<mode> <type> <object>\t<path>`
		const tab = entry.indexOf('\t');
		const type = entry.slice(0, tab).split(' ')[1];
		const p = entry.slice(tab + 1);
		// @why a submodule's files are another repository's (test: gate-api.test.ts › gate: a base with a submodule is read without it; ...)
		if (type !== 'blob') continue;
		if (configs.has(p)) wanted.push(p);
		else if (source_match(from_dir(globs_dir, p), globs)) {
			wanted.push(p);
			files.push(join(dir, ...p.split('/')));
		}
	}
	for (const p of wanted) {
		const r = spawnSync('git', ['cat-file', 'blob', `${sha}:${p}`], {
			cwd: repo.top,
			maxBuffer: 1 << 28,
			stdio: ['ignore', 'pipe', 'pipe']
		});
		if (r.status !== 0)
			return {
				status: 'unknown',
				reason: `${p} at ${sha.slice(0, 12)} could not be read (${String(r.stderr).trim().split('\n')[0] || 'git cat-file failed'}; a partial clone? fetch it)`
			};
		const to = join(dir, ...p.split('/'));
		mkdirSync(join(to, '..'), { recursive: true });
		writeFileSync(to, r.stdout);
	}
	files.sort();
	return { status: 'read', root, files };
}

/**
 * Files the working tree moved since `sha` (git rename detection, staged moves included), as
 * module ids: base module -> tree module. A module id is the path from the root, `../` and all
 * for a file outside it, as the inventory names it.
 */
export function renames_since(repo: Repo, sha: string): Map<string, string> {
	const out = new Map<string, string>();
	const text = try_git(repo.top, [
		'diff',
		'-M',
		'--name-status',
		'-z',
		'--end-of-options',
		sha,
		'--'
	]);
	if (text === null) return out;
	const parts = text.split('\0');
	const under = (p: string): string => from_dir(repo.prefix, p);
	for (let i = 0; i < parts.length;) {
		const status = parts[i];
		if (status === '') break;
		if (status.startsWith('R') || status.startsWith('C')) {
			const from = under(parts[i + 1]);
			const to = under(parts[i + 2]);
			if (status.startsWith('R') && from !== to) out.set(from, to);
			i += 3;
		} else i += 2;
	}
	return out;
}
