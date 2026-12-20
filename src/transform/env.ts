import MagicString from 'magic-string';
import { resolve } from 'node:path';
import { parseSync } from 'oxc-parser';
import remapping from '@jridgewell/remapping';
import type { SourceMapInput } from '@jridgewell/trace-mapping';
import { find_config, type EnvValue, type FoundConfig, type ImportMetaEnv } from '../config.ts';
import { BUILD_ENV, internal_env, set_internal_env } from '../loader/internal-env.ts';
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

/*
 * Who set this process's build settings. A command (the CLI, set_build) or the process that
 * started this one (HEISENBENCH_BUILD in its environment) sets them for the whole process: no
 * root changes them. Without either, an entry that takes a root (runBenches, measureLayers,
 * registerHeisenbench, engineHealth, ...) sets them from the config of that root (build_root), and
 * the processes it starts get the same through HEISENBENCH_BUILD. Kept on `globalThis`, like the
 * variables themselves (internal-env.ts), so every copy of this module reads the same.
 */
const ROOT_SET = Symbol.for('heisenbench.build-root');

function root_set(): string | undefined {
	return (globalThis as unknown as Record<symbol, string | undefined>)[ROOT_SET];
}

function mark_root(root: string | undefined): void {
	(globalThis as unknown as Record<symbol, string | undefined>)[ROOT_SET] = root;
}

let parsed: { json: string; build: BuildSettings } | null = null;
let fallback: BuildSettings | null = null;

function from_json(json: string): BuildSettings {
	if (parsed?.json !== json) {
		const v = JSON.parse(json) as { env: ImportMetaEnv; define: Record<string, EnvValue> };
		parsed = { json, build: build_of({ importMetaEnv: v.env, define: v.define }) };
	}
	return parsed.build;
}

/**
 * This process's build settings: the ones its command, the process that started it, or an entry
 * given a root set (HEISENBENCH_BUILD); else, for code that calls the transform with no root at
 * all, the config of the directory this process runs in.
 */
function settings(): BuildSettings {
	const json = internal_env(BUILD_ENV);
	if (json !== undefined) return from_json(json);
	return (fallback ??= build_of(find_config(process.cwd())));
}

/**
 * The run's config (null: none) sets how every file is built, in this process and every process
 * it starts (through HEISENBENCH_BUILD, internal-env.ts). The CLI calls it once, before any code loads.
 */
export function set_build(config: FoundConfig | null): void {
	const build = build_of(config);
	mark_root(undefined);
	set_internal_env(BUILD_ENV, JSON.stringify({ env: build.env, define: build.define }));
}

/**
 * Work on `root` without a command (runBenches, measureLayers, registerHeisenbench, a layer
 * child given a job's root): the config at or above `root` sets the build, in this process and
 * every process it starts, wherever this process runs. A command's settings, or those of the
 * process that started this one, are kept. A process that works on several roots without a
 * command builds with the config of the root it was last given; a loader keeps the settings of
 * its own root (build_for).
 */
export function build_root(root: string): void {
	const owner = root_set();
	if (internal_env(BUILD_ENV) !== undefined && owner === undefined) return;
	const abs = resolve(root);
	const build = build_of(find_config(abs));
	set_internal_env(BUILD_ENV, JSON.stringify({ env: build.env, define: build.define }));
	mark_root(abs);
}

/**
 * The build settings of work on `root`: build_root's, without changing this process's. A loader
 * holds them, so the modules it loads are built with its root's config whatever runs after it.
 */
export function build_for(root: string): BuildSettings {
	const json = internal_env(BUILD_ENV);
	if (json !== undefined && root_set() === undefined) return from_json(json);
	return build_of(find_config(resolve(root)));
}

/** The env the run's `import.meta.env` reads (one per run: `filename` does not change it). */
export function env_for(_filename?: string): ImportMetaEnv {
	return settings().env;
}

/** The `define` the run's code is built with (empty when its config sets none; one per run). */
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
