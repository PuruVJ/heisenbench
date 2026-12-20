import MagicString from 'magic-string';
import { resolve } from 'node:path';
import { parseSync } from 'oxc-parser';
import remapping from '@jridgewell/remapping';
import type { SourceMapInput } from '@jridgewell/trace-mapping';
import { find_config, type EnvValue, type FoundConfig, type ImportMetaEnv } from '../config.ts';
import { BUILD_ENV, encode_build, internal_env, set_internal_env } from '../loader/internal-env.ts';
import { define_edits, define_roots } from './define.ts';

/*
 * `import.meta.env`, the way Vite gives it to code it builds. Vite replaces it statically (its
 * define): `import.meta.env.DEV` becomes `false`, and `if (import.meta.env.DEV) {...}` is dead code
 * the minifier removes from the shipped bundle. Node has no `import.meta.env`, so the same line
 * throws in a bench. Every build Heisenbench loads code with (counted, plain, the engine's,
 * the recorder's) rewrites it the same way, before anything else sees the code:
 *
 *   import.meta.env.DEV       the value as a literal (`false`), or `undefined` for a key the env
 *                             does not have (Vite's `import.meta.env.*`); a literal costs nothing
 *   import.meta.env           anywhere else (`const { DEV } = import.meta.env`, a computed key,
 *                             an assignment target): the whole env as an object literal, as Vite 8
 *                             writes it
 *
 * A literal shorter than what it replaces is padded with spaces, so no line or column moves; a
 * longer one (the object, a long string) comes with a source map, chained to the one the code
 * already had. Code without `import.meta.env` comes back as it was, byte for byte.
 *
 * Dependencies are rewritten too: a production build (`vite build`) defines every module it
 * bundles, node_modules included. Heisenbench's own files never read it.
 *
 * The env models a production client build. A project changes it in its heisenbench.config.ts
 * (src/config.ts), merged over the default. One config per run: the run's (config.ts
 * find_config), the same for every file and in every process the run starts:
 *
 *   export default defineConfig({ importMetaEnv: { SSR: true, VITE_API: '/api' } });
 *
 * The same config's `define` (define.ts) is applied in the same pass: global names and dotted
 * names replaced by literals, with the same padding and maps. With no `define`, nothing changes.
 */

/** The config key a package sets its env with. */
export const ENV_KEY = 'importMetaEnv';

export type { EnvValue, ImportMetaEnv };

/** `vite build` for the browser. */
export const DEFAULT_ENV: ImportMetaEnv = Object.freeze({
	BASE_URL: '/',
	DEV: false,
	MODE: 'production',
	PROD: true,
	SSR: false
});

/** How the run's code is built. */
export interface BuildSettings {
	env: ImportMetaEnv;
	define: Readonly<Record<string, EnvValue>>;
}

/** The build settings a config gives (the defaults with none). */
export function build_of(
	config: Pick<FoundConfig, 'importMetaEnv' | 'define'> | null
): BuildSettings {
	return Object.freeze({
		env: Object.freeze({ ...DEFAULT_ENV, ...config?.importMetaEnv }),
		define: Object.freeze({ ...config?.define })
	});
}

let parsed: { json: string; build: BuildSettings } | null = null;
/** The no-root fallback: the config of each directory this process has run the transform in. */
const by_cwd = new Map<string, BuildSettings>();

function from_json(json: string): BuildSettings {
	if (parsed?.json !== json) {
		const v = JSON.parse(json) as { env: ImportMetaEnv; define: Record<string, EnvValue> };
		parsed = { json, build: build_of({ importMetaEnv: v.env, define: v.define }) };
	}
	return parsed.build;
}

/*
 * Build settings never live in one process-wide value that roots take turns setting. There are
 * two kinds:
 *
 *   - the command's: the CLI sets them once, from its run's config, before any code loads
 *     (set_build); a process Heisenbench started gets them in its environment (HEISENBENCH_BUILD).
 *     They are fixed for the life of the process, and they win over any root.
 *   - a root's (build_for): an entry that takes a root (runBenches, measureLayers, engineHealth,
 *     blameRegressions, ...) reads them once, when it starts, and hands that value to every
 *     process it starts (proc.ts run_process `build`) and to every loader it registers. Two
 *     entries on two roots at once, in one process, each keep their own.
 *
 * Only a call that has no root at all (`heisenbench/transform`: define_env, define_commonjs with
 * no settings given) uses a default (settings()): the command's, else the config of the
 * directory the process is in at the call.
 */

/** The command's build settings (set_build, or HEISENBENCH_BUILD from the process that started this one), or null. */
export function command_build(): BuildSettings | null {
	const json = internal_env(BUILD_ENV);
	return json === undefined ? null : from_json(json);
}

/**
 * The build settings of a call with no root: the command's, else the config at or above the
 * directory this process is in (`process.cwd()` at the call), else the defaults.
 */
function settings(): BuildSettings {
	const own = command_build();
	if (own !== null) return own;
	const cwd = process.cwd();
	let b = by_cwd.get(cwd);
	if (b === undefined) by_cwd.set(cwd, (b = build_of(find_config(cwd))));
	return b;
}

/**
 * The run's config (null: none) sets how every file is built, in this process and every process
 * it starts. The CLI calls it once, before any code loads.
 */
export function set_build(config: FoundConfig | null): void {
	set_internal_env(BUILD_ENV, encode_build(build_of(config)));
}

/**
 * The build settings of work on `root`: the command's when it set them, else the config at or
 * above `root`, wherever this process runs. Changes nothing: an entry reads it once and passes
 * the value on (to run_process, to the loader it registers).
 */
export function build_for(root: string): BuildSettings {
	return command_build() ?? build_of(find_config(resolve(root)));
}

/**
 * The env `import.meta.env` reads in a call with no root (`heisenbench/transform`): the
 * command's, else that of the config at or above the directory this process is in, else the
 * default. `filename` does not change it (one config per run).
 */
export function env_for(_filename?: string): ImportMetaEnv {
	return settings().env;
}

/** The `define` of a call with no root, found as {@link env_for} finds its env (empty when the config sets none). */
export function define_for(_filename?: string): Readonly<Record<string, EnvValue>> {
	return settings().define;
}

interface Node {
	type: string;
	start: number;
	end: number;
	[key: string]: unknown;
}

const MAY_READ = /import\.meta\??\.env/;

/** `import.meta.env` (or `import.meta?.env`). */
function is_env(n: Node): boolean {
	if (n.type !== 'MemberExpression' || n.computed) return false;
	const o = n.object as Node;
	const p = n.property as Node;
	return (
		o.type === 'MetaProperty' &&
		(o.meta as Node & { name: string }).name === 'import' &&
		(o.property as Node & { name: string }).name === 'meta' &&
		(p as Node & { name?: string }).name === 'env'
	);
}

/** The key `parent` reads off `env` (`.DEV`, `['DEV']`), or null. */
function key_read(parent: Node | null, env: Node): string | null {
	if (parent === null || parent.type !== 'MemberExpression' || parent.object !== env) return null;
	const p = parent.property as Node & { name?: string; value?: unknown };
	if (!parent.computed) return p.type === 'Identifier' ? (p.name ?? null) : null;
	return p.type === 'Literal' && typeof p.value === 'string' ? p.value : null;
}

/** Whether `n[key]` is written, not read: an assignment, `++`, `delete`, a destructuring target. */
function writes(n: Node, key: string, written: boolean): boolean {
	switch (n.type) {
		case 'AssignmentExpression':
		case 'ForInStatement':
		case 'ForOfStatement':
		case 'AssignmentPattern':
			return key === 'left';
		case 'UpdateExpression':
		case 'RestElement':
			return key === 'argument';
		case 'UnaryExpression':
			return key === 'argument' && n.operator === 'delete';
		case 'ArrayPattern':
			return key === 'elements';
		case 'ObjectPattern':
			return key === 'properties';
		case 'Property':
			// a property of an object pattern: its value is the target
			return written && key === 'value';
		default:
			return false;
	}
}

function literal(v: EnvValue | undefined): string {
	if (v === undefined) return 'undefined';
	return typeof v === 'number' ? `(${JSON.stringify(v)})` : JSON.stringify(v);
}

function object_literal(env: ImportMetaEnv): string {
	const keys = Object.keys(env).sort();
	return `({${keys.map((k) => `${JSON.stringify(k)}:${JSON.stringify(env[k])}`).join(',')}})`;
}

/**
 * JavaScript `code` (TypeScript already stripped or compiled, Svelte already compiled) with
 * `import.meta.env` replaced by `env` and the reads `define` names by its literals, and the map
 * from it back to the source: `map` (the map `code` already has, or null) chained with the
 * rewrite's own when a replacement changed a length. Unchanged, the same `code` and `map` come back.
 *
 * `commonjs`: the code is a CommonJS module. It has no `import.meta`, and `define` applies to it
 * as it does to an ES module (a bundler defines every module it bundles). Code whose format the
 * caller does not know is read as an ES module, and as CommonJS when it does not parse as one.
 */
export function define_env(
	code: string,
	filename: string,
	map: SourceMapInput | null = null,
	env: ImportMetaEnv = env_for(filename),
	define: Readonly<Record<string, EnvValue>> = define_for(filename),
	commonjs = false
): { code: string; map: SourceMapInput | null } {
	const reads_define = [...define_roots(define)].some((r) => code.includes(r));
	let reads_env = !commonjs && MAY_READ.test(code);
	if (!reads_env && !reads_define) return { code, map };
	let parsed = parseSync(filename, code, {
		sourceType: commonjs ? 'commonjs' : 'module',
		lang: 'js'
	});
	if (parsed.errors.length > 0 && !commonjs && reads_define) {
		// CommonJS (`return` at the top, `with`, an octal literal): no `import.meta` in it
		parsed = parseSync(filename, code, { sourceType: 'commonjs', lang: 'js' });
		reads_env = false;
	}
	if (parsed.errors.length > 0) return { code, map };
	const edits: Array<[number, number, string]> = [];
	// `parent_written`: the parent is itself a write target (`import.meta.env.X = 1`)
	const walk = (
		v: unknown,
		parent: Node | null,
		parent_written: boolean,
		written: boolean
	): void => {
		if (Array.isArray(v)) {
			for (const x of v) walk(x, parent, parent_written, written);
			return;
		}
		if (v === null || typeof v !== 'object') return;
		const n = v as Node;
		if (is_env(n)) {
			// `import.meta.env = x` is the code's own business
			if (written) return;
			const key = key_read(parent, n);
			if (key !== null && !parent_written)
				edits.push([parent!.start, parent!.end, literal(env[key])]);
			else edits.push([n.start, n.end, object_literal(env)]);
			return;
		}
		for (const k in n) {
			if (k === 'parent') continue;
			const child = n[k];
			if (child !== null && typeof child === 'object')
				walk(child, n, written, writes(n, k, written));
		}
	};
	if (reads_env) walk(parsed.program, null, false, false);
	// a define read is never inside an `import.meta.env` one: those hold no names but import.meta
	if (reads_define)
		edits.push(
			...define_edits(parsed.program as unknown as Parameters<typeof define_edits>[0], define)
		);
	if (edits.length === 0) return { code, map };
	const s = new MagicString(code);
	let moved = false;
	for (const [a, b, text] of edits) {
		const was = code.slice(a, b);
		if (text.length <= was.length && !was.includes('\n')) {
			s.overwrite(a, b, text + ' '.repeat(was.length - text.length));
		} else {
			s.overwrite(a, b, text + '\n'.repeat(was.split('\n').length - 1));
			moved = true;
		}
	}
	const out = s.toString();
	if (!moved) return { code: out, map };
	const own = JSON.parse(
		s.generateMap({ hires: true, source: filename, includeContent: false }).toString()
	) as SourceMapInput;
	if (map === null) return { code: out, map: own };
	const chained = remapping([own, map] as Parameters<typeof remapping>[0], () => null);
	return { code: out, map: chained as unknown as SourceMapInput };
}

/** {@link define_env} for a CommonJS module: `define` only (it has no `import.meta`). */
export function define_commonjs(
	code: string,
	filename: string,
	map: SourceMapInput | null = null
): { code: string; map: SourceMapInput | null } {
	return define_env(code, filename, map, env_for(filename), define_for(filename), true);
}
