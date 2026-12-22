import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, matchesGlob, relative, sep } from 'node:path';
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

const git = (cwd: string, args: readonly string[]): string =>
	execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
		cwd,
		encoding: 'utf8',
		maxBuffer: 1 << 28,
		stdio: ['ignore', 'pipe', 'pipe']
	});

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
 * The base commit's files under the root that match `globs` (relative to `globs_dir`, itself
 * relative to the root), and every `heisenbench.config.ts` from the root up to the top level,
 * written under `dir` as they are in the repository. Returns the base root (where the root is in
 * `dir`) and the files written there.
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
): { root: string; files: string[] } {
	mkdirSync(join(dir, '.git'), { recursive: true });
	const root = join(dir, ...(repo.prefix === '' ? [] : repo.prefix.split('/')));
	const listed = git(repo.top, [
		'ls-tree',
		'-r',
		'-z',
		'--name-only',
		'--end-of-options',
		sha,
		'--',
		repo.prefix === '' ? '.' : repo.prefix
	])
		.split('\0')
		.filter(Boolean);
	const under = (p: string): string => (repo.prefix === '' ? p : p.slice(repo.prefix.length + 1));
	const files: string[] = [];
	const wanted: string[] = [];
	for (const p of listed) {
		const rel = under(p);
		const from_globs = relative(globs_dir, rel).split(sep).join('/');
		if (source_match(from_globs, globs)) {
			wanted.push(p);
			files.push(join(root, ...rel.split('/')));
		}
	}
	// configs from the root up to the top level (the search stops at the top's .git)
	const parts = repo.prefix === '' ? [] : repo.prefix.split('/');
	for (let i = parts.length; i >= 0; i--) {
		const p = [...parts.slice(0, i), CONFIG_FILE].join('/');
		if (exists_at(repo, sha, p)) wanted.push(p);
	}
	for (const p of wanted) {
		const text = execFileSync('git', ['cat-file', 'blob', `${sha}:${p}`], {
			cwd: repo.top,
			maxBuffer: 1 << 28,
			stdio: ['ignore', 'pipe', 'pipe']
		});
		const to = join(dir, ...p.split('/'));
		mkdirSync(join(to, '..'), { recursive: true });
		writeFileSync(to, text);
	}
	files.sort();
	return { root, files };
}

const exists_at = (repo: Repo, sha: string, path: string): boolean =>
	try_git(repo.top, ['cat-file', '-e', `${sha}:${path}`]) !== null;

/**
 * Files the working tree moved since `sha` (git rename detection), as module ids: base module ->
 * tree module, for files under the root.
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
	const under = (p: string): string | null => {
		if (repo.prefix === '') return p;
		return p.startsWith(repo.prefix + '/') ? p.slice(repo.prefix.length + 1) : null;
	};
	for (let i = 0; i < parts.length;) {
		const status = parts[i];
		if (status === '') break;
		if (status.startsWith('R') || status.startsWith('C')) {
			const from = under(parts[i + 1]);
			const to = under(parts[i + 2]);
			if (status.startsWith('R') && from !== null && to !== null && from !== to) out.set(from, to);
			i += 3;
		} else i += 2;
	}
	return out;
}
