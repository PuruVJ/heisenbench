import { pathToFileURL } from 'node:url';
import { own_file } from '../own.ts';
import {
	CONDITIONS_ENV,
	has_internal_env,
	with_internal_env,
	type EncodedBuild
} from './internal-env.ts';

/*
 * How `--conditions` reaches the processes Heisenbench starts, without the code under test seeing
 * it. The conditions travel in HEISENBENCH_CONDITIONS (with the alias and `--svelte`, internal-env.ts);
 * the loader that applies them (loader/conditions.ts) is put first in a child's NODE_OPTIONS by
 * `with_conditions`, takes those variables out of `process.env`, and takes itself out of that
 * process's NODE_OPTIONS as it loads. Code that reads NODE_OPTIONS (a package checking
 * `NODE_OPTIONS?.includes(...)`) or walks `process.env` then reads what the user set, whatever
 * path Heisenbench is installed at. No side effects here: any process may import this.
 */

export { CONDITIONS_ENV };

/** `svelte, browser` -> ['svelte', 'browser']. */
export function parse_conditions(list: string | undefined): string[] {
	if (list === undefined) return [];
	return [
		...new Set(
			list
				.split(',')
				.map((c) => c.trim())
				.filter(Boolean)
		)
	];
}

/**
 * The loader as a Node flag. A file URL: NODE_OPTIONS splits on spaces, and a URL has none, so
 * the flag works wherever Heisenbench is installed.
 */
export function conditions_flag(): string {
	return `--import=${pathToFileURL(own_file('loader/conditions')).href}`;
}

/** NODE_OPTIONS without the loader: what the user set. */
export function without_loader(options: string): string {
	const flag = conditions_flag();
	return options
		.split(/\s+/)
		.filter((part) => part !== '' && part !== flag)
		.join(' ');
}

/** Whether NODE_OPTIONS names the loader. */
export function names_loader(options: string | undefined): boolean {
	return options !== undefined && options.split(/\s+/).includes(conditions_flag());
}

/**
 * The environment for a process Heisenbench starts: `env` with this process's own variables and
 * `build` as its build settings (internal-env.ts with_internal_env; the caller always says which
 * build, null for none), and when it has any, the loader first in its NODE_OPTIONS, before the
 * user's preloads (their imports get the conditions and the alias too, and none of them sees the
 * variables).
 */
export function with_conditions(
	env: NodeJS.ProcessEnv,
	build: EncodedBuild | null,
	inherit = true
): NodeJS.ProcessEnv {
	const all = with_internal_env(env, build, inherit);
	if (!has_internal_env(all)) return all;
	const options = without_loader(all.NODE_OPTIONS ?? '');
	return { ...all, NODE_OPTIONS: `${conditions_flag()} ${options}`.trim() };
}
