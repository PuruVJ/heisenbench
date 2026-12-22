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
 *   - a relative import: the file itself, then the source file it names (loader/resolve.ts:
 *     `./x.js` -> `./x.ts`, `./x` -> `./x.ts` or `./x/index.ts`); a `require` also tries Node's
 *     CommonJS extensions;
 *   - `#name`: the nearest package.json's `imports`;
 *   - a package: the importer's own package by its name, then a workspace package by its name
 *     (its `exports` under the export conditions, else `main`, else `index.js`), else a package
 *     from the registry, which the nearest package.json files must declare.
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
	/** A package from the registry, by name: the lockfile and the manifests say which version. */
	| { readonly kind: 'external'; readonly name: string }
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
	if (tree.has(exact)) return { kind: 'file', path: exact };
	// loader/resolve.ts, from a source file outside node_modules
	const tries = source_candidates(plain, `file:///repo/${dir}/x.ts`);
	if (imp.kind === 'require') {
		const base = plain.endsWith('/') ? plain.slice(0, -1) : plain;
		tries.push(`${base}.js`, `${base}.json`, `${base}/index.js`, `${base}/index.json`);
	}
	for (const t of tries) {
		const p = normal(posix.join(dir, t));
		if (p !== null && tree.has(p)) return { kind: 'file', path: p };
	}
	return { kind: 'blind', why: `${JSON.stringify(imp.specifier)} names no file in this commit` };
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
	// declared by the importer's package.json or one above it
	let at: string | null = own;
	while (at !== null) {
		const m = tree.manifest(at);
		if (m !== null && DEP_FIELDS.some((f) => is_record(m[f]) && Object.hasOwn(m[f], name)))
			return { kind: 'external', name };
		at = at === '' ? null : tree.package_dir(parent_dir(at));
	}
	return {
		kind: 'blind',
		why: `package ${name} is declared in no package.json at or above this file`
	};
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
	} else if (sub === '.') target = typeof m.main === 'string' ? m.main : 'index.js';
	else target = sub;
	const p = normal(posix.join(dir, target));
	if (p !== null && tree.has(p)) return { kind: 'file', path: p };
	if (m.exports === undefined && p !== null) {
		const tries = source_candidates(
			target.startsWith('.') ? target : `./${target}`,
			`file:///repo/${dir}/x.ts`
		);
		for (const t of tries) {
			const q = normal(posix.join(dir, t));
			if (q !== null && tree.has(q)) return { kind: 'file', path: q };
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
