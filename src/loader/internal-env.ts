/*
 * Environment variables Heisenbench sets for itself: how `--conditions`, the config's `alias`,
 * `--svelte` and the run's build settings reach every process a command starts. The code under test must never see them (code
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

/** `env` with Heisenbench's variables of this process added: the environment of a process it starts. */
export function with_internal_env(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	take_internal_env();
	const s = store();
	if (s.size === 0) return env;
	return { ...env, ...Object.fromEntries(s) };
}

/** Whether `env` holds one of Heisenbench's variables. */
export function has_internal_env(env: NodeJS.ProcessEnv): boolean {
	return INTERNAL_ENV.some((name) => env[name] !== undefined && env[name] !== '');
}
