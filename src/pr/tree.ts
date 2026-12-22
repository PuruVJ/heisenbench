import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

/*
 * The trees `pr` counts. A tree at a commit other than the working tree's is a throwaway
 * repository in a temp folder that borrows the real one's objects (`objects/info/alternates`) and
 * checks the commit out: every file as a checkout has it (dotfiles, links, modes, filters), HEAD
 * at the commit and a clean status, so `run` there reads the right sha, the same `git.prefix` as
 * the working tree, and no file as changed. Nothing is written to the real repository: no
 * worktree entry, no ref, no index. Removing the folder removes all of it.
 */

/** The output of `git args` in `cwd`, or the error it printed. */
export function git(
	cwd: string,
	args: readonly string[]
): { ok: true; out: string } | { ok: false; err: string } {
	const r = spawnSync(
		'git',
		['-c', 'core.quotePath=false', '-c', 'core.hooksPath=/dev/null', ...args],
		{
			cwd,
			encoding: 'utf8',
			maxBuffer: 1 << 28,
			stdio: ['ignore', 'pipe', 'pipe']
		}
	);
	if (r.error) return { ok: false, err: r.error.message };
	return r.status === 0
		? { ok: true, out: r.stdout }
		: { ok: false, err: (r.stderr || `git ${args[0]} failed`).trim().split('\n')[0]! };
}

/**
 * Check `sha` out into `dir` (empty or missing) as a repository of its own that reads its objects
 * from `top`'s. Null when it is done, else why it is not.
 */
export function checkout_tree(top: string, sha: string, dir: string): string | null {
	const objects = git(top, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
	if (!objects.ok) return objects.err;
	mkdirSync(dir, { recursive: true });
	const init = git(dir, ['init', '-q']);
	if (!init.ok) return init.err;
	writeFileSync(
		join(dir, '.git', 'objects', 'info', 'alternates'),
		join(objects.out.trim(), 'objects') + '\n'
	);
	const co = git(dir, ['-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', sha]);
	return co.ok ? null : `${sha.slice(0, 12)} could not be checked out (${co.err})`;
}

/**
 * Whether the working tree at `top` has changes not committed (untracked files too), leaving out
 * `except` (absolute: `pr`'s own out folder, which a run before this one wrote).
 */
export function dirty(top: string, except: string | null = null): boolean {
	const skip = except === null ? '' : rel(top, except);
	const spec = skip === '' || skip.startsWith('..') ? [] : ['--', '.', `:(exclude)${skip}`];
	const r = git(top, ['status', '--porcelain', ...spec]);
	return r.ok && r.out.trim() !== '';
}

/** The lockfiles `pr` knows, in the order they are looked for in one folder, and their install. */
const LOCKFILES: ReadonlyArray<readonly [string, string]> = [
	['pnpm-lock.yaml', 'pnpm install --frozen-lockfile --prefer-offline'],
	['package-lock.json', 'npm ci'],
	['yarn.lock', 'yarn install --immutable']
];

/** How a written tree is installed: the command and where it runs, or null for nothing. */
export interface Install {
	readonly command: string;
	/** Absolute. */
	readonly cwd: string;
	/** Relative to the tree's top, with `/` ('' at the top). */
	readonly where: string;
}

/**
 * How to install the tree at `top` for the root at `root` (inside it): the nearest folder from
 * `root` up to `top` with a lockfile, and `configured` (`pr.install`) or the lockfile's own
 * command. With `configured` and no lockfile, it runs at `root`. Null: nothing to install.
 */
export function pick_install(
	top: string,
	root: string,
	configured: string | undefined
): Install | null {
	for (let dir = root; ; dir = dirname(dir)) {
		for (const [file, command] of LOCKFILES)
			if (existsSync(join(dir, file)))
				return { command: configured ?? command, cwd: dir, where: rel(top, dir) };
		if (dir === top || dirname(dir) === dir) break;
	}
	return configured === undefined
		? null
		: { command: configured, cwd: root, where: rel(top, root) };
}

function rel(top: string, dir: string): string {
	return relative(top, dir).split(sep).join('/');
}
