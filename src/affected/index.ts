import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, posix, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AliasMap } from '../loader/alias.ts';
import { changes, cmp, commit_of, merge_base, repo_top } from './git.ts';
import type { Change } from './git.ts';
import { read_side } from './side.ts';
import type { ParseCache, Side } from './side.ts';
import type { Manifest } from './resolve.ts';
import { AFFECTED_SCHEMA } from './types.ts';
import type {
	AffectedBench,
	AffectedPackage,
	AffectedReason,
	AffectedResult,
	AffectedUnreached
} from './types.ts';

export { AFFECTED_SCHEMA } from './types.ts';
export type * from './types.ts';

/*
 * `heisenbench affected`: which benches and workspace packages a change reaches, and why.
 *
 * The change is every file `git diff --name-status -M` lists from the merge base of `base` and
 * `head` to `head`. Each changed file is a cause, and so is each rule a changed package.json,
 * lockfile, workspace file or config sets off (below). Each cause is walked backwards through the
 * import graph of both commits (side.ts): the head's, and the merge base's, for a file the head
 * deleted or no longer imports. A bench or package it reaches is `affected`, with the shortest
 * chain to the cause.
 *
 *   package.json   `name`, `type`, `main`, `module`, `browser`, `exports`, `imports`,
 *                  `workspaces`: every file under that package.json; a changed dependency
 *                  version: every file under it that imports that package; `overrides`,
 *                  `resolutions` and the `pnpm` fields that pick versions: every file below it
 *                  that imports a registry package. Other fields (`scripts`, `version`) reach
 *                  nothing, unless a file imports the package.json itself.
 *   lockfile       every file below it that imports a registry package (rule `coarse`: which
 *                  versions moved is not read yet).
 *   pnpm-workspace.yaml   `packages`: every file below it; any other key (a catalog): as the
 *                  lockfile.
 *   config         the run's heisenbench.config.ts, and the files its `import` preloads: every
 *                  bench.
 *
 * What it cannot see is told, never taken as unaffected: a bench or package with no cause that
 * reaches an import Heisenbench cannot see (side.ts `blind`) is `unknown`, and a changed file no
 * bench and no package was seen to reach is `unreached` (a file read at runtime is not seen).
 * Either makes `complete` false.
 */

/** What {@link compute_affected} is given. */
export interface AffectedInput {
	/** The run's root (absolute). */
	readonly dir: string;
	readonly base: string;
	readonly head: string;
	/** Globs of the bench files, from `benches_dir`. */
	readonly benches: readonly string[];
	readonly benches_dir: string;
	/** The config's alias, path targets absolute. */
	readonly alias: AliasMap;
	readonly conditions: readonly string[];
	/** The config file (absolute), when there is one. */
	readonly config_file: string | null;
	/** The config's `import` preloads (absolute). */
	readonly preloads: readonly string[];
}

const LOCKFILES: ReadonlySet<string> = new Set([
	'pnpm-lock.yaml',
	'package-lock.json',
	'npm-shrinkwrap.json',
	'yarn.lock',
	'bun.lock',
	'bun.lockb'
]);

/** package.json fields that change how every file under it resolves or runs. */
const WHOLE_FIELDS = [
	'name',
	'type',
	'main',
	'module',
	'browser',
	'exports',
	'imports',
	'workspaces'
] as const;

const DEP_FIELDS = [
	'dependencies',
	'devDependencies',
	'peerDependencies',
	'optionalDependencies'
] as const;

/** package.json fields that pick the versions of registry packages. */
const VERSION_FIELDS: readonly (readonly string[])[] = [
	['overrides'],
	['resolutions'],
	['pnpm', 'overrides'],
	['pnpm', 'patchedDependencies'],
	['pnpm', 'packageExtensions']
];

const KINDS: readonly AffectedReason['kind'][] = [
	'changed',
	'imports',
	'resolution',
	'manifest',
	'lockfile',
	'config',
	'unknown'
];

type SideName = 'base' | 'head';

/** One cause: the nodes it starts from in each commit, and the reason a chain to it gives. */
interface Cause {
	readonly seeds: Readonly<Record<SideName, readonly string[]>>;
	readonly reason: (chain: string[], side: SideName) => AffectedReason;
	/** Only benches (the config). */
	readonly benches_only?: boolean;
	/** The change this cause is the file of (for `unreached`). */
	readonly change?: Change;
}

/** Which benches and packages the change from `base` to `head` reaches (see the top of this file). */
export function compute_affected(input: AffectedInput): AffectedResult {
	const top = repo_top(input.dir);
	const real = (p: string): string => real_path(p);
	const from_top = (abs: string): string | null => {
		const r = relative(top, real(abs)).split(sep).join('/');
		return r.startsWith('..') || posix.isAbsolute(r) ? null : r;
	};
	const root = from_top(input.dir) ?? '';
	const base_sha = commit_of(top, input.base, '--base');
	const head_sha = commit_of(top, input.head, '--head');
	const mb = merge_base(top, base_sha, head_sha);
	const list = changes(top, mb, head_sha);
	const alias: Record<string, string> = {};
	for (const [k, v] of Object.entries(input.alias))
		alias[k] = v.startsWith('/') || /^[A-Za-z]:[\\/]/.test(v) ? real(v) : v;
	const settings = { alias, conditions: input.conditions, top };
	const cache: ParseCache = new Map();
	const sides: Record<SideName, Side> = {
		base: read_side(top, mb, root, settings, cache),
		head: read_side(top, head_sha, root, settings, cache)
	};

	const bench_dir = from_top(input.benches_dir);
	const benches_of = (s: Side): string[] =>
		bench_dir === null ? [] : match_benches([...s.files.keys()], input.benches, bench_dir);
	const bench_list: Record<SideName, string[]> = {
		base: benches_of(sides.base),
		head: benches_of(sides.head)
	};
	const preloads = new Set(input.preloads.map(from_top).filter((p): p is string => p !== null));
	const config = input.config_file === null ? null : from_top(input.config_file);

	const graph = (s: SideName) => {
		const side = sides[s];
		const benches = bench_list[s];
		const is_bench = new Set(benches);
		return {
			side,
			importers: (n: string): readonly string[] => {
				const l = side.importers.get(n) ?? [];
				return preloads.has(n) ? [...new Set([...l, ...benches])].sort(cmp) : l;
			},
			imports: (n: string): readonly string[] => {
				const l = (side.edges.get(n) ?? []).map((e) => e.to);
				return is_bench.has(n) && preloads.size > 0
					? [...new Set([...l, ...preloads])].sort(cmp)
					: l;
			}
		};
	};
	const graphs = { base: graph('base'), head: graph('head') };

	const { causes, handled } = causes_of(list, sides, bench_list, config);

	const bench_reasons = new Map<string, Map<number, { reason: AffectedReason; len: number }>>();
	const package_reasons = new Map<string, Map<number, { reason: AffectedReason; len: number }>>();
	const head_benches = new Set(bench_list.head);
	const head_packages = new Map(sides.head.workspace.map((p) => [p.dir, p]));
	const reached_by = new Set<number>();
	const keep = (
		into: Map<string, Map<number, { reason: AffectedReason; len: number }>>,
		key: string,
		cause: number,
		reason: AffectedReason
	): void => {
		let m = into.get(key);
		if (m === undefined) into.set(key, (m = new Map()));
		const had = m.get(cause);
		if (had === undefined || reason.chain.length < had.len)
			m.set(cause, { reason, len: reason.chain.length });
	};
	causes.forEach((cause, i) => {
		for (const s of ['head', 'base'] as const) {
			const seeds = cause.seeds[s];
			if (seeds.length === 0) continue;
			const g = graphs[s];
			const next = walk(seeds, g.importers);
			const chain = (n: string): string[] => {
				const out = [n];
				for (let at = next.get(n); at !== null && at !== undefined; at = next.get(at)) out.push(at);
				return out;
			};
			for (const b of bench_list.head) {
				if (!next.has(b)) continue;
				keep(bench_reasons, b, i, cause.reason(chain(b), s));
				reached_by.add(i);
			}
			if (cause.benches_only) continue;
			const best = new Map<string, string>();
			for (const n of next.keys()) {
				if (n.endsWith('/') || !g.side.modules.has(n)) continue;
				const dir = g.side.owner(n)?.dir;
				if (dir === undefined || !head_packages.has(dir)) continue;
				const had = best.get(dir);
				if (
					had === undefined ||
					depth(next, n) < depth(next, had) ||
					(depth(next, n) === depth(next, had) && cmp(n, had) < 0)
				)
					best.set(dir, n);
			}
			for (const [dir, n] of best) {
				keep(package_reasons, dir, i, cause.reason(chain(n), s));
				reached_by.add(i);
			}
		}
	});

	const unknown_of = (starts: readonly string[]): AffectedReason[] => {
		const g = graphs.head;
		const parent = walk(starts, g.imports);
		const out: AffectedReason[] = [];
		for (const n of [...parent.keys()].sort(cmp)) {
			const sites = g.side.blind.get(n);
			if (sites === undefined) continue;
			const chain = [n];
			for (let at = parent.get(n); at !== null && at !== undefined; at = parent.get(at))
				chain.unshift(at);
			for (const b of sites)
				out.push({ kind: 'unknown', chain, file: n, line: b.line, why: b.why });
		}
		return out;
	};

	const benches: AffectedBench[] = [];
	for (const b of bench_list.head) {
		const reasons = [...(bench_reasons.get(b)?.values() ?? [])].map((r) => r.reason);
		if (reasons.length > 0) {
			benches.push({ file: b, state: 'affected', reasons: sorted(reasons) });
			continue;
		}
		const unknown = unknown_of([b]);
		benches.push({
			file: b,
			state: unknown.length > 0 ? 'unknown' : 'unaffected',
			reasons: sorted(unknown)
		});
	}
	const renamed_to = new Map(
		list.filter((c) => c.status === 'renamed').map((c) => [c.from!, c.path])
	);
	for (const b of bench_list.base) {
		if (head_benches.has(b)) continue;
		const to = renamed_to.get(b);
		if (to !== undefined && head_benches.has(to)) continue;
		const c = list.find((x) => (x.from ?? x.path) === b && x.status !== 'added');
		benches.push({
			file: b,
			state: 'removed',
			reasons: c
				? [
						{
							kind: 'changed',
							chain: [b],
							file: c.path,
							status: c.status,
							...(c.from !== undefined && { from: c.from }),
							side: 'base'
						}
					]
				: []
		});
	}
	benches.sort((a, b) => cmp(a.file, b.file));

	const packages: AffectedPackage[] = [];
	for (const p of [...sides.head.workspace].sort((a, b) => cmp(a.dir, b.dir))) {
		const reasons = [...(package_reasons.get(p.dir)?.values() ?? [])].map((r) => r.reason);
		if (reasons.length > 0) {
			packages.push({ name: p.name, dir: p.dir, state: 'affected', reasons: sorted(reasons) });
			continue;
		}
		const held = [...sides.head.modules]
			.filter((n) => sides.head.owner(n)?.dir === p.dir)
			.sort(cmp);
		const unknown = unknown_of(held);
		packages.push({
			name: p.name,
			dir: p.dir,
			state: unknown.length > 0 ? 'unknown' : 'unaffected',
			reasons: sorted(unknown)
		});
	}

	const unreached: AffectedUnreached[] = [];
	causes.forEach((cause, i) => {
		const c = cause.change;
		if (c === undefined || reached_by.has(i) || handled.has(c.path)) return;
		const code = sides.head.modules.has(c.path) || sides.base.modules.has(c.from ?? c.path);
		unreached.push({
			path: c.path,
			why: code
				? 'no bench and no package imports it'
				: 'no static import reaches it; a runtime file read is not seen'
		});
	});
	unreached.sort((a, b) => cmp(a.path, b.path));

	return {
		schema: AFFECTED_SCHEMA,
		base: { ref: input.base, sha: base_sha },
		head: { ref: input.head, sha: head_sha },
		mergeBase: mb,
		root,
		changes: list.map((c) => ({
			path: c.path,
			status: c.status,
			...(c.from !== undefined && { from: c.from })
		})),
		benches,
		packages,
		unreached,
		complete:
			unreached.length === 0 &&
			benches.every((b) => b.state !== 'unknown') &&
			packages.every((p) => p.state !== 'unknown')
	};
}

/** Every cause of the change, and the changed paths a rule handled (never `unreached`). */
function causes_of(
	list: readonly Change[],
	sides: Record<SideName, Side>,
	benches: Record<SideName, readonly string[]>,
	config: string | null
): { causes: Cause[]; handled: Set<string> } {
	const causes: Cause[] = [];
	const handled = new Set<string>();
	const changed_head = new Set(list.filter((c) => c.status !== 'deleted').map((c) => c.path));
	const changed_base = new Set(
		list.filter((c) => c.status !== 'added').map((c) => c.from ?? c.path)
	);
	const none: readonly string[] = [];

	for (const c of list) {
		const old = c.from ?? c.path;
		causes.push({
			seeds: {
				head: c.status === 'deleted' ? none : [c.path],
				base: c.status === 'added' ? none : [old]
			},
			reason: (chain, side) => ({
				kind: chain.length === 1 ? 'changed' : 'imports',
				chain,
				file: c.path,
				status: c.status,
				...(c.from !== undefined && { from: c.from }),
				side
			}),
			change: c
		});
	}

	/** Files of `s` whose nearest package.json is in `dir`. */
	const scope = (s: SideName, dir: string): string[] =>
		[...sides[s].files.keys()].filter((p) => sides[s].package_dir(dir_of(p)) === dir).sort(cmp);
	/** Files of `s` at or below `dir` that import a registry package. */
	const registry_users = (s: SideName, dir: string): string[] => {
		const ws = new Set(sides[s].workspace.map((p) => p.name));
		return [...sides[s].packages]
			.filter(([p, names]) => under(p, dir) && names.some((n) => !ws.has(n)))
			.map(([p]) => p)
			.sort(cmp);
	};
	const first_registry = (s: SideName, file: string): string => {
		const ws = new Set(sides[s].workspace.map((p) => p.name));
		return (sides[s].packages.get(file) ?? []).find((n) => !ws.has(n)) ?? '';
	};
	const manifest_cause = (
		manifest: string,
		fields: string[],
		seeds: Record<SideName, readonly string[]>
	): Cause => ({
		seeds,
		reason: (chain) => ({ kind: 'manifest', chain, manifest, fields })
	});

	for (const c of list) {
		const head_path = c.status === 'deleted' ? null : c.path;
		const base_path = c.status === 'added' ? null : (c.from ?? c.path);
		const name = basename(c.path);
		if (name === 'package.json' || (c.from !== undefined && basename(c.from) === 'package.json')) {
			handled.add(c.path);
			const hd = head_path && basename(head_path) === 'package.json' ? dir_of(head_path) : null;
			const bd = base_path && basename(base_path) === 'package.json' ? dir_of(base_path) : null;
			const hm = hd === null ? undefined : sides.head.manifests.get(hd);
			const bm = bd === null ? undefined : sides.base.manifests.get(bd);
			const whole: string[] = [];
			if (hm === null || bm === null) whole.push('(not JSON)');
			for (const f of WHOLE_FIELDS) if (!isDeepStrictEqual(bm?.[f], hm?.[f])) whole.push(f);
			if (whole.length > 0)
				causes.push(
					manifest_cause(c.path, whole, {
						head: hd === null ? none : scope('head', hd),
						base: bd === null ? none : scope('base', bd)
					})
				);
			const deps = new Map<string, string[]>();
			for (const f of DEP_FIELDS) {
				const b = record(bm?.[f]);
				const h = record(hm?.[f]);
				for (const n of [...new Set([...Object.keys(b), ...Object.keys(h)])].sort(cmp))
					if (!isDeepStrictEqual(b[n], h[n])) {
						let l = deps.get(n);
						if (l === undefined) deps.set(n, (l = []));
						l.push(`${f}.${n}`);
					}
			}
			for (const [n, fields] of [...deps].sort((a, b) => cmp(a[0], b[0]))) {
				const users = (s: SideName, d: string | null): string[] =>
					d === null ? [] : scope(s, d).filter((p) => sides[s].packages.get(p)?.includes(n));
				causes.push(
					manifest_cause(c.path, fields, { head: users('head', hd), base: users('base', bd) })
				);
			}
			const versions = VERSION_FIELDS.filter(
				(path) => !isDeepStrictEqual(dig(bm, path), dig(hm, path))
			).map((p) => p.join('.'));
			if (versions.length > 0)
				causes.push(
					manifest_cause(c.path, versions, {
						head: hd === null ? none : registry_users('head', hd),
						base: none
					})
				);
			continue;
		}
		if (LOCKFILES.has(name)) {
			handled.add(c.path);
			const dir = dir_of(c.path);
			const lockfile = c.path;
			causes.push({
				seeds: { head: registry_users('head', dir), base: none },
				reason: (chain, side) => ({
					kind: 'lockfile',
					chain,
					lockfile,
					package: first_registry(side, chain[chain.length - 1]!),
					rule: 'coarse'
				})
			});
			continue;
		}
		const ws_file = sides.head.workspace_file ?? sides.base.workspace_file;
		if (ws_file !== null && c.path === ws_file.path) {
			handled.add(c.path);
			const dir = dir_of(c.path);
			const b = record(
				sides.base.workspace_file?.path === c.path ? sides.base.workspace_file.value : null
			);
			const h = record(
				sides.head.workspace_file?.path === c.path ? sides.head.workspace_file.value : null
			);
			const keys = [...new Set([...Object.keys(b), ...Object.keys(h)])]
				.filter((k) => !isDeepStrictEqual(b[k], h[k]))
				.sort(cmp);
			const all = (s: SideName): string[] =>
				[...sides[s].files.keys()].filter((p) => under(p, dir)).sort(cmp);
			if (keys.includes('packages'))
				causes.push(manifest_cause(c.path, ['packages'], { head: all('head'), base: all('base') }));
			const rest = keys.filter((k) => k !== 'packages');
			if (rest.length > 0)
				causes.push(
					manifest_cause(c.path, rest, { head: registry_users('head', dir), base: none })
				);
			continue;
		}
		if (config !== null && (c.path === config || c.from === config)) {
			handled.add(c.path);
			const file = c.path;
			causes.push({
				seeds: { head: benches.head, base: none },
				reason: (chain) => ({ kind: 'config', chain, file }),
				benches_only: true
			});
		}
	}

	// an import a file kept that points somewhere else at the head, where no changed file
	// explains it (an `exports` or alias change)
	for (const [p, head_t] of [...sides.head.targets].sort((a, b) => cmp(a[0], b[0]))) {
		if (changed_head.has(p) || changed_base.has(p)) continue;
		const base_t = sides.base.targets.get(p);
		if (base_t === undefined) continue;
		for (const [k, h] of [...head_t].sort((a, b) => cmp(a[0], b[0]))) {
			const b = base_t.get(k);
			if (b === undefined || b.to === h.to) continue;
			if ((h.to !== null && changed_head.has(h.to)) || (b.to !== null && changed_base.has(b.to)))
				continue;
			const specifier = k.slice(k.indexOf(':') + 1);
			causes.push({
				seeds: { head: [p], base: [p] },
				reason: (chain) => ({
					kind: 'resolution',
					chain,
					file: p,
					line: h.line,
					specifier,
					base: b.to,
					head: h.to
				})
			});
		}
	}
	return { causes, handled };
}

/**
 * Breadth first from `starts` (sorted) along `next`: each node reached, and the node it was
 * reached from (null for a start). Neighbours come sorted, so the first chain found is the
 * shortest, ties broken by path.
 */
function walk(
	starts: readonly string[],
	next: (n: string) => readonly string[]
): Map<string, string | null> {
	const from = new Map<string, string | null>();
	const queue: string[] = [];
	for (const s of [...starts].sort(cmp))
		if (!from.has(s)) {
			from.set(s, null);
			queue.push(s);
		}
	for (let i = 0; i < queue.length; i++) {
		const n = queue[i]!;
		for (const m of next(n)) {
			if (from.has(m)) continue;
			from.set(m, n);
			queue.push(m);
		}
	}
	return from;
}

function depth(next: ReadonlyMap<string, string | null>, n: string): number {
	let d = 0;
	for (let at = next.get(n); at !== null && at !== undefined; at = next.get(at)) d++;
	return d;
}

function sorted(reasons: AffectedReason[]): AffectedReason[] {
	const keyed = reasons.map((r) => ({ r, k: JSON.stringify(r) }));
	const seen = new Set<string>();
	return keyed
		.filter(({ k }) => (seen.has(k) ? false : (seen.add(k), true)))
		.sort(
			(a, b) =>
				KINDS.indexOf(a.r.kind) - KINDS.indexOf(b.r.kind) ||
				a.r.chain.length - b.r.chain.length ||
				cmp(a.k, b.k)
		)
		.map(({ r }) => r);
}

/** The files of `paths` the `globs` match from `dir` (paths from the top), never in node_modules. */
export function match_benches(
	paths: readonly string[],
	globs: readonly string[],
	dir: string
): string[] {
	const patterns = globs.map((g) => g.replace(/^\.\//, ''));
	return paths
		.filter((p) => {
			if (p.split('/').includes('node_modules')) return false;
			const rel = posix.relative(`/${dir}`, `/${p}`);
			return patterns.some((g) => posix.matchesGlob(rel, g));
		})
		.sort(cmp);
}

function under(p: string, dir: string): boolean {
	return dir === '' || p.startsWith(dir + '/');
}

function dir_of(p: string): string {
	const d = posix.dirname(p);
	return d === '.' ? '' : d;
}

function record(v: unknown): Record<string, unknown> {
	return v !== null && typeof v === 'object' && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: {};
}

function dig(m: Manifest | null | undefined, path: readonly string[]): unknown {
	let v: unknown = m;
	for (const k of path) v = record(v)[k];
	return v;
}

/** `p`'s real path; for a path that does not exist, its nearest existing parent's, joined back. */
function real_path(p: string): string {
	if (existsSync(p)) return realpathSync(p);
	const up = dirname(p);
	return up === p ? p : join(real_path(up), basename(p));
}
