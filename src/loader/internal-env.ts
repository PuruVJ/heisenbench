/*
 * Environment variables Heisenbench sets for itself: how `--conditions`, the config's `alias`,
 * `--svelte` and the build settings reach every process Heisenbench starts. The code under test must never see them (code
 * that walks `process.env` would count more steps under one setting than under another), so a
 * process takes them out of its `process.env` before any of that code loads, and keeps them here:
 *
 *   - a process Heisenbench starts gets them in its environment (with_internal_env), with the
 *     resolve loader first in its NODE_OPTIONS (conditions-env.ts); the loader takes them
 *     (take_internal_env) before the user's preloads and the bench files run;
 *   - the CLI sets them here, never in `process.env`.
 *
 * Kept on `globalThis`, so every copy of this module in a process reads the same values. No side
 * effects here: any process may import this.
 */

/** `--conditions` (and the config's `conditions`): the export conditions the code under test resolves with. */
export const CONDITIONS_ENV = 'HEISENBENCH_CONDITIONS';
/** The config's `alias`, as JSON. */
export const ALIAS_ENV = 'HEISENBENCH_ALIAS';
/** `--svelte`: the output `.svelte` files compile to. */
export const SVELTE_ENV = 'HEISENBENCH_SVELTE';

/** How the run's code is built (the config's `importMetaEnv` and `define`, transform/env.ts), as JSON. */
export const BUILD_ENV = 'HEISENBENCH_BUILD';

/** Every variable Heisenbench keeps for itself. */
export const INTERNAL_ENV: readonly string[] = [CONDITIONS_ENV, ALIAS_ENV, SVELTE_ENV, BUILD_ENV];

const STORE = Symbol.for('heisenbench.internal-env');

function store(): Map<string, string> {
	const g = globalThis as unknown as Record<symbol, Map<string, string> | undefined>;
	return (g[STORE] ??= new Map());
}

/** Move Heisenbench's variables out of `process.env`, into this process's own keeping. */
export function take_internal_env(): void {
	const s = store();
	for (const name of INTERNAL_ENV) {
		const v = process.env[name];
		if (v === undefined) continue;
		s.set(name, v);
		delete process.env[name];
	}
}

/** One of Heisenbench's variables in this process (taken from `process.env` if it is still there). */
export function internal_env(name: string): string | undefined {
	take_internal_env();
	return store().get(name);
}

/** Set (or, with undefined, clear) one of Heisenbench's variables for this process and those it starts. */
export function set_internal_env(name: string, value: string | undefined): void {
	take_internal_env();
	if (value === undefined) store().delete(name);
	else store().set(name, value);
}

/** Build settings as they travel in HEISENBENCH_BUILD (transform/env.ts BuildSettings). */
export interface EncodedBuild {
	env: Readonly<Record<string, unknown>>;
	define: Readonly<Record<string, unknown>>;
}

/** The value of HEISENBENCH_BUILD for `build`. */
export function encode_build(build: EncodedBuild): string {
	return JSON.stringify({ env: build.env, define: build.define });
}

/**
 * The environment of a process this one starts: `env`, with this process's own `--conditions`,
 * alias and `--svelte` (the command's, fixed for the process) unless `inherit` is false, and
 * `build` as its build settings. The build settings always come from the caller, never from this
 * process: an entry passes those of its own root (transform/env.ts build_for), so two entries on
 * two roots at once each give their own children their own. With `build` null, the child gets
 * none and finds its own (from its root, or the directory it runs in).
 */
export function with_internal_env(
	env: NodeJS.ProcessEnv,
	build: EncodedBuild | null,
	inherit = true
): NodeJS.ProcessEnv {
	take_internal_env();
	const own = inherit ? [...store()].filter(([name]) => name !== BUILD_ENV) : [];
	const out: NodeJS.ProcessEnv = { ...env, ...Object.fromEntries(own) };
	if (build !== null) out[BUILD_ENV] = encode_build(build);
	else delete out[BUILD_ENV];
	return out;
}

/** Whether `env` holds one of Heisenbench's variables. */
export function has_internal_env(env: NodeJS.ProcessEnv): boolean {
	return INTERNAL_ENV.some((name) => env[name] !== undefined && env[name] !== '');
}
