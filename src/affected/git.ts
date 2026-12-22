import { execFileSync, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { check_rev } from '../diff/git.ts';
import { UsageError } from '../usage.ts';

/*
 * What `affected` reads from git: the repository top, the two commits and their merge base, the
 * files that changed between them, and each commit's files and their bytes. Everything is read
 * from the commits, never the working tree, so uncommitted edits are not seen and a run gives
 * the same answer on every machine. That includes each commit's heisenbench.config.ts
 * (affected/index.ts side_config): the base graph is read with the merge base's config, the head
 * graph with the head's.
 */

/** One changed path between the merge base and the head (`git diff --name-status -M`). */
export interface Change {
	/** The path at the head; for a deleted file, its path at the base. */
	readonly path: string;
	readonly status: 'added' | 'modified' | 'deleted' | 'renamed';
	/** A renamed file's path at the base. */
	readonly from?: string;
}

/** A file of a commit: its blob id, for reading its bytes. */
export interface TreeFile {
	readonly oid: string;
	/** A symbolic link: its bytes are the link's target, never parsed. */
	readonly link: boolean;
}

function git(cwd: string, args: readonly string[], input?: string): string {
	return execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
		cwd,
		encoding: 'utf8',
		maxBuffer: 1 << 30,
		stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
		...(input !== undefined && { input })
	});
}

/** The top of the git repository `dir` is in (its real path); a usage error outside git. */
export function repo_top(dir: string): string {
	const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' });
	if (r.error !== undefined) throw new UsageError(`affected needs git: ${r.error.message}`);
	if (r.status !== 0)
		throw new UsageError(`affected needs a git repository, and ${dir} is not in one`);
	return realpathSync(r.stdout.trim());
}

function shallow(top: string): boolean {
	return git(top, ['rev-parse', '--is-shallow-repository']).trim() === 'true';
}

const FETCH = 'this is a shallow clone: fetch more history (fetch-depth: 0, or git fetch --deepen)';

/** The commit `rev` names; a usage error when the repository has no such commit. */
export function commit_of(top: string, rev: string, flag: string): string {
	let name: string;
	try {
		name = check_rev(rev);
	} catch {
		throw new UsageError(`${flag} ${JSON.stringify(rev)} is not a git revision`);
	}
	const r = spawnSync(
		'git',
		['rev-parse', '--verify', '--quiet', '--end-of-options', `${name}^{commit}`],
		{
			cwd: top,
			encoding: 'utf8'
		}
	);
	if (r.status !== 0)
		throw new UsageError(
			`${flag} ${rev}: no such commit in ${top}${shallow(top) ? ` (${FETCH})` : ''}`
		);
	return r.stdout.trim();
}

/** The merge base of two commits; a usage error when they have none git can see. */
export function merge_base(top: string, a: string, b: string): string {
	const r = spawnSync('git', ['merge-base', a, b], { cwd: top, encoding: 'utf8' });
	if (r.status === 0) return r.stdout.trim();
	if (shallow(top))
		throw new UsageError(`--base and --head: no merge base in the history fetched (${FETCH})`);
	throw new UsageError('--base and --head have no commit in common');
}

/** Every changed path from `from` to `to`, renames found as git finds them, sorted by path. */
export function changes(top: string, from: string, to: string): Change[] {
	const out = git(top, [
		'diff',
		'--no-color',
		'--no-ext-diff',
		'--name-status',
		'-M',
		'-z',
		from,
		to,
		'--'
	]);
	const parts = out.split('\0');
	const list: Change[] = [];
	for (let i = 0; i < parts.length - 1;) {
		const status = parts[i++]!;
		const s = status[0];
		if (s === 'R') {
			const old = parts[i++]!;
			list.push({ path: parts[i++]!, status: 'renamed', from: old });
		} else if (s === 'C') {
			// a copy is an added file whose bytes match another's
			i++;
			list.push({ path: parts[i++]!, status: 'added' });
		} else {
			const p = parts[i++]!;
			list.push({
				path: p,
				status: s === 'A' ? 'added' : s === 'D' ? 'deleted' : 'modified'
			});
		}
	}
	return list.sort((a, b) => cmp(a.path, b.path) || cmp(a.from ?? '', b.from ?? ''));
}

/** Every file of `commit`, by path from the top. Submodules are left out. */
export function tree_files(top: string, commit: string): Map<string, TreeFile> {
	const out = git(top, ['ls-tree', '-r', '-z', '--full-tree', commit]);
	const files = new Map<string, TreeFile>();
	for (const entry of out.split('\0')) {
		if (entry === '') continue;
		const tab = entry.indexOf('\t');
		const [mode, type, oid] = entry.slice(0, tab).split(' ');
		if (type !== 'blob') continue;
		files.set(entry.slice(tab + 1), { oid: oid!, link: mode === '120000' });
	}
	return files;
}

/** The bytes of each blob, as text, read in one `git cat-file --batch`. */
export function read_blobs(top: string, oids: readonly string[]): Map<string, string> {
	const out = new Map<string, string>();
	const wanted = [...new Set(oids)];
	if (wanted.length === 0) return out;
	const buf = execFileSync('git', ['cat-file', '--batch'], {
		cwd: top,
		input: wanted.join('\n') + '\n',
		maxBuffer: 1 << 30,
		stdio: ['pipe', 'pipe', 'pipe']
	});
	let at = 0;
	for (const oid of wanted) {
		const nl = buf.indexOf(10, at);
		const header = buf.subarray(at, nl).toString('utf8');
		at = nl + 1;
		const [, type, size] = header.split(' ');
		if (type === undefined || size === undefined) continue; // missing
		const n = Number(size);
		out.set(oid, buf.subarray(at, at + n).toString('utf8'));
		at += n + 1;
	}
	return out;
}

/** Compares strings by their UTF-16 code units, as every list in the result is sorted. */
export function cmp(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}
