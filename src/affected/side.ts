import { posix } from 'node:path';
import { parse as parse_yaml } from 'yaml';
import { cmp, read_blobs, tree_files } from './git.ts';
import type { TreeFile } from './git.ts';
import { imports_of, is_parsed, is_unread } from './parse.ts';
import type { Blind, FileImports } from './parse.ts';
import { declarer, resolve_import } from './resolve.ts';
import type { Manifest, ResolveSettings, ResolveTree, Target } from './resolve.ts';

/*
 * One commit's import graph, over every file git has in it. A node is a file (its path from the
 * repository top), or a workspace package reached as a whole (`<dir>/`, `./` for the top), whose
 * edges go to every file the package holds. Each file keeps the places it cannot see (`blind`),
 * and the registry packages it imports by name (for the manifest and lockfile rules).
 *
 * A symbolic link git tracks is a node with one edge, to the file it points at, when that file
 * is in the commit: Node loads the file a link names, and resolves its imports from there. A link
 * out of the repository, or to no file in the commit (a directory, a missing file), is blind.
 */

/** An import edge. */
export interface Edge {
	readonly to: string;
	readonly line: number;
	readonly specifier: string;
}

/** Where one import went: a node, `package <name>`, `builtin`, or null when not seen. */
export interface Went {
	readonly to: string | null;
	readonly line: number;
}

/** A workspace package of a commit. */
export interface WorkspacePackage {
	readonly name: string;
	/** From the repository top; '' is the top. */
	readonly dir: string;
}

/** One commit, read. */
export interface Side {
	readonly sha: string;
	readonly files: ReadonlyMap<string, TreeFile>;
	/** Every node's imports, sorted by target. */
	readonly edges: ReadonlyMap<string, readonly Edge[]>;
	/** Every node's importers, sorted. */
	readonly importers: ReadonlyMap<string, readonly string[]>;
	/** Places each file imports something Heisenbench cannot see, sorted by line. */
	readonly blind: ReadonlyMap<string, readonly Blind[]>;
	/** The registry and workspace packages each file imports by name, sorted. */
	readonly packages: ReadonlyMap<string, readonly string[]>;
	/**
	 * Where each import of each file read went (null: not seen), by `kind:specifier`, with the
	 * line of its first import.
	 */
	readonly targets: ReadonlyMap<string, ReadonlyMap<string, Went>>;
	/** Files whose imports were read, or that something imports: the code. */
	readonly modules: ReadonlySet<string>;
	readonly workspace: readonly WorkspacePackage[];
	/** The package.json files, parsed (null: not JSON). */
	readonly manifests: ReadonlyMap<string, Manifest | null>;
	/** The workspace file, parsed, when there is one: its path and value. */
	readonly workspace_file: { readonly path: string; readonly value: unknown } | null;
	/** The workspace package that holds `path` (the deepest), or null. */
	owner(path: string): WorkspacePackage | null;
	/** The directory of the nearest package.json at or above `dir`, or null. */
	package_dir(dir: string): string | null;
	/** The directory of the package.json that declares `name` for `file`, as the resolver finds it. */
	declarer(file: string, name: string): string | null;
}

/** Imports read once per blob and file kind, across both commits. */
export type ParseCache = Map<string, FileImports>;

/** The node of a workspace package reached as a whole. */
export function package_node(dir: string): string {
	return dir === '' ? './' : `${dir}/`;
}

/**
 * The commit `sha` read: its files, its workspace and its graph. `root` is the run's root, from
 * the repository top: the workspace is the nearest declared at or above it.
 */
export function read_side(
	top: string,
	sha: string,
	root: string,
	settings: ResolveSettings,
	cache: ParseCache,
	files: ReadonlyMap<string, TreeFile> = tree_files(top, sha)
): Side {
	const paths = [...files.keys()].sort(cmp);
	const wanted = paths.filter(
		(p) =>
			!files.get(p)!.link &&
			(is_parsed(p) ||
				posix.basename(p) === 'package.json' ||
				posix.basename(p) === 'pnpm-workspace.yaml')
	);
	const links = paths.filter((p) => files.get(p)!.link);
	const need = [
		...wanted.filter((p) => {
			const f = files.get(p)!;
			return !(is_parsed(p) && cache.has(key(f.oid, p)));
		}),
		...links
	];
	const text = read_blobs(
		top,
		need.map((p) => files.get(p)!.oid)
	);
	const blob = (p: string): string | undefined => text.get(files.get(p)!.oid);

	const manifests = new Map<string, Manifest | null>();
	for (const p of wanted) {
		if (posix.basename(p) !== 'package.json') continue;
		let m: Manifest | null = null;
		try {
			const v = JSON.parse(blob(p) ?? '') as unknown;
			if (v !== null && typeof v === 'object' && !Array.isArray(v)) m = v as Manifest;
		} catch {
			// not JSON: no manifest
		}
		manifests.set(dir_of(p), m);
	}
	const package_dir = memo((dir: string): string | null => {
		for (let d: string | null = dir; d !== null; d = d === '' ? null : dir_of(d)) {
			if (manifests.has(d)) return d;
		}
		return null;
	});

	const ws = workspace_of(files, manifests, root, blob);
	const owner_dirs = ws.packages.map((p) => p.dir).sort((a, b) => b.length - a.length || cmp(a, b));
	const by_dir = new Map(ws.packages.map((p) => [p.dir, p]));
	const owner = (path: string): WorkspacePackage | null => {
		for (const d of owner_dirs) if (d === '' || path.startsWith(d + '/')) return by_dir.get(d)!;
		return null;
	};
	const tree: ResolveTree = {
		has: (p) => files.has(p),
		manifest: (d) => manifests.get(d) ?? null,
		package_dir,
		workspace: new Map(ws.packages.map((p) => [p.name, p.dir]))
	};

	const edges = new Map<string, Edge[]>();
	const blind = new Map<string, Blind[]>();
	const packages = new Map<string, string[]>();
	const targets = new Map<string, Map<string, Went>>();
	const modules = new Set<string>();
	const whole = new Set<string>();
	for (const p of paths) {
		const f = files.get(p)!;
		if (f.link) {
			const to = blob(p) ?? '';
			const at = to.startsWith('/') ? null : normal_path(posix.join(dir_of(p), to));
			if (at !== null && files.has(at)) {
				edges.set(p, [{ to: at, line: 0, specifier: to }]);
				if (is_parsed(p) || is_parsed(at) || is_unread(at)) modules.add(p);
			} else
				blind.set(p, [
					{
						line: 1,
						why:
							at === null
								? `a symbolic link to ${to}, outside the repository`
								: `a symbolic link to ${to}, which is no file in this commit`
					}
				]);
			continue;
		}
		if (is_unread(p)) {
			blind.set(p, [{ line: 1, why: `the imports of a ${posix.extname(p)} file are not read` }]);
			continue;
		}
		if (f.link || !is_parsed(p)) continue;
		modules.add(p);
		const k = key(f.oid, p);
		let parsed = cache.get(k);
		if (parsed === undefined) {
			parsed = imports_of(p, blob(p) ?? '');
			cache.set(k, parsed);
		}
		const out: Edge[] = [];
		const sites: Blind[] = [...parsed.blind];
		const names = new Set<string>();
		const went = new Map<string, Went>();
		for (const imp of parsed.imports) {
			const t: Target = resolve_import(tree, p, imp, settings);
			const k_imp = `${imp.kind}:${imp.specifier}`;
			if (!went.has(k_imp)) went.set(k_imp, { to: target_name(t), line: imp.line });
			if (t.kind === 'file') out.push({ to: t.path, line: imp.line, specifier: imp.specifier });
			else if (t.kind === 'package') {
				const node = package_node(t.dir);
				whole.add(t.dir);
				names.add(t.name);
				out.push({ to: node, line: imp.line, specifier: imp.specifier });
			} else if (t.kind === 'external') names.add(t.name);
			else if (t.kind === 'blind') sites.push({ line: imp.line, why: t.why });
			if (t.kind === 'file') {
				const ws_pkg = owner(t.path);
				const own = owner(p);
				if (ws_pkg !== null && ws_pkg !== own) names.add(ws_pkg.name);
			}
		}
		edges.set(p, dedupe(out));
		if (sites.length > 0)
			blind.set(
				p,
				sites.sort((a, b) => a.line - b.line || cmp(a.why, b.why))
			);
		if (names.size > 0) packages.set(p, [...names].sort(cmp));
		targets.set(p, went);
	}
	// a package reached as a whole: an edge to each file it holds
	for (const d of [...whole].sort(cmp)) {
		const held = paths.filter((p) => owner(p)?.dir === d);
		edges.set(
			package_node(d),
			held.map((p) => ({ to: p, line: 0, specifier: '' }))
		);
	}
	const importers = new Map<string, string[]>();
	for (const [from, list] of edges) {
		for (const e of list) {
			let l = importers.get(e.to);
			if (l === undefined) importers.set(e.to, (l = []));
			l.push(from);
			if (!e.to.endsWith('/')) modules.add(e.to);
		}
	}
	for (const l of importers.values()) l.sort(cmp);
	return {
		sha,
		files,
		edges,
		importers,
		blind,
		packages,
		targets,
		modules,
		workspace: ws.packages,
		manifests,
		workspace_file: ws.file,
		owner,
		package_dir,
		declarer: (file, name) => declarer(tree, file, name)
	};
}

/** Where a target went, as one string (null: not seen). */
function target_name(t: Target): string | null {
	switch (t.kind) {
		case 'file':
			return t.path;
		case 'package':
			return package_node(t.dir);
		case 'external':
			return `package ${t.name}`;
		case 'builtin':
			return 'builtin';
		case 'blind':
			return null;
	}
}

function dedupe(list: Edge[]): Edge[] {
	const seen = new Map<string, Edge>();
	for (const e of list) {
		const had = seen.get(e.to);
		if (had === undefined || e.line < had.line) seen.set(e.to, e);
	}
	return [...seen.values()].sort((a, b) => cmp(a.to, b.to));
}

function key(oid: string, path: string): string {
	return `${oid}${path.endsWith('.svelte') ? ':svelte' : posix.extname(path)}`;
}

/** `p` normalized, as a path from the top, or null when it climbs out of it. */
function normal_path(p: string): string | null {
	const n = posix.normalize(p);
	if (n === '..' || n.startsWith('../')) return null;
	return n === '.' ? '' : n.replace(/\/$/, '');
}

function dir_of(p: string): string {
	const d = posix.dirname(p);
	return d === '.' ? '' : d;
}

function memo<T>(f: (k: string) => T): (k: string) => T {
	const m = new Map<string, T>();
	return (k) => {
		if (m.has(k)) return m.get(k)!;
		const v = f(k);
		m.set(k, v);
		return v;
	};
}

/**
 * The workspace: the nearest `pnpm-workspace.yaml`, or package.json with `workspaces`, at or
 * above `root`. Its packages are the directories its globs match that hold a package.json
 * (never inside node_modules), and the package at its own directory. Without one, the nearest
 * package.json at or above `root` is the one package.
 */
function workspace_of(
	files: ReadonlyMap<string, TreeFile>,
	manifests: ReadonlyMap<string, Manifest | null>,
	root: string,
	blob: (p: string) => string | undefined
): {
	packages: WorkspacePackage[];
	file: { path: string; value: unknown } | null;
} {
	const named = (dir: string): WorkspacePackage => {
		const n = manifests.get(dir)?.name;
		return { name: typeof n === 'string' && n !== '' ? n : dir === '' ? '.' : dir, dir };
	};
	for (let d: string | null = root; d !== null; d = d === '' ? null : dir_of(d)) {
		const yaml_path = d === '' ? 'pnpm-workspace.yaml' : `${d}/pnpm-workspace.yaml`;
		let globs: string[] | null = null;
		let file: { path: string; value: unknown } | null = null;
		if (files.has(yaml_path)) {
			let value: unknown = null;
			try {
				value = parse_yaml(blob(yaml_path) ?? '') as unknown;
			} catch {
				value = null;
			}
			file = { path: yaml_path, value };
			const list = (value as { packages?: unknown } | null)?.packages;
			globs = Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
		} else {
			const ws = manifests.get(d)?.workspaces;
			const list = Array.isArray(ws) ? ws : (ws as { packages?: unknown } | undefined)?.packages;
			if (Array.isArray(list)) globs = list.filter((x): x is string => typeof x === 'string');
		}
		if (globs === null) continue;
		const yes = globs.filter((g) => !g.startsWith('!')).map(clean);
		const no = globs.filter((g) => g.startsWith('!')).map((g) => clean(g.slice(1)));
		const out: WorkspacePackage[] = [];
		if (manifests.has(d)) out.push(named(d));
		for (const m of [...manifests.keys()].sort(cmp)) {
			if (m === d) continue;
			if (d !== '' && !m.startsWith(d + '/')) continue;
			const rel = d === '' ? m : m.slice(d.length + 1);
			if (rel.split('/').includes('node_modules')) continue;
			if (yes.some((g) => posix.matchesGlob(rel, g)) && !no.some((g) => posix.matchesGlob(rel, g)))
				out.push(named(m));
		}
		return { packages: out, file };
	}
	for (let d: string | null = root; d !== null; d = d === '' ? null : dir_of(d))
		if (manifests.has(d)) return { packages: [named(d)], file: null };
	return { packages: [], file: null };
}

/** A workspace glob as a directory glob: `./packages/*` and `packages/*\/` are `packages/*`. */
function clean(g: string): string {
	return g.replace(/^\.\//, '').replace(/\/+$/, '');
}
