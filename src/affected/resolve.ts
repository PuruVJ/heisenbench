import { isBuiltin } from 'node:module';
import { posix } from 'node:path';
import { alias_target } from '../loader/alias.ts';
import type { AliasMap } from '../loader/alias.ts';
import { source_candidates } from '../loader/resolve.ts';
import type { Import } from './parse.ts';

/*
 * Where an import goes, found the way `heisenbench run` finds it, but in a commit's files instead
 * of on disk:
 *
 *   - the config's `alias` (loader/alias.ts), a path target resolving like a relative import;
 *   - a relative `import`: the file itself, then the source file it names (loader/resolve.ts:
 *     `./x.js` -> `./x.ts`, `./x` -> `./x.ts` or `./x/index.ts`), as the loader tries it once
 *     Node has not found the file;
 *   - a relative `require`: Node's CommonJS order only (`./x`, `./x.js`, `./x.json`, `./x.node`,
 *     then the directory's package.json `main`, then `index.js`, `index.json`, `index.node`). The
 *     loader's fallback never runs for a require: Node's CommonJS "not found" is
 *     `MODULE_NOT_FOUND`, which loader/resolve.ts `not_found` does not take, so `./x` is `x.js`
 *     even when `x.ts` is there too, and `./only` with only `only.ts` is not found;
 *   - `#name`: the nearest package.json's `imports`;
 *   - a package: the importer's own package by its name, then a workspace package by its name
 *     (its `exports` under the export conditions, else `main` as Node's legacy main lookup tries
 *     it, `main`, `main.js`, `main.json`, `main.node`, `main/index.js`, ..., else `index.js`;
 *     the loader's fallback never runs for a package name), else a package from the registry,
 *     which a package.json at or above the importer must declare: the nearest that does
 *     ({@link declarer}).
 *
 * A workspace package whose entry is not in git (built output, like `dist/index.js`) is reached
 * as a whole: any change in it reaches the importer.
 */

/** A package.json as read: the fields the resolver and the manifest rules use. */
export interface Manifest {
	readonly name?: unknown;
	readonly main?: unknown;
	readonly exports?: unknown;
	readonly imports?: unknown;
	readonly dependencies?: unknown;
	readonly devDependencies?: unknown;
	readonly peerDependencies?: unknown;
	readonly optionalDependencies?: unknown;
	readonly [key: string]: unknown;
}

/** Where an import goes. */
export type Target =
	| { readonly kind: 'file'; readonly path: string }
	/** A workspace package, whole: its entry is not in git. */
	| { readonly kind: 'package'; readonly dir: string; readonly name: string }
	/**
	 * A package from the registry, by name: the lockfile and the manifests say which version.
	 * `declared`: the directory of the package.json that declares it ({@link declarer}).
	 */
	| { readonly kind: 'external'; readonly name: string; readonly declared: string }
	| { readonly kind: 'builtin' }
	/** Heisenbench cannot tell where it goes. */
	| { readonly kind: 'blind'; readonly why: string };

/** The files of one commit the resolver looks in. */
export interface ResolveTree {
	/** Whether the commit has this file (a path from the repository top). */
	has(path: string): boolean;
	/** The package.json in `dir` ('' is the top), or null when there is none or it is not JSON. */
	manifest(dir: string): Manifest | null;
	/** The directory of the nearest package.json at or above `dir`, or null. */
	package_dir(dir: string): string | null;
	/** Workspace packages by name: their directories. */
	readonly workspace: ReadonlyMap<string, string>;
}

/** What the resolver is given besides the files: the run's settings. */
export interface ResolveSettings {
	/** The config's alias, path targets absolute. */
	readonly alias: AliasMap;
	/** The config's export conditions. */
	readonly conditions: readonly string[];
	/** The repository top (absolute), for absolute paths in `alias` and in imports. */
	readonly top: string;
}

const DEP_FIELDS = [
	'dependencies',
	'devDependencies',
	'peerDependencies',
	'optionalDependencies'
] as const;

/** Where `imp`, an import of the file `importer`, goes. */
export function resolve_import(
	tree: ResolveTree,
	importer: string,
	imp: Import,
	settings: ResolveSettings
): Target {
	const conditions = new Set([imp.kind, 'node', 'module-sync', 'default', ...settings.conditions]);
	let spec = imp.specifier;
	const aliased = alias_target(spec, settings.alias);
	if (aliased !== null) {
		if (aliased.startsWith('/')) {
			const p = from_top(settings.top, aliased);
			if (p === null) return blind_outside(spec);
			return relative_file(tree, posix.dirname(importer), relative_to(importer, p), imp);
		}
		spec = aliased;
	}
	if (spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..')
		return relative_file(tree, posix.dirname(importer), spec, imp);
	if (spec.startsWith('/')) {
		const p = from_top(settings.top, spec);
		if (p === null) return blind_outside(spec);
		return relative_file(tree, posix.dirname(importer), relative_to(importer, p), imp);
	}
	if (spec.startsWith('node:') || isBuiltin(spec)) return { kind: 'builtin' };
	if (/^[a-z][a-z0-9+.-]*:/i.test(spec))
		return { kind: 'blind', why: `${JSON.stringify(spec)} is a URL or a bundler's virtual module` };
	if (spec.startsWith('#')) return package_imports(tree, importer, spec, conditions, imp, settings);
	return bare(tree, importer, spec, conditions);
}

function blind_outside(spec: string): Target {
	return { kind: 'blind', why: `${JSON.stringify(spec)} resolves outside the repository` };
}

/** `abs` (an absolute path) from the repository top, or null when it is outside it. */
function from_top(top: string, abs: string): string | null {
	const rel = posix.relative(top.split('\\').join('/'), abs);
	if (rel.startsWith('..') || posix.isAbsolute(rel)) return null;
	return rel;
}

/** A relative specifier from `importer` to the path `p`. */
function relative_to(importer: string, p: string): string {
	let rel = posix.relative(posix.dirname(importer), p);
	if (!rel.startsWith('../')) rel = rel === '' ? '.' : `./${rel}`;
	return rel;
}

/** `p` as a path from the top, or null when it climbs out of it. */
function normal(p: string): string | null {
	const n = posix.normalize(p);
	if (n === '..' || n.startsWith('../')) return null;
	return n === '.' ? '' : n.replace(/\/$/, '');
}

/** A relative import `spec` from directory `dir`. */
function relative_file(tree: ResolveTree, dir: string, spec: string, imp: Import): Target {
	const q = spec.search(/[?#]/);
	const plain = q === -1 ? spec : spec.slice(0, q);
	const exact = normal(posix.join(dir, plain));
	if (exact === null) return blind_outside(spec);
	const found = imp.kind === 'require' ? cjs_file(tree, exact) : esm_file(tree, dir, plain, exact);
	if (found !== null) return { kind: 'file', path: found };
	return { kind: 'blind', why: `${JSON.stringify(imp.specifier)} names no file in this commit` };
}

/** An `import`: the file, then the loader's source candidates (loader/resolve.ts). */
function esm_file(tree: ResolveTree, dir: string, plain: string, exact: string): string | null {
	if (tree.has(exact)) return exact;
	// loader/resolve.ts, from a source file outside node_modules
	for (const t of source_candidates(plain, `file:///repo/${dir}/x.ts`)) {
		const p = normal(posix.join(dir, t));
		if (p !== null && tree.has(p)) return p;
	}
	return null;
}

const CJS_EXTENSIONS = ['.js', '.json', '.node'] as const;

/**
 * A `require` of the path `p`: Node's CommonJS LOAD_AS_FILE, then LOAD_AS_DIRECTORY (its
 * package.json `main`, then `index`). Nothing else: the loader's fallback never runs for it.
 */
function cjs_file(tree: ResolveTree, p: string): string | null {
	const file = (f: string): string | null => {
		if (f !== '' && tree.has(f)) return f;
		for (const e of CJS_EXTENSIONS) if (tree.has(f + e)) return f + e;
		return null;
	};
	const index = (d: string): string | null => {
		for (const e of CJS_EXTENSIONS) {
			const f = d === '' ? `index${e}` : `${d}/index${e}`;
			if (tree.has(f)) return f;
		}
		return null;
	};
	const hit = file(p);
	if (hit !== null) return hit;
	const m = tree.manifest(p);
	if (m !== null && typeof m.main === 'string') {
		const main = normal(posix.join(p, m.main));
		if (main !== null) {
			const r = file(main) ?? index(main);
			if (r !== null) return r;
		}
	}
	return index(p);
}

/** `#name`: the nearest package.json's `imports`. */
function package_imports(
	tree: ResolveTree,
	importer: string,
	spec: string,
	conditions: ReadonlySet<string>,
	imp: Import,
	settings: ResolveSettings
): Target {
	const dir = tree.package_dir(posix.dirname(importer));
	const m = dir === null ? null : tree.manifest(dir);
	const target = m ? map_target(m.imports, spec, conditions, false) : undefined;
	if (target === undefined || target === null)
		return {
			kind: 'blind',
			why: `${JSON.stringify(spec)} is in no package.json imports field`
		};
	if (target.startsWith('./')) {
		const p = normal(posix.join(dir!, target));
		if (p === null) return blind_outside(spec);
		return tree.has(p)
			? { kind: 'file', path: p }
			: { kind: 'blind', why: `${JSON.stringify(spec)} names no file in this commit` };
	}
	return resolve_import(tree, importer, { ...imp, specifier: target }, { ...settings, alias: {} });
}

/** A package: its own name, a workspace package, or one from the registry. */
function bare(
	tree: ResolveTree,
	importer: string,
	spec: string,
	conditions: ReadonlySet<string>
): Target {
	const parts = spec.split('/');
	const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
	const sub = '.' + spec.slice(name.length);
	const own = tree.package_dir(posix.dirname(importer));
	if (own !== null) {
		const m = tree.manifest(own);
		if (m?.name === name && m.exports !== undefined)
			return package_entry(tree, own, name, m, sub, conditions);
	}
	const dir = tree.workspace.get(name);
	if (dir !== undefined) {
		const m = tree.manifest(dir);
		if (m !== null) return package_entry(tree, dir, name, m, sub, conditions);
	}
	const declared = declarer(tree, importer, name);
	if (declared !== null) return { kind: 'external', name, declared };
	return {
		kind: 'blind',
		why: `package ${name} is declared in no package.json at or above this file`
	};
}

/**
 * The directory of the package.json that declares the package `name` for `importer`: the
 * nearest at or above the importer's own package.json whose dependency fields name it; null
 * when none does. The manifest rule (affected/index.ts) asks the same question.
 */
export function declarer(tree: ResolveTree, importer: string, name: string): string | null {
	let at = tree.package_dir(posix.dirname(importer));
	while (at !== null) {
		const m = tree.manifest(at);
		if (m !== null && DEP_FIELDS.some((f) => is_record(m[f]) && Object.hasOwn(m[f], name)))
			return at;
		at = at === '' ? null : tree.package_dir(parent_dir(at));
	}
	return null;
}

function parent_dir(dir: string): string {
	const d = posix.dirname(dir);
	return d === '.' ? '' : d;
}

/** A workspace package's file for `sub` (`.` or `./x`). */
function package_entry(
	tree: ResolveTree,
	dir: string,
	name: string,
	m: Manifest,
	sub: string,
	conditions: ReadonlySet<string>
): Target {
	let target: string | null | undefined;
	if (m.exports !== undefined) {
		target = map_target(m.exports, sub, conditions, true);
		if (target === undefined || target === null)
			return {
				kind: 'blind',
				why: `${JSON.stringify(name + sub.slice(1))} is not exported by ${name}`
			};
		const p = normal(posix.join(dir, target));
		if (p !== null && tree.has(p)) return { kind: 'file', path: p };
	} else if (sub === '.') {
		// Node's legacy main lookup, for an import and a require alike
		const tries =
			typeof m.main === 'string'
				? ['', '.js', '.json', '.node', '/index.js', '/index.json', '/index.node'].map(
						(e) => m.main + e
					)
				: [];
		tries.push('index.js', 'index.json', 'index.node');
		for (const t of tries) {
			const p = normal(posix.join(dir, t));
			if (p !== null && tree.has(p)) return { kind: 'file', path: p };
		}
	} else {
		const p = normal(posix.join(dir, sub));
		if (p !== null) {
			const r = cjs_file(tree, p);
			if (r !== null) return { kind: 'file', path: r };
		}
	}
	return { kind: 'package', dir, name };
}

/**
 * Node's PACKAGE_EXPORTS_RESOLVE and PACKAGE_IMPORTS_RESOLVE: the target `map` gives `key`
 * under `conditions`. Undefined: no entry matches; null: the entry excludes it.
 */
export function map_target(
	map: unknown,
	key: string,
	conditions: ReadonlySet<string>,
	exports: boolean
): string | null | undefined {
	if (map === undefined || map === null) return undefined;
	let entries: Record<string, unknown>;
	if (exports && (typeof map === 'string' || Array.isArray(map) || !has_dot_keys(map)))
		entries = { '.': map };
	else if (is_record(map)) entries = map;
	else return undefined;
	if (Object.hasOwn(entries, key) && !key.includes('*'))
		return condition_target(entries[key], '', conditions);
	let best: string | null = null;
	for (const k of Object.keys(entries)) {
		const star = k.indexOf('*');
		if (star === -1 || k.indexOf('*', star + 1) !== -1) continue;
		const pre = k.slice(0, star);
		const post = k.slice(star + 1);
		if (
			key.startsWith(pre) &&
			key !== pre &&
			key.length >= k.length &&
			key.endsWith(post) &&
			(best === null || pattern_order(best, k) > 0)
		)
			best = k;
	}
	if (best === null) return undefined;
	const star = best.indexOf('*');
	const matched = key.slice(star, key.length - (best.length - star - 1));
	return condition_target(entries[best], matched, conditions);
}

/** Node's PATTERN_KEY_COMPARE: the longer prefix first, then the longer key. */
function pattern_order(a: string, b: string): number {
	const pa = a.indexOf('*');
	const pb = b.indexOf('*');
	if (pa + 1 > pb + 1) return -1;
	if (pb + 1 > pa + 1) return 1;
	if (a.length > b.length) return -1;
	if (b.length > a.length) return 1;
	return 0;
}

function has_dot_keys(map: unknown): boolean {
	return is_record(map) && Object.keys(map).some((k) => k.startsWith('.'));
}

function condition_target(
	target: unknown,
	matched: string,
	conditions: ReadonlySet<string>
): string | null | undefined {
	if (typeof target === 'string') return target.split('*').join(matched);
	if (Array.isArray(target)) {
		let last: null | undefined = undefined;
		for (const t of target) {
			const r = condition_target(t, matched, conditions);
			if (typeof r === 'string') return r;
			if (r === null) last = null;
		}
		return last;
	}
	if (is_record(target)) {
		for (const [k, v] of Object.entries(target)) {
			if (!conditions.has(k)) continue;
			const r = condition_target(v, matched, conditions);
			if (r !== undefined) return r;
		}
		return undefined;
	}
	if (target === null) return null;
	return undefined;
}

function is_record(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === 'object' && !Array.isArray(v);
}
