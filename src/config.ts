import { existsSync, globSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseSync } from 'oxc-parser';
import { define_text } from './transform/define.ts';
import { ConfigError } from './usage.ts';
import type {
	Command,
	EnvValue,
	HeisenbenchConfig,
	ImportMetaEnv,
	Limit,
	UnmeasuredExemption
} from './define-config.ts';

/*
 * A package's Heisenbench settings: `heisenbench.config.ts`, next to its package.json.
 *
 *   import { defineConfig } from 'heisenbench/config';
 *   export default defineConfig({ benches: ['bench/**\/*.bench.ts'], define: { __DEV__: false } });
 *
 * The file is read as data, never run: its default export (bare, through `defineConfig(...)`, or
 * with `satisfies` / `as`) must be an object literal of literals (`JSON.stringify(<literal>)`
 * counts as one: the literal's JSON text). So it needs nothing installed to
 * read (its `import` is never resolved), it reads the same in a sandboxed child, and a config can
 * not do work that changes what a run counts. A config that is not plain data fails out loud, and
 * so does a key it does not know, by name.
 *
 * One config per run: the nearest `heisenbench.config.ts` at or above the run's root (`--root`,
 * or the directory the command runs in), searched up no further than the git top level (or the
 * filesystem root outside git) (find_config). It gives every setting of the run:
 *
 *   how the code is built    importMetaEnv, define: the same for every file of the run, in every
 *                            process it starts (transform/env.ts)
 *   how a command runs       benches, import, alias, conditions, cache, outDir, isolate, limits:
 *                            each is the default of a flag where one exists, and the flag
 *                            replaces it (never merged)
 *
 * A config that is not valid is a usage error (the CLI exits 2), named by file and key.
 */

/** The file a package keeps its settings in, beside its package.json. */
export const CONFIG_FILE = 'heisenbench.config.ts';

export type { Command, EnvValue, HeisenbenchConfig, ImportMetaEnv, Limit, UnmeasuredExemption };
export { defineConfig as define_config } from './define-config.ts';

/** Every command, for the keys of `limits` (a Record, so a command added to the type is added here). */
const COMMANDS: Readonly<Record<Command, true>> = {
	run: true,
	diff: true,
	gate: true,
	pr: true,
	blame: true,
	upgrade: true,
	upstream: true,
	history: true,
	gc: true,
	dts: true,
	receipt: true,
	'verify-receipt': true,
	registry: true,
	health: true,
	audit: true,
	growth: true,
	contracts: true,
	search: true,
	time: true,
	weights: true,
	coverage: true,
	inventory: true,
	replay: true,
	record: true,
	unmeasured: true,
	calibrate: true,
	verify: true,
	mutate: true,
	feel: true,
	prove: true,
	affected: true
};

/** Each key, and the check that turns what the file wrote into the value. */
const CHECKS: {
	readonly [K in keyof HeisenbenchConfig]-?: (v: unknown, where: string) => HeisenbenchConfig[K];
} = {
	benches: (v, where) => strings(v, where, 'benches'),
	import: (v, where) => strings(v, where, 'import'),
	alias: (v, where) => check_alias(v, where),
	conditions: (v, where) => {
		const names = strings(v, where, 'conditions');
		for (const n of names)
			if (/[\s,]/.test(n))
				throw new ConfigError(
					`heisenbench: ${where}: conditions: ${JSON.stringify(n)} is not one name`
				);
		return names;
	},
	define: (v, where) => check_define(v, where),
	importMetaEnv: (v, where) => check_env(v, where),
	cache: (v, where) => path_string(v, where, 'cache'),
	outDir: (v, where) => path_string(v, where, 'outDir'),
	isolate: (v, where) => {
		if (v !== 'file') throw new ConfigError(`heisenbench: ${where}: isolate takes 'file'`);
		return v;
	},
	limits: (v, where) => check_limits(v, where),
	tests: (v, where) => {
		if (!is_object(v)) throw new ConfigError(`heisenbench: ${where}: tests must be an object`);
		for (const k of Object.keys(v))
			if (k !== 'command')
				throw new ConfigError(`heisenbench: ${where}: tests: unknown key ${k} (known: command)`);
		if (typeof v.command !== 'string' || v.command.trim() === '')
			throw new ConfigError(`heisenbench: ${where}: tests.command must be a command line`);
		return { command: v.command };
	},
	unmeasured: (v, where) => check_unmeasured(v, where),
	pr: (v, where) => {
		if (!is_object(v)) throw new ConfigError(`heisenbench: ${where}: pr must be an object`);
		for (const k of Object.keys(v))
			if (k !== 'install')
				throw new ConfigError(`heisenbench: ${where}: pr: unknown key ${k} (known: install)`);
		if (v.install === undefined) return {};
		if (typeof v.install !== 'string' || v.install.trim() === '')
			throw new ConfigError(`heisenbench: ${where}: pr.install must be a command line`);
		return { install: v.install };
	}
};

const KEYS: readonly string[] = Object.keys(CHECKS).sort();

/** `value` as an env (an object of strings, finite numbers, booleans and nulls), or an error. */
export function check_env(
	value: unknown,
	where: string,
	key = 'importMetaEnv'
): Record<string, EnvValue> {
	if (!is_object(value)) throw new ConfigError(`heisenbench: ${where}: ${key} must be an object`);
	const out: Record<string, EnvValue> = {};
	for (const [k, v] of Object.entries(value)) {
		const ok =
			v === null ||
			typeof v === 'string' ||
			typeof v === 'boolean' ||
			(typeof v === 'number' && Number.isFinite(v));
		if (!ok)
			throw new ConfigError(
				`heisenbench: ${where}: ${key}.${k} must be a string, number, boolean or null`
			);
		out[k] = v as EnvValue;
	}
	return out;
}

/** A name, or names joined by dots: what `define` can replace. */
const DEFINE_KEY = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;

function check_define(value: unknown, where: string): Record<string, EnvValue> {
	const out = check_env(value, where, 'define');
	for (const [k, v] of Object.entries(out)) {
		if (define_text(v) === null)
			throw new ConfigError(
				`heisenbench: ${where}: define.${k}: a string value is JavaScript code, and ${JSON.stringify(v)} is not one expression (the string "production" is '"production"' or JSON.stringify('production'))`
			);
		if (!DEFINE_KEY.test(k))
			throw new ConfigError(
				`heisenbench: ${where}: define.${k}: a key is a name or dotted names, like __DEV__ or process.env.NODE_ENV`
			);
		if (k === 'import' || k.startsWith('import.'))
			throw new ConfigError(
				`heisenbench: ${where}: define.${k}: set import.meta.env with importMetaEnv`
			);
	}
	return out;
}

function check_alias(value: unknown, where: string): Record<string, string> {
	if (!is_object(value)) throw new ConfigError(`heisenbench: ${where}: alias must be an object`);
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(value)) {
		if (k === '' || k.startsWith('.') || k.startsWith('/') || isAbsolute(k))
			throw new ConfigError(
				`heisenbench: ${where}: alias: ${JSON.stringify(k)} is not a bare specifier (relative and absolute imports are never aliased)`
			);
		if (typeof v !== 'string' || v === '')
			throw new ConfigError(`heisenbench: ${where}: alias.${k} must be a path or a package name`);
		out[k] = v;
	}
	return out;
}

function check_limits(value: unknown, where: string): Partial<Record<Command, Limit>> {
	if (!is_object(value)) throw new ConfigError(`heisenbench: ${where}: limits must be an object`);
	const out: Partial<Record<Command, Limit>> = {};
	for (const [cmd, limit] of Object.entries(value)) {
		if (!Object.hasOwn(COMMANDS, cmd))
			throw new ConfigError(`heisenbench: ${where}: limits: unknown command ${cmd}`);
		if (!is_object(limit))
			throw new ConfigError(
				`heisenbench: ${where}: limits.${cmd} must be an object, like { timeoutMs: 600000 }`
			);
		for (const k of Object.keys(limit))
			if (k !== 'timeoutMs')
				throw new ConfigError(
					`heisenbench: ${where}: limits.${cmd}: unknown key ${k} (known: timeoutMs)`
				);
		const ms = limit.timeoutMs;
		if (!(typeof ms === 'number' && Number.isFinite(ms) && ms > 0))
			throw new ConfigError(
				`heisenbench: ${where}: limits.${cmd}.timeoutMs must be a number above 0`
			);
		out[cmd as Command] = { timeoutMs: ms };
	}
	return out;
}

function strings(value: unknown, where: string, key: string): string[] {
	if (!Array.isArray(value) || !value.every((x) => typeof x === 'string' && x !== ''))
		throw new ConfigError(`heisenbench: ${where}: ${key} must be an array of strings`);
	return value as string[];
}

function path_string(value: unknown, where: string, key: string): string {
	if (typeof value !== 'string' || value === '')
		throw new ConfigError(`heisenbench: ${where}: ${key} must be a path`);
	return value;
}

function check_unmeasured(v: unknown, where: string): HeisenbenchConfig['unmeasured'] {
	if (!is_object(v)) throw new ConfigError(`heisenbench: ${where}: unmeasured must be an object`);
	for (const k of Object.keys(v))
		if (k !== 'sources' && k !== 'exempt')
			throw new ConfigError(
				`heisenbench: ${where}: unmeasured: unknown key ${k} (known: exempt, sources)`
			);
	const sources = strings(v.sources, where, 'unmeasured.sources');
	if (sources.length === 0)
		throw new ConfigError(`heisenbench: ${where}: unmeasured.sources needs at least one glob`);
	if (v.exempt === undefined) return { sources };
	if (!Array.isArray(v.exempt))
		throw new ConfigError(`heisenbench: ${where}: unmeasured.exempt must be an array`);
	const exempt: UnmeasuredExemption[] = v.exempt.map((e: unknown, i: number) => {
		const at = `unmeasured.exempt[${i}]`;
		if (!is_object(e)) throw new ConfigError(`heisenbench: ${where}: ${at} must be an object`);
		for (const k of Object.keys(e))
			if (k !== 'id' && k !== 'reason' && k !== 'nested')
				throw new ConfigError(
					`heisenbench: ${where}: ${at}: unknown key ${k} (known: id, nested, reason)`
				);
		if (typeof e.id !== 'string' || e.id.trim() === '')
			throw new ConfigError(`heisenbench: ${where}: ${at}.id must be a function id`);
		if (typeof e.reason !== 'string' || e.reason.trim() === '')
			throw new ConfigError(`heisenbench: ${where}: ${at} needs a reason`);
		if (e.nested !== undefined && typeof e.nested !== 'boolean')
			throw new ConfigError(`heisenbench: ${where}: ${at}.nested is true or false`);
		return {
			id: e.id,
			reason: e.reason,
			...(e.nested !== undefined && { nested: e.nested as boolean })
		};
	});
	return { sources, exempt };
}

function is_object(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === 'object' && !Array.isArray(v);
}

interface Node {
	type: string;
	[key: string]: unknown;
}

/** The config in `dir`'s `heisenbench.config.ts`, or null when it has none. */
export function read_config(dir: string): HeisenbenchConfig | null {
	const file = join(dir, CONFIG_FILE);
	if (!present(file)) return null;
	return parse_config(readFileSync(file, 'utf8'), file);
}

/**
 * A config file's text read as data and checked (see the top of this file). `file` names it in
 * every error: a path, or (affected/) a path at a commit.
 */
export function parse_config(text: string, file: string): HeisenbenchConfig {
	const parsed = parseSync(file, text, { sourceType: 'module', lang: 'ts' });
	if (parsed.errors.length > 0)
		throw new ConfigError(`heisenbench: ${file} does not parse: ${parsed.errors[0]!.message}`);
	const exported = (parsed.program.body as unknown as Node[]).find(
		(n) => n.type === 'ExportDefaultDeclaration'
	);
	if (exported === undefined)
		throw new ConfigError(`heisenbench: ${file} must have a default export`);
	const value = data(unwrap(exported.declaration as Node), file);
	if (!is_object(value))
		throw new ConfigError(`heisenbench: ${file}: the default export must be an object`);
	return check_keys(value, file);
}

/**
 * `value` checked key by key as a config: an unknown key, or a value its key does not take, is an
 * error naming `where` (the config file, or `run options` for the keys given to `run`).
 */
export function check_keys(value: Record<string, unknown>, where: string): HeisenbenchConfig {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(value)) {
		if (!Object.hasOwn(CHECKS, k))
			throw new ConfigError(`heisenbench: ${where}: unknown key ${k} (known: ${KEYS.join(', ')})`);
		out[k] = CHECKS[k as keyof HeisenbenchConfig](v, where);
	}
	return out as HeisenbenchConfig;
}

/** Whether `key` is a key of {@link HeisenbenchConfig}. */
export function is_config_key(key: string): key is keyof HeisenbenchConfig {
	return Object.hasOwn(CHECKS, key);
}

/**
 * The files `patterns` match (globs from `dir`, never inside node_modules), each once, sorted by
 * its path from `dir`, so every machine counts them in one order. Absolute paths. A glob that
 * matches nothing is an error naming `where`.
 */
export function glob_benches(
	patterns: readonly string[],
	dir: string,
	where: string,
	glob_key = 'benches'
): string[] {
	const found = new Set<string>();
	for (const pattern of patterns) {
		const hits = globSync(pattern, {
			cwd: dir,
			exclude: (p: string) => p.split(/[\\/]/).includes('node_modules')
		})
			.map((p) => resolve(dir, p))
			.filter((p) => statSync(p).isFile());
		if (hits.length === 0)
			throw new ConfigError(`${glob_key}: no file matches ${pattern} (${where})`);
		for (const h of hits) found.add(h);
	}
	const key = (p: string): string => relative(dir, p).split(sep).join('/');
	return [...found].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

/** A config the CLI found, with its paths made absolute. */
export interface FoundConfig {
	/** The config file. */
	readonly file: string;
	/** The directory its relative paths start from. */
	readonly dir: string;
	readonly define?: Readonly<Record<string, EnvValue>>;
	readonly importMetaEnv?: ImportMetaEnv;
	readonly benches?: readonly string[];
	/** Absolute paths. */
	readonly import?: readonly string[];
	/** Path values absolute; package names as written. */
	readonly alias?: Readonly<Record<string, string>>;
	readonly conditions?: readonly string[];
	/** Absolute. */
	readonly cache?: string;
	/** Absolute. */
	readonly outDir?: string;
	readonly isolate?: 'file';
	readonly limits?: Readonly<Partial<Record<Command, Limit>>>;
	readonly tests?: HeisenbenchConfig['tests'];
	/** `sources` as written, relative to `dir`. */
	readonly unmeasured?: HeisenbenchConfig['unmeasured'];
	readonly pr?: HeisenbenchConfig['pr'];
}

/** Whether an alias value names a path (resolved from the config's directory), not a package. */
export function alias_is_path(value: string): boolean {
	return (
		value.startsWith('./') ||
		value.startsWith('../') ||
		value === '.' ||
		value === '..' ||
		isAbsolute(value)
	);
}

/**
 * The run's config: the nearest `heisenbench.config.ts` at or above `start` (the run's root),
 * searched up no further than the git top level (the directory with `.git`), or the filesystem
 * root outside git; its paths made absolute. Null when there is none.
 */
export function find_config(start: string): FoundConfig | null {
	let dir = resolve(start);
	for (;;) {
		refuse_package_field(join(dir, 'package.json'));
		const config = read_config(dir);
		if (config !== null) return found(config, dir);
		// the top of the repository: a config above it belongs to something else
		if (present(join(dir, '.git'))) return null;
		const up = dirname(dir);
		if (up === dir) return null;
		dir = up;
	}
}

/** An error when a package.json still sets `heisenbench.importMetaEnv`, which is no longer read. */
function refuse_package_field(file: string): void {
	let pkg: unknown;
	try {
		// a sandboxed child (prove) may not read above its root: no file there is no config
		if (!present(file)) return;
		pkg = JSON.parse(readFileSync(file, 'utf8'));
	} catch {
		return;
	}
	const hb = (pkg as { heisenbench?: unknown } | null)?.heisenbench;
	if (hb !== null && typeof hb === 'object' && 'importMetaEnv' in hb)
		throw new ConfigError(
			`heisenbench: ${file}: heisenbench.importMetaEnv is no longer read; move it to ${CONFIG_FILE} beside it: export default defineConfig({ importMetaEnv: ... })`
		);
}

function found(c: HeisenbenchConfig, dir: string): FoundConfig {
	const abs = (p: string): string => resolve(dir, p);
	const alias =
		c.alias === undefined
			? undefined
			: Object.fromEntries(
					Object.entries(c.alias).map(([k, v]) => [k, alias_is_path(v) ? abs(v) : v])
				);
	return {
		file: join(dir, CONFIG_FILE),
		dir,
		...(c.define !== undefined && { define: c.define }),
		...(c.importMetaEnv !== undefined && { importMetaEnv: c.importMetaEnv }),
		...(c.benches !== undefined && { benches: c.benches }),
		...(c.import !== undefined && { import: c.import.map(abs) }),
		...(alias !== undefined && { alias }),
		...(c.conditions !== undefined && { conditions: c.conditions }),
		...(c.cache !== undefined && { cache: abs(c.cache) }),
		...(c.outDir !== undefined && { outDir: abs(c.outDir) }),
		...(c.isolate !== undefined && { isolate: c.isolate }),
		...(c.limits !== undefined && { limits: c.limits }),
		...(c.tests !== undefined && { tests: c.tests }),
		...(c.unmeasured !== undefined && { unmeasured: c.unmeasured }),
		...(c.pr !== undefined && { pr: c.pr })
	};
}

/**
 * Whether `file` exists. A sandboxed child (prove) may not read above its root, where Node's
 * permission model throws on the check itself: a config it may not see is no config.
 */
function present(file: string): boolean {
	try {
		return existsSync(file);
	} catch (e) {
		if ((e as { code?: unknown }).code === 'ERR_ACCESS_DENIED') return false;
		throw e;
	}
}

/** `x` without the wrappers a typed default export has: `defineConfig(...)`, `satisfies`, `as`. */
function unwrap(n: Node): Node {
	if (
		n.type === 'TSSatisfiesExpression' ||
		n.type === 'TSAsExpression' ||
		n.type === 'ParenthesizedExpression'
	)
		return unwrap(n.expression as Node);
	if (n.type === 'CallExpression') {
		const callee = n.callee as Node & { name?: string };
		const args = n.arguments as Node[];
		if (callee.type === 'Identifier' && callee.name === 'defineConfig' && args.length === 1)
			return unwrap(args[0]!);
	}
	return n;
}

/** The value a literal expression writes, or an error naming what is not a literal. */
function data(n: Node, file: string): unknown {
	n = unwrap(n);
	const not_data = (): never => {
		throw new ConfigError(
			`heisenbench: ${file}: the config is read as data, so it must be written as a literal (found ${n.type})`
		);
	};
	switch (n.type) {
		case 'Literal':
			if (n.regex !== undefined || n.bigint !== undefined) return not_data();
			return n.value;
		case 'UnaryExpression': {
			const arg = n.argument as Node;
			if (n.operator === '-' && arg.type === 'Literal' && typeof arg.value === 'number')
				return -arg.value;
			return not_data();
		}
		case 'TemplateLiteral': {
			const quasis = n.quasis as Array<{ value: { cooked: string | null } }>;
			if ((n.expressions as Node[]).length > 0 || quasis[0]!.value.cooked === null)
				return not_data();
			return quasis[0]!.value.cooked;
		}
		case 'ArrayExpression':
			return (n.elements as Array<Node | null>).map((e) =>
				e === null || e.type === 'SpreadElement' ? not_data() : data(e, file)
			);
		case 'CallExpression': {
			// `JSON.stringify(<literal>)`, the way a bundler config writes a string define: still
			// data (the literal's JSON text), never run
			const callee = n.callee as Node;
			const args = n.arguments as Node[];
			const object = callee.object as (Node & { name?: string }) | undefined;
			const property = callee.property as (Node & { name?: string }) | undefined;
			if (
				callee.type === 'MemberExpression' &&
				!callee.computed &&
				object?.type === 'Identifier' &&
				object.name === 'JSON' &&
				property?.name === 'stringify' &&
				args.length === 1 &&
				args[0]!.type !== 'SpreadElement'
			)
				return JSON.stringify(data(args[0]!, file));
			return not_data();
		}
		case 'ObjectExpression': {
			const out: Record<string, unknown> = {};
			for (const p of n.properties as Node[]) {
				if (p.type !== 'Property' || p.computed || p.kind !== 'init' || p.method) return not_data();
				const key = p.key as Node & { name?: string; value?: unknown };
				const name =
					key.type === 'Identifier'
						? key.name
						: key.type === 'Literal' && typeof key.value === 'string'
							? key.value
							: undefined;
				if (name === undefined) return not_data();
				out[name] = data(p.value as Node, file);
			}
			return out;
		}
		default:
			return not_data();
	}
}
