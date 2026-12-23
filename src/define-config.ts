/*
 * `heisenbench/config`: the types of `heisenbench.config.ts` and `defineConfig`, which only types
 * it. Nothing here runs when Heisenbench reads a config: the file is read as data (config.ts), so
 * this module has no imports and no side effects, and a config that imports it needs nothing more.
 */

/**
 * A value `import.meta.env` or `define` can put in the code. In `import.meta.env` every value is
 * a literal. In `define` a string is JavaScript code (see {@link HeisenbenchConfig.define}).
 */
export type EnvValue = string | number | boolean | null;
/** Keys of `import.meta.env` and their values. */
export type ImportMetaEnv = Readonly<Record<string, EnvValue>>;

/** Every `heisenbench` command: the keys `limits` takes. */
export type Command =
	| 'run'
	| 'diff'
	| 'gate'
	| 'pr'
	| 'blame'
	| 'upgrade'
	| 'upstream'
	| 'history'
	| 'gc'
	| 'dts'
	| 'receipt'
	| 'verify-receipt'
	| 'registry'
	| 'health'
	| 'audit'
	| 'growth'
	| 'contracts'
	| 'search'
	| 'time'
	| 'weights'
	| 'coverage'
	| 'inventory'
	| 'replay'
	| 'record'
	| 'unmeasured'
	| 'calibrate'
	| 'verify'
	| 'mutate'
	| 'feel'
	| 'prove'
	| 'affected';

/** How long one command may run. */
export interface Limit {
	/**
	 * Milliseconds on the real clock. Past it the command is stopped, with every process it
	 * started (their own process groups too), and it fails. With `isolate: 'file'`, each bench
	 * file of `run` has this long.
	 */
	readonly timeoutMs: number;
}

/** A function the measurement-source gate leaves alone, and why. */
export interface UnmeasuredExemption {
	/**
	 * The function's id as a report names it (`src/lib.ts > total`), or its place without the
	 * shape hash (`src/lib.ts > total > reduce:0`), which covers every function there.
	 */
	readonly id: string;
	/** Why nothing measures it. Required, and not blank. */
	readonly reason: string;
	/** `false`: the function alone, not the functions nested in it. Default true. */
	readonly nested?: boolean;
}

/**
 * What `heisenbench.config.ts` exports by default. Paths are relative to the config file. A flag
 * on the command line wins over the key it matches.
 */
export interface HeisenbenchConfig {
	/**
	 * Globs of the bench files, for a command given none (run, health, growth, search, audit,
	 * record, mutate). Sorted, so the cases come in the same order on every machine.
	 */
	readonly benches?: readonly string[];
	/** Files imported first by every command that loads bench files, and every process it starts. `--import` wins. */
	readonly import?: readonly string[];
	/**
	 * Import specifiers the code under test resolves to other ones, the way the bundler does:
	 * `{ '@': './src' }` sends `@/x` to `./src/x`. A value starting with `.` or `/` is a path;
	 * any other value is a package name.
	 */
	readonly alias?: Readonly<Record<string, string>>;
	/** Export conditions the code under test resolves packages with. `--conditions` wins. */
	readonly conditions?: readonly string[];
	/**
	 * Global names and dotted names replaced in the code under test and its dependencies (ES
	 * modules and CommonJS), the way the bundler's `define` does. As in Vite and esbuild, a string
	 * value is JavaScript code: `'"production"'` or `JSON.stringify('production')` is the string
	 * `production`, while `'production'` reads a global named `production`. A number, boolean or
	 * null is its literal: `{ __DEV__: false, 'process.env.NODE_ENV': '"production"' }`.
	 */
	readonly define?: Readonly<Record<string, EnvValue>>;
	/** Keys of `import.meta.env`, merged over the default (a production client build). */
	readonly importMetaEnv?: ImportMetaEnv;
	/** The directory `run` and `growth` reuse the counts of unchanged cases from. `--cache` wins. */
	readonly cache?: string;
	/** The directory reports go to when no `--out` is given. */
	readonly outDir?: string;
	/** `'file'`: `run` counts each bench file in a process of its own, merged into one report. */
	readonly isolate?: 'file';
	/** Per command, how long it may run. */
	readonly limits?: Readonly<Partial<Record<Command, Limit>>>;
	/**
	 * The project's tests, for `gate`: `command` runs through the shell from the root, with
	 * `HEISENBENCH_RECORD` (a JSON file of the functions to record, `module -> [paths]`) and
	 * `HEISENBENCH_RECORD_OUT` (the directory for the sample files) set.
	 */
	readonly tests?: { readonly command: string };
	/**
	 * The measurement-source gate (`gate`): `sources`, globs of the files whose every function
	 * needs a measurement source; `exempt`, the functions it leaves alone, each with a reason.
	 */
	readonly unmeasured?: {
		readonly sources: readonly string[];
		readonly exempt?: readonly UnmeasuredExemption[];
	};
	/**
	 * `pr`: `install`, the command that installs a tree `pr` writes from git (the base, and the
	 * head when it is not the working tree), run through the shell where its lockfile is. Without
	 * it, the lockfile picks one: `pnpm install --frozen-lockfile --prefer-offline`, `npm ci` or
	 * `yarn install --immutable`; with no lockfile, nothing is installed.
	 */
	readonly pr?: { readonly install?: string };
}

/** Types a `heisenbench.config.ts` default export; hands back what it is given. */
export function defineConfig(config: HeisenbenchConfig): HeisenbenchConfig {
	return config;
}
