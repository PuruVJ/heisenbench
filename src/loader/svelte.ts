import { SVELTE_ENV, internal_env } from './internal-env.ts';

/*
 * Which output `.svelte` files compile to: `server` (the default: `render` from `svelte/server`)
 * or `client` (`mount`, `hydrate` and updates, on a DOM the bench brings). `--svelte client` sets it
 * for a whole command: the CLI passes it to the layers it runs and keeps it in HEISENBENCH_SVELTE
 * (internal-env.ts),
 * so every process the command starts (engine health, time, real bytes, blame's recounts) compiles
 * the same way.
 */

export type SvelteOutput = 'server' | 'client';

export { SVELTE_ENV };

/** The output a loader compiles to: the one it was given, else this process's command's. */
export function svelte_output(given?: SvelteOutput): SvelteOutput {
	if (given) return given;
	return internal_env(SVELTE_ENV) === 'client' ? 'client' : 'server';
}
