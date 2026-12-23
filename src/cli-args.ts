import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { glob_benches } from './config.ts';
import type { Command, FoundConfig } from './config.ts';
import { UsageError } from './usage.ts';

/*
 * The command line: the help text, each command's flags, and their parsing. A module of its own,
 * light to load, so `heisenbench run` and `heisenbench diff` start their child without loading
 * the commands (cli.ts loads cli-main.ts only for the commands that run in this process).
 */

/** `heisenbench --help`. */
export const HELP = `heisenbench: count the work a function does, per line, the same on every run.

Counting (the counting build)
  heisenbench run <bench files...>      count every case: steps, allocations, bytes, calls
      [--out heisenbench-report.json] [--root dir] [--filter text] [--sha sha]
      [--deps all|none|a,b]   dependencies counted (default all), blamed as name@version
      [--state fresh|shared] [--measure time,bytes,leaks|all] [--time-ms 300]
      [--source-from sha]   these bench files on that commit's code: a repo's first PR, whose
                            base has no bench files yet (files the commit lacks come from disk)
      [--cache dir]   reuse the counts of every case whose code and inputs did not change
      [--svelte client]   .svelte compiled as client output (mount, hydrate, updates on a DOM
                          a preload brings), with the browser export condition
      [--append]   add these cases to the report already in --out (same commit): a server
                   run and a client run as one report
      [--cache-verify n]   count n reused cases again; a difference fails the case (a cache bug)
  heisenbench diff <base.json> <pr.json>   compare two reports: the markdown section
      [--repo dir] [--base sha] [--head sha] [--out section.md] [--json diff.json]
      [--time time.json] [--weights app-weights.json[,real-weights.json]] [--requests-per-day n]
  heisenbench gate   the measurement-source gate: counts the benches, takes stock of
                     unmeasured.sources, runs tests.command with the recorder on, replays what it
                     recorded, and compares with the base commit; fails on new functions nothing
                     measures
      [--strict]   also fail on old unmeasured functions, exemptions that name nothing, cases
                   that threw or were unstable, and a test command that failed or recorded nothing
      [--base ref]   default: the merge base of HEAD and origin/HEAD
      [--root dir] [--out gate.json] [--md gate.md]
  heisenbench pr --base <ref>   a change counted in one call: the base tree written from git and
                                installed, the bench files the change reaches counted on both
                                sides, several at once, compared, and a section that fits a PR
                                comment; exits 1 when a file was not counted on a side
      [--head HEAD] [--root dir] [--layers counts] [--jobs n] [--budget-ms n] [--all]
      [--base-dir dir]   a checkout of the merge base, installed: used as it is
      [--out heisenbench-pr] [--max-chars 60000]
  heisenbench blame <base.json> <pr.json> --root <pr checkout>   the hunks that made each
                                 regressed case slower, by recounting the PR with hunks undone
      [--repo dir] [--base sha] [--head sha] [--filter text] [--paths files.txt] [--min-ratio 0.02]
      [--max-recounts 60] [--budget-ms 600000] [--jobs n] [--work dir] [--out blame.json] [--md blame.md]
      [--weights app-weights.json[,real-weights.json]] [--requests-per-day n]   the change's real cost
  heisenbench mutate <bench files...> --root dir --list sources.txt   performance mutants (2x,
                                 quadratic, an allocation, a defeated cache) in every function of the
                                 sources: which ones the bench cases notice, and a case for each miss
      [--report base.json] [--operators double,quadratic,alloc,cache] [--sample 60|all] [--seed 1]
      [--modules a.ts,b.ts] [--mutate-deps on|off] [--sizes 1,10,100] [--cap 5e8] [--records dir]
      [--alias built-to-source.json] [--weights app-weights.json[,real-weights.json]]
      [--jobs n] [--max-recounts 6000] [--budget-ms 3600000] [--work dir] [--out mutation.json] [--md mutation.md]
  heisenbench upgrade <base.json> <pr.json> --root <pr checkout> --base-root <base checkout>
                                 what the PR's dependency upgrades cost: the PR's code counted
                                 with each side's install, the change placed on upstream lines
      [--packages a,b] [--deps all|none|a,b] [--work dir] [--out upgrade.json] [--md upgrade.md]
  heisenbench upstream draft <upgrade.json>   an issue for the upgraded package's maintainers: a
                                 standalone repro script timed on both versions, the counts, the
                                 line and the upstream change (written to files, never posted)
      [--case text] [--function name] [--entry specifier#export] [--input generator.ts]
      [--redact a,b] [--time-ms 1000] [--out issue.md] [--repro repro.ts] [--work dir]
  heisenbench history <file>[:<function>] --reports <dirs or files>   git blame for steps: each
                                 line's steps per call today, the commit that last changed its
                                 cost and by how much (followed through edits and moves), and each
                                 function's timeline, from one report per first-parent commit
      [--repo dir] [--rev HEAD] [--out history.json] [--md history.md]
  heisenbench gc --root <results dir>   garbage collection of stored run files: drops the run
                                 files a retention policy names, then every shard no kept run
                                 file lists; deletes nothing when any file of the tree is unreadable
      [--drop policy.json] [--dry-run] [--json gc.json]
  heisenbench dts <source files...> --out heisenbench-private.d.ts [--tsconfig tsconfig.json]
                                 types for the private functions bench files import as __heisenbench
  heisenbench affected --base <rev> [--head HEAD]   the benches and workspace packages a change
                                 reaches (from the merge base), each with its reasons, read from
                                 the static import graph and the package.json and lockfile rules;
                                 one it cannot see through is unknown (exit 0 whatever the states)
      [--root dir] [--json] [--out affected.json]

Release receipts
  heisenbench receipt <bench files...> --package <tarball | URL | name@version>   a release's counts:
                                 the tarball installed in a scratch tree, each case counted and
                                 grown in a process of its own, written down with the tarball's
                                 integrity, the lockfile, the bench files, the engine and Node
      [--include files,...]   files the bench files import or read, kept in the receipt too
      [--preload files,...]   kept in the receipt, imported first by every counting process
      [--root dir] [--npm on|off] [--work dir] [--jobs n]
      [--out heisenbench-receipt.json]
  heisenbench verify-receipt <receipt.json> <tarball | URL | name@version>   counts the tarball again
                                 the way the receipt was made: "matches", or the first difference
      [--work dir] [--jobs n] [--json result.json]
  heisenbench registry <receipts...> --out index.html   the static page comparing them

Layers (each writes its section into --out, default heisenbench-report.json)
  heisenbench health <bench files...>   V8 tiers, deopts and inline caches on the plain build
      [--warmup 20] [--runs 3] [--check on|off] [--root dir] [--filter text] [--out file]
  heisenbench growth <bench files...>   steps at 1x, 10x, 100x the input; the curve class and the
                                 odds of each shape (one more size when the top two are close)
      [--sizes 1,10,100] [--scaled on|off] [--cap 1e10] [--deps all|none|a,b] [--root dir]
      [--filter text] [--out file] [--superlinear-odds 0.9] [--growth-prior prior.json]
      [--cache dir] [--cache-verify n]
  heisenbench growth --recorded <dir>   growth from a test run's recorded calls (no bench files):
                                 every recorded function's steps over its input sizes; a finding
                                 needs --superlinear-odds (default 0.9) of quadratic or worse
      [--modules a.ts,b.ts] [--alias built-to-source.json] [--cap 5e8] [--budget-steps n]
      [--root dir] [--out file] [--md file] [--superlinear-odds 0.9] [--growth-prior prior.json]
  heisenbench contracts <source files...> --reports a.json[,b.json]   each complexity contract
                                 (\`/** @heisenbench linear in items */\` on a function) held against
                                 the growth those reports measured; exit 1 when one does not hold
      [--list files.txt] [--root dir] [--out file] [--md file] [--contract-odds 0.9]
  heisenbench search <bench files...>   the input that costs the most work per unit of input:
                                 shrunk, grown 1x to 8x, blamed by line
      [--evals 300] [--budget-steps 2e8] [--budget-ms 30000] [--seed 1] [--size-factor 1]
      [--shrink 200] [--flag 4] [--guided on|off] [--regex on|off] [--schedule bandit|fixed]
      [--root dir] [--filter text] [--out file] [--md file]
  heisenbench audit <bench files...>    the prices checked against time at every growth size
      [--sizes 1,10,100] [--scaled on|off] [--repeats 5] [--time-ms 200] [--root dir]
      [--filter text] [--out file] [--md audit.md]
  heisenbench time <bench files...> --base dir --pr dir   both trees timed in one process, in turns
      [--repeats 5] [--time-ms 300] [--filter text] [--out heisenbench-time.json] [--md time.md]

Proving a faster version (on demand, not in PR CI)
  heisenbench prove <module> <function> --candidate <file> --records dir[,dir] [--bench files]
                                 proven (the same on every recorded, grown and edge-case input, no
                                 input costlier), proven at scale (the same, cheaper at scale,
                                 costlier on small inputs: exit 3) or rejected (exit 1); the
                                 function is top level or a class method ('Cache > get')
      [--root dir] [--deps all|none|a,b] [--sizes 1,10,100] [--cap 1e10] [--variants 160]
      [--edge shapes|all] [--seed 1] [--tolerance 5] [--tolerance-steps 256]
      [--setup-tolerance pct]   opt-in: proven at scale within it is proven
      [--weights app-weights.json,...]   which input sizes the app scenarios call it at
      [--out heisenbench-prove.json] [--md file]
  heisenbench prove <module> <function> --propose [--proposals 3] [--model claude-opus-5-5] [--send-inputs]
                                 candidates proposed by a model (ANTHROPIC_API_KEY), each proven
                                 the same way; only proven and proven-at-scale ones are reported

Real apps and the measurement-source gate
  heisenbench weights <app-report.json...> [--out app-weights.json]
  heisenbench weights import <profiles...> [--out real-weights.json]   weights of real traffic, from
                                 .cpuprofile, ogygia profiler reports (.json, .ogp) or heisenbench-traffic JSON
      [--root dir] [--requests n] [--path-map /srv/app=./app,...] [--secret s]
  heisenbench coverage <app-report.json...> --app <app dir,app dir...> [--packages ogygia,@ogygia/*]
      [--out coverage.json] [--md coverage.md]
  heisenbench inventory [files...] [--list files.txt] --root dir --out inventory.json
      [--reports a.json,b.json --targets targets.json]
  heisenbench record <bench files...> --targets targets.json --root dir --out samples.bin
                                 every case run once with the input recorder on (more samples)
  heisenbench replay --records dir --root dir --out replay.json
  heisenbench unmeasured --inventory inventory.json [--reports a.json,b.json] [--records dir]
      [--replay replay.json] [--skipped skipped.json] [--base-inventory base.json]
      [--repo dir --base sha --head sha] [--exempt unmeasured.json] [--out gate.json] [--md gate.md]

Calibration and proof (from a clone of github.com/ogygiajs/bench only: the npm package does not
ship the calibration corpus or the planted cases)
  heisenbench calibrate prices [--keys a,b] [--sizes 16,64,256] [--out prices.json] [--time-ms 100] [--step-ns 0.0997]
  heisenbench calibrate points [bench files...] [--root dir] [--out points.json] [--time-ms 150] [--repeats 3]
  heisenbench calibrate agree <a.json> <b.json> [--tolerance 3] [--shift 5]
  heisenbench calibrate weights [bench files...] | --points a.json,b.json [--out weights.json]
  heisenbench calibrate ranges [--data dir] [--data-version 2] [--out ranges.json] [--seed 1] [--md evaluation.md]
                                 train the steps -> ms range model on the training data; --md
                                 also writes its held-out evaluation
  heisenbench verify [--layers steps,elision,leak,engine,growth,contract,search,app,time,trend] [--filter text]
      [--jobs n] [--md table.md] [--json rows.json]
  heisenbench feel train [--data-version 2] [--seed 1] [--out feel.json] [--md eval.md]
                                 fit the odds a step change shows up on the clock from the
                                 training dataset (calibration/data/), with its held-out scores
  heisenbench feel check         fit them again: exit 1 unless feel.json comes out byte for byte

Every command that loads bench files (run, health, growth, search, audit, time, blame, mutate,
record, prove) also takes --import <file>[,file]: a preload loaded first, in this process and in every
process it starts (resolve hooks for path aliases, Vite-only modules, globals the code expects),
and --conditions <name>[,name]: export conditions the code under test resolves packages with, as
its bundler does (svelte for a Svelte project; Heisenbench's own imports keep Node's), and
--svelte client|server: the output .svelte files compile to (default server). Relative
imports of TypeScript sources (./x.js for x.ts, ./x for x.ts or x/index.ts), and imports with no
extension inside a package (./helpers for helpers.js), resolve without one.

Config: heisenbench.config.ts, one per run: the nearest at or above --root (or the directory the
command runs in), up to the git top level, read as data (never run); a bad one exits 2. Each key
is the default of its flag, and the flag replaces it:
  benches     globs of bench files, for run, health, growth, search, audit, record and mutate
              given no files
  import      preloads, as --import          conditions   export conditions, as --conditions
  cache       as --cache (run, growth)       outDir       where reports go without --out
  alias       import specifiers the code under test resolves elsewhere ({ '@': './src' })
  define      global names replaced, as a bundler does ({ __DEV__: false }; a string is code:
              '"production"' is the string), like importMetaEnv
  isolate     'file': run counts each bench file in a process of its own, merged with --append
  limits      { run: { timeoutMs: 600000 } }: a command past it is killed with every process it
              started, and fails (with isolate, each file has that long)

Optional peer dependencies, installed in the project when needed: typescript (heisenbench dts, and
TypeScript that type stripping cannot run), svelte (.svelte files), playwright (the app layer).

Docs: https://github.com/ogygiajs/bench/tree/main/packages/heisenbench#readme`;

/** `--deps all|none|a,b`: which dependencies are counted (`fallback` when the flag is absent). */
export function deps_of(flag: string | undefined, fallback: boolean): boolean | string[] {
	if (flag === undefined) return fallback;
	if (flag === 'all') return true;
	if (flag === 'none') return false;
	return flag.split(',').filter((p) => p !== '');
}

export interface Parsed {
	positional: string[];
	flags: Map<string, string>;
}

interface Spec {
	/** Options that take a value. */
	values: readonly string[];
	/** How many positional arguments: [min, max]. */
	args: [number, number];
	/** The positional arguments are files that must exist (`calibrate`: after its subcommand). */
	files?: boolean;
	/** Options of this command that take no value. */
	switches?: readonly string[];
}

const BENCH = ['root', 'filter', 'out', 'deps', 'sha', 'import', 'conditions', 'svelte'];
const MANY = Number.POSITIVE_INFINITY;

/** Commands that count the config's `benches` when given no files. */
const TAKES_BENCHES: ReadonlySet<string> = new Set([
	'run',
	'health',
	'growth',
	'search',
	'audit',
	'record',
	'mutate'
]);

/** The file each command writes without `--out`: the config's `outDir` holds it. */
const DEFAULT_OUT: Readonly<Partial<Record<Command, string>>> = {
	run: 'heisenbench-report.json',
	health: 'heisenbench-report.json',
	growth: 'heisenbench-report.json',
	search: 'heisenbench-report.json',
	audit: 'heisenbench-report.json',
	contracts: 'heisenbench-report.json',
	time: 'heisenbench-time.json',
	prove: 'heisenbench-prove.json',
	receipt: 'heisenbench-receipt.json'
};

/** Every command's flags and files. */
export const SPECS: Record<Command, Spec> = {
	run: {
		values: [...BENCH, 'state', 'measure', 'time-ms', 'source-from', 'cache', 'cache-verify'],
		args: [1, MANY],
		files: true,
		switches: ['append']
	},
	diff: {
		values: [
			'repo',
			'base',
			'head',
			'out',
			'json',
			'time',
			'weights',
			'requests-per-day',
			'superlinear-odds'
		],
		args: [2, 2],
		files: true
	},
	gate: { values: ['root', 'base', 'out', 'md'], args: [0, 0], switches: ['strict'] },
	pr: {
		values: ['root', 'base', 'head', 'layers', 'jobs', 'budget-ms', 'base-dir', 'out', 'max-chars'],
		args: [0, 0],
		switches: ['all']
	},
	blame: {
		values: [
			'root',
			'repo',
			'base',
			'head',
			'filter',
			'paths',
			'min-ratio',
			'max-recounts',
			'budget-ms',
			'jobs',
			'work',
			'deps',
			'weights',
			'requests-per-day',
			'out',
			'md',
			'import',
			'conditions',
			'svelte'
		],
		args: [2, 2],
		files: true
	},
	upgrade: {
		values: ['root', 'base-root', 'packages', 'deps', 'work', 'out', 'md'],
		args: [2, 2],
		files: true
	},
	// `draft` and the upgrade JSON
	upstream: {
		values: ['case', 'function', 'entry', 'input', 'redact', 'time-ms', 'out', 'repro', 'work'],
		args: [2, 2],
		files: true
	},
	// `<file>[:<function>]`, a path in git at --rev (not on disk)
	history: { values: ['reports', 'repo', 'rev', 'out', 'md'], args: [1, 1] },
	gc: { values: ['root', 'drop', 'json'], args: [0, 0], switches: ['dry-run'] },
	dts: { values: ['out', 'tsconfig'], args: [1, MANY], files: true },
	receipt: {
		values: ['package', 'include', 'preload', 'root', 'npm', 'work', 'jobs', 'out'],
		args: [1, MANY],
		files: true
	},
	// the tarball may be a URL or name@version
	'verify-receipt': { values: ['work', 'jobs', 'json'], args: [2, 2] },
	registry: { values: ['out'], args: [1, MANY], files: true },
	health: { values: [...BENCH, 'warmup', 'runs', 'check'], args: [1, MANY], files: true },
	audit: {
		values: [...BENCH, 'sizes', 'scaled', 'repeats', 'time-ms', 'md'],
		args: [1, MANY],
		files: true
	},
	// bench files, or none with --recorded (a test run's sample files)
	growth: {
		values: [
			...BENCH,
			'sizes',
			'scaled',
			'cap',
			'recorded',
			'alias',
			'modules',
			'budget-steps',
			'md',
			'superlinear-odds',
			'growth-prior',
			'cache',
			'cache-verify'
		],
		args: [0, MANY],
		files: true
	},
	contracts: {
		values: ['root', 'list', 'reports', 'out', 'md', 'sha', 'contract-odds'],
		args: [0, MANY],
		files: true
	},
	search: {
		values: [
			...BENCH,
			'evals',
			'budget-steps',
			'budget-ms',
			'seed',
			'size-factor',
			'shrink',
			'flag',
			'guided',
			'regex',
			'schedule',
			'md'
		],
		args: [1, MANY],
		files: true
	},
	time: {
		values: [
			'base',
			'pr',
			'repeats',
			'time-ms',
			'filter',
			'out',
			'md',
			'import',
			'conditions',
			'svelte'
		],
		args: [1, MANY]
	},
	// app reports, or `import` and production profiles
	weights: {
		values: ['out', 'root', 'requests', 'path-map', 'secret'],
		args: [1, MANY],
		files: true
	},
	coverage: { values: ['app', 'packages', 'out', 'md'], args: [1, MANY], files: true },
	inventory: { values: ['list', 'root', 'out', 'reports', 'targets'], args: [0, MANY] },
	replay: { values: ['records', 'root', 'out'], args: [0, 0] },
	record: {
		values: ['targets', 'root', 'out', 'import', 'conditions', 'svelte'],
		args: [1, MANY],
		files: true
	},
	unmeasured: {
		values: [
			'inventory',
			'reports',
			'records',
			'replay',
			'skipped',
			'base-inventory',
			'exempt',
			'out',
			'md',
			'repo',
			'base',
			'head'
		],
		args: [0, 0]
	},
	calibrate: {
		values: [
			'keys',
			'sizes',
			'out',
			'time-ms',
			'step-ns',
			'root',
			'filter',
			'repeats',
			'points',
			'tolerance',
			'shift',
			'data',
			'data-version',
			'seed',
			'md'
		],
		args: [1, MANY],
		files: true
	},
	verify: { values: ['layers', 'filter', 'jobs', 'md', 'json'], args: [0, 0] },
	mutate: {
		values: [
			'root',
			'list',
			'report',
			'operators',
			'sample',
			'seed',
			'modules',
			'mutate-deps',
			'sizes',
			'cap',
			'records',
			'alias',
			'weights',
			'requests-per-day',
			'deps',
			'jobs',
			'max-recounts',
			'budget-ms',
			'work',
			'suggestions',
			'out',
			'md',
			'import',
			'conditions',
			'svelte'
		],
		args: [1, MANY],
		files: true
	},
	feel: { values: ['data-version', 'seed', 'data', 'out', 'md'], args: [1, 1] },
	affected: { values: ['root', 'base', 'head', 'out'], args: [0, 0], switches: ['json'] },
	prove: {
		values: [
			'candidate',
			'records',
			'bench',
			'root',
			'deps',
			'out',
			'md',
			'sizes',
			'cap',
			'variants',
			'edge',
			'seed',
			'tolerance',
			'tolerance-steps',
			'setup-tolerance',
			'weights',
			'proposals',
			'model',
			'import',
			'conditions',
			'svelte'
		],
		args: [2, 2],
		switches: ['propose', 'send-inputs']
	}
};
/** Options that take no value. */
const SWITCHES = new Set(['help', 'debug']);

/** Numeric options and what they accept. */
const NUMBERS: Record<string, 'positive' | 'count' | 'whole' | 'integer'> = {
	'time-ms': 'positive',
	warmup: 'whole',
	runs: 'count',
	evals: 'count',
	'budget-steps': 'positive',
	'budget-ms': 'positive',
	seed: 'integer',
	'size-factor': 'positive',
	cap: 'positive',
	repeats: 'count',
	jobs: 'count',
	tolerance: 'positive',
	shift: 'positive',
	requests: 'positive',
	'requests-per-day': 'positive',
	'max-recounts': 'count',
	'min-ratio': 'positive',
	suggestions: 'whole',
	variants: 'whole',
	'tolerance-steps': 'whole',
	'setup-tolerance': 'whole',
	proposals: 'count',
	'data-version': 'count'
};

const CHOICES: Record<string, readonly string[]> = {
	state: ['fresh', 'shared'],
	check: ['on', 'off'],
	scaled: ['on', 'off'],
	'mutate-deps': ['on', 'off'],
	edge: ['shapes', 'all'],
	npm: ['on', 'off']
};

function check_number(name: string, v: string): void {
	const n = Number(v);
	const kind = NUMBERS[name];
	const ok =
		v.trim() !== '' &&
		Number.isFinite(n) &&
		(kind === 'positive'
			? n > 0
			: kind === 'count'
				? Number.isInteger(n) && n > 0
				: kind === 'whole'
					? Number.isInteger(n) && n >= 0
					: Number.isInteger(n));
	if (!ok) {
		const want =
			kind === 'positive'
				? 'a number above 0'
				: kind === 'count'
					? 'a whole number above 0'
					: kind === 'whole'
						? 'a whole number'
						: 'an integer';
		throw new UsageError(`--${name} takes ${want}, not ${JSON.stringify(v)}`);
	}
}

/** The command line's files and flags, before the config is read (so `--help` needs no valid config). */
export function parse_flags(cmd: Command, argv: string[]): Parsed {
	const spec = SPECS[cmd];
	const positional: string[] = [];
	const flags = new Map<string, string>();
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--') {
			positional.push(...argv.slice(i + 1));
			break;
		}
		if (a === '-h') {
			flags.set('help', '');
			continue;
		}
		if (!a.startsWith('-') || a === '-') {
			positional.push(a);
			continue;
		}
		if (!a.startsWith('--')) throw new UsageError(`unknown option ${a}`);
		const eq = a.indexOf('=');
		const name = eq === -1 ? a.slice(2) : a.slice(2, eq);
		if (SWITCHES.has(name) || spec.switches?.includes(name)) {
			flags.set(name, '');
			continue;
		}
		if (!spec.values.includes(name)) {
			const known = spec.values.map((v) => `--${v}`).join(', ');
			throw new UsageError(`unknown option --${name}${known ? ` (it takes ${known})` : ''}`);
		}
		let value: string;
		if (eq !== -1) {
			value = a.slice(eq + 1);
		} else {
			const next = argv[i + 1];
			// a value never looks like another option (a negative number does)
			if (next === undefined || (next.startsWith('--') && next.length > 2))
				throw new UsageError(`--${name} needs a value`);
			value = next;
			i++;
		}
		if (value === '') throw new UsageError(`--${name} needs a value`);
		if (NUMBERS[name]) check_number(name, value);
		const choices = CHOICES[name];
		if (choices && !choices.includes(value))
			throw new UsageError(`--${name} takes ${choices.join(' or ')}, not ${JSON.stringify(value)}`);
		flags.set(name, value);
	}
	return { positional, flags };
}

/**
 * The files and flags checked, the config's `benches` standing in for files where the command
 * takes them and none were given.
 */
export function check_args(cmd: Command, parsed: Parsed, config: FoundConfig | null): Parsed {
	const spec = SPECS[cmd];
	const { positional, flags } = parsed;
	if (
		positional.length === 0 &&
		config?.benches !== undefined &&
		TAKES_BENCHES.has(cmd) &&
		!flags.has('recorded')
	)
		positional.push(...bench_files(config));
	const [min, max] = spec.args;
	if (positional.length < min) {
		throw new UsageError(
			min === 1 ? 'which files? (none given)' : `needs ${min} files, got ${positional.length}`
		);
	}
	if (positional.length > max) {
		throw new UsageError(
			max === 0
				? `takes no file arguments (got ${positional.join(' ')})`
				: `takes ${max} files, got ${positional.length}`
		);
	}
	if (spec.files) {
		const files =
			cmd === 'calibrate' || cmd === 'upstream' || (cmd === 'weights' && positional[0] === 'import')
				? positional.slice(1)
				: positional;
		for (const f of files) {
			if (!existsSync(f)) throw new UsageError(`no such file: ${f}`);
			if (!statSync(f).isFile()) throw new UsageError(`${f} is a directory, not a file`);
		}
	}
	if (flags.has('sizes')) {
		for (const s of flags.get('sizes')!.split(',')) {
			if (!(Number(s) > 0))
				throw new UsageError(`--sizes takes numbers above 0, not ${JSON.stringify(s)}`);
		}
	}
	return { positional, flags };
}

/**
 * The config's `benches`: every file its globs match (config.ts glob_benches), named from the
 * directory the command runs in.
 */
function bench_files(config: FoundConfig): string[] {
	return glob_benches(config.benches ?? [], config.dir, config.file).map(
		(p) => relative(process.cwd(), p) || p
	);
}

/**
 * The config's keys that are flag defaults, set as those flags where the command takes them and
 * the command line did not give them: `cache`, and `outDir` (as `--out <outDir>/<default name>`).
 */
export function apply_config(cmd: Command, flags: Map<string, string>, config: FoundConfig): void {
	const spec = SPECS[cmd];
	if (config.cache !== undefined && !flags.has('cache') && spec.values.includes('cache'))
		flags.set('cache', config.cache);
	const name = DEFAULT_OUT[cmd];
	if (config.outDir !== undefined && !flags.has('out') && name !== undefined) {
		mkdirSync(config.outDir, { recursive: true });
		flags.set('out', join(config.outDir, name));
	}
}
/** `--root` must be a directory, and the directories `--out`, `--md` and `--json` write into must exist. */
export function check_dirs(cmd: string, flags: Map<string, string>): void {
	for (const k of ['root', 'base-root']) {
		const d = flags.get(k);
		if (d !== undefined && !(existsSync(d) && statSync(d).isDirectory()))
			throw new UsageError(`--${k} ${d} is not a directory`);
	}
	for (const k of ['out', 'md', 'json', 'targets', 'repro']) {
		const f = flags.get(k);
		if (f === undefined) continue;
		const dir = dirname(resolve(f));
		if (!existsSync(dir)) throw new UsageError(`--${k} ${f}: no directory ${dir}`);
		if (existsSync(f) && statSync(f).isDirectory())
			throw new UsageError(`--${k} ${f} is a directory, not a file`);
	}
	for (const k of ['base', 'pr']) {
		if (cmd !== 'time') continue;
		const d = flags.get(k);
		if (d === undefined) throw new UsageError(`--${k} <dir> is required`);
		if (!(existsSync(d) && statSync(d).isDirectory()))
			throw new UsageError(`--${k} ${d} is not a directory`);
	}
	if ((cmd === 'diff' || cmd === 'blame') && flags.has('repo')) {
		const repo = flags.get('repo')!;
		if (!(existsSync(repo) && statSync(repo).isDirectory()))
			throw new UsageError(`--repo ${repo} is not a directory`);
	}
}
