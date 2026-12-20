import { dirname, isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve_source } from './resolve.ts';

/*
 * The config's `alias`: import specifiers the code under test resolves to other ones, as its
 * bundler does (`@/x` -> `./src/x`). A key matches the specifier itself and anything below it
 * (`@` matches `@` and `@/x`, never `@scope/pkg`); a key ending in `/` matches what starts with
 * it. The longest key wins. A path target resolves like a relative import of the importing file
 * (so `@/x` finds `src/x.ts`, as loader/resolve.ts does for `./x`); a package target resolves as
 * that package.
 *
 * The CLI puts the map in HEISENBENCH_ALIAS (internal-env.ts), with path targets absolute, and the resolve loader
 * (loader/conditions.ts) applies it, in the CLI and in every process it starts. Heisenbench's own
 * imports are never aliased. No side effects here: the cache key reads this module too.
 */

export { ALIAS_ENV } from './internal-env.ts';

export type AliasMap = Readonly<Record<string, string>>;

/** The map in HEISENBENCH_ALIAS (empty when unset). */
export function parse_alias(json: string | undefined): AliasMap {
	if (json === undefined || json === '') return {};
	const v = JSON.parse(json) as unknown;
	if (v === null || typeof v !== 'object' || Array.isArray(v))
		throw new Error('heisenbench: HEISENBENCH_ALIAS is not an object');
	return v as AliasMap;
}

/** What `specifier` becomes under `alias`, or null when no key matches. */
export function alias_target(specifier: string, alias: AliasMap): string | null {
	let best: string | null = null;
	for (const key of Object.keys(alias)) {
		const hit = key.endsWith('/')
			? specifier.startsWith(key)
			: specifier === key || specifier.startsWith(key + '/');
		if (hit && (best === null || key.length > best.length)) best = key;
	}
	if (best === null) return null;
	const value = alias[best]!;
	const rest = specifier.slice(best.length);
	return best.endsWith('/') && rest !== '' && !value.endsWith('/')
		? `${value}/${rest}`
		: value + rest;
}

interface Resolved {
	url: string;
	format?: string | null;
	shortCircuit?: boolean;
}

/**
 * Resolve `target` (alias_target's result) for an import in `parent`: a path as a relative import
 * of the parent (source files found the way loader/resolve.ts finds them), a package as itself.
 */
export function resolve_alias<C extends { parentURL?: string }>(
	target: string,
	context: C,
	next: (specifier: string, context?: C) => Resolved
): Resolved {
	if (!isAbsolute(target)) return next(target, context);
	const parent = context.parentURL;
	if (parent === undefined || !parent.startsWith('file:'))
		return next(pathToFileURL(target).href, context);
	let rel = relative(dirname(fileURLToPath(parent)), target)
		.split(sep)
		.join('/');
	if (!rel.startsWith('../')) rel = rel === '' ? '.' : `./${rel}`;
	if (target.endsWith('/') && !rel.endsWith('/')) rel += '/';
	return resolve_source(rel, context, next);
}
