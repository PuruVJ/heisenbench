import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { OWN_DIR } from '../own.ts';
import {
	CONDITIONS_ENV,
	names_loader,
	parse_conditions,
	without_loader
} from './conditions-env.ts';
import { ALIAS_ENV, alias_target, parse_alias, resolve_alias } from './alias.ts';
import type { AliasMap } from './alias.ts';
import { internal_env, take_internal_env } from './internal-env.ts';

/*
 * `--conditions svelte,browser`: the export conditions a bundler resolves packages with, for the
 * code under test. Vite with vite-plugin-svelte resolves with `svelte`, a browser bundle with
 * `browser`; Node with neither, so a package's `exports` hand a bench another build than the app
 * gets (a Svelte library's `lib/node` instead of the `lib/browser` that SvelteKit renders).
 *
 * `node --conditions` would apply them to Heisenbench's own imports as well, and those must stay
 * Node's: its parser has a `browser` build that does not run in Node. So the conditions are added
 * here, to every import except the ones Heisenbench's own files make, and the ones the packages
 * those load make in turn (a dependency of Heisenbench's is its own too). A package both load is
 * Heisenbench's when Heisenbench loaded it first.
 *
 * The CLI sets HEISENBENCH_CONDITIONS and imports this module; every process it starts gets this
 * module as its first preload (conditions-env.ts `with_conditions`), and here it leaves that
 * process's NODE_OPTIONS again: the code under test never reads the engine's own flags.
 *
 * The config's `alias` (alias.ts) travels the same way, in HEISENBENCH_ALIAS, and is applied here
 * to the same imports: never to Heisenbench's own.
 */

export { CONDITIONS_ENV, parse_conditions } from './conditions-env.ts';

const REGISTERED = Symbol.for('heisenbench.resolve.conditions');
const ALIAS_REGISTERED = Symbol.for('heisenbench.resolve.alias');

/** Packages Heisenbench's own code loaded first: theirs, too (both hooks add to it). */
const own = new Set<string>();

/** Note `url` as Heisenbench's own when an import of its own code resolved to a package. */
function note_own(parent_is_own: boolean, url: string): void {
	if (parent_is_own && url.startsWith('file:') && url.includes('/node_modules/'))
		own.add(strip_query(url));
}

/**
 * The conditions an import resolves with: `conditions` added to Node's, unless the importer is
 * one of Heisenbench's own modules or a module only they loaded (`own`, which grows as they load).
 */
export function conditions_for(
	parent: string | undefined,
	node: readonly string[],
	conditions: readonly string[],
	own: ReadonlySet<string>
): readonly string[] {
	if (is_own(parent, own)) return node;
	return [...node, ...conditions.filter((c) => !node.includes(c))];
}

function is_own(parent: string | undefined, own: ReadonlySet<string>): boolean {
	// the entry point (Heisenbench's CLI or a script of the user's) and non-file importers
	if (parent === undefined || !parent.startsWith('file:')) return true;
	if (own.has(strip_query(parent))) return true;
	return fileURLToPath(strip_query(parent)).startsWith(OWN_DIR);
}

function strip_query(url: string): string {
	const q = url.search(/[?#]/);
	return q === -1 ? url : url.slice(0, q);
}

/** Resolve every import of the code under test with `conditions` too, in this thread, once. */
export function register_conditions(conditions: readonly string[]): void {
	const g = globalThis as unknown as Record<symbol, boolean | undefined>;
	if (conditions.length === 0 || g[REGISTERED]) return;
	g[REGISTERED] = true;
	registerHooks({
		resolve(specifier, context, next) {
			const node = context.conditions ?? [];
			const with_ = conditions_for(context.parentURL, node, conditions, own);
			const r = next(specifier, with_ === node ? context : { ...context, conditions: [...with_] });
			// a package Heisenbench's code loads is its own too; a project file it loads (a bench
			// file, a preload) is the code under test
			note_own(with_ === node, r.url);
			return r;
		}
	});
}

/** Resolve the code under test's imports through `alias` (alias.ts), in this thread, once. */
export function register_alias(alias: AliasMap): void {
	const g = globalThis as unknown as Record<symbol, boolean | undefined>;
	if (Object.keys(alias).length === 0 || g[ALIAS_REGISTERED]) return;
	g[ALIAS_REGISTERED] = true;
	registerHooks({
		resolve(specifier, context, next) {
			const mine = is_own(context.parentURL, own);
			const target = mine ? null : alias_target(specifier, alias);
			if (target !== null) return resolve_alias(target, context, next);
			const r = next(specifier, context);
			note_own(mine, r.url);
			return r;
		}
	});
}

// Heisenbench's own variables leave `process.env` before the user's preloads and the bench files
// run (internal-env.ts): the code under test never sees them
take_internal_env();
register_conditions(parse_conditions(internal_env(CONDITIONS_ENV)));
register_alias(parse_alias(internal_env(ALIAS_ENV)));

// A preload of a process Heisenbench started: out of what the code under test reads, as if never set.
if (names_loader(process.env.NODE_OPTIONS)) {
	const options = without_loader(process.env.NODE_OPTIONS!);
	if (options === '') delete process.env.NODE_OPTIONS;
	else process.env.NODE_OPTIONS = options;
}
