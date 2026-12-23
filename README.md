# Heisenbench

Heisenbench is a benchmark engine for JavaScript and TypeScript functions. It counts the work each
function does, line by line, and the count is the same on every run, so one run of a PR and one
run of its base are enough to tell which line got slower.

The name is a nod to Heisenberg and the Heisenbug: a benchmark with no uncertainty.

Heisenbench was built for [ogygia](https://github.com/ogygiajs/ogygia) and runs on every ogygia PR from
[ogygiajs/bench](https://github.com/ogygiajs/bench). This repository is the engine; it is on npm
as `heisenbench`.

```bash
npm i -D heisenbench
```

It needs Node 26.4 or newer.

## The problem

Timings are noisy. On the same laptop, in one process, with nothing changed between turns, the
`match_path` case of ogygia's router took between 1.13 ms and 1.21 ms at the median over five
turns: a 7% spread. A change that costs 1% cannot be seen through that.

CI runners are worse. ogygia PR #180 changed CI files and no code that a bench reaches. On both of
its last two pushes, Heisenbench counted every function the same on both sides. The time table in the
same comment called one case slower and three faster on the first push, and two other cases slower
and one other faster on the second. It judges by the rule the app benchmark uses: a case changed
only when every PR timing is on the same side of every base timing (no overlap), and by more than
a floor.

And when a timing does move, it says which benchmark moved, not which line.

## The idea

Count instead of time. A bench-only build rewrites every function so it counts itself: each basic
block (a stretch of code with no branch in or out, so it always runs whole) adds its count and its
price (calls, property reads, comparisons, allocations) to a counter.
Built-ins like `sort`, `split` or `JSON.parse` are priced by the size of their input. The clock,
randomness, timers and IO are made deterministic inside the measuring window. The result is
**steps**: an exact number per function and per line, the same on every run of the same code
with the same input.

Counting cannot see everything the engine does, so Heisenbench adds layers that run the plain build (the
code as it ships, nothing counted) next to the count:

| Layer             | What it answers                                                                    |
| ----------------- | ---------------------------------------------------------------------------------- |
| Steps             | How much work each function and line does. Exact.                                  |
| Engine health     | Did V8 stop optimizing a function, drop its optimized code, or see more shapes?    |
| Time              | How long it takes on the plain build, PR and base taking turns in one process.     |
| Real bytes        | What V8 really allocates per function, next to the count's estimate.               |
| Leaks             | Does the heap keep growing as the case runs again and again, and who holds it?     |
| Growth            | Is the case constant, linear, n log n, quadratic or worse in its input size?       |
| Recorded growth   | Which function grows quadratically on its tests' real inputs, with no growth case? |
| Contracts         | Does each function grow no faster than its `@heisenbench` contract says?           |
| Price audit       | Do steps grow with the input the way time does? If not, which price is wrong?      |
| Worst-case search | Which input costs the most work per unit of input, and how does it grow?           |
| Proof             | Is this faster version the same on every input, and cheaper? (on demand)           |
| Real-app weight   | How often the real apps call this function, so a change can be ranked by cost.     |
| Blame             | Which hunks of the PR made a case slower? Found by recounting it with some undone. |
| Upgrades          | What does a dependency upgrade cost, on which of the package's lines?              |
| Upstream draft    | The upgrade's slowdown as an issue for the package: a repro, the counts, the line. |
| Mutation score    | Would a case notice? Slowdowns planted in each function, and which ones it caught. |
| History blame     | Which commit last made each line cost more or less, and by how much?               |

[docs/layers.md](docs/layers.md) explains each one.

## An example

Three lines planted in `match_one`, which ogygia's router calls for each route until one matches
the request. The new lines run only when the route's pattern matches (ogygia `c983461` plus one
commit, counted with Heisenbench at `7b3d7a5`):

```ts
let weight = 0;
for (let i = 0; i < c.pattern.length; i++) weight += c.pattern.charCodeAt(i);
if (weight < 0) return null;
```

Heisenbench ran the 2 of 11 bench files that import `packages/router/src/match.ts` and reported:

| Case                                                  | Function                                   |                  Self steps |                             Δ |
| ----------------------------------------------------- | ------------------------------------------ | --------------------------: | ----------------------------: |
| match_path: every request against a 300-route table   | `packages/router/src/match.ts > match_one` | 4,653,739.13 → 4,710,331.13 | +56,592 (+1.2%) ≈ +4,465.4 ns |
| routes().fetch: forty requests across a 100-route API | `packages/router/src/match.ts > match_one` |     187,368.69 → 197,568.69 |   +10,200 (+5.4%) ≈ +803.9 ns |

The "Where" table under it put 55,962 of the 56,592 steps on `packages/router/src/match.ts:140`,
the loop line, and marked the three lines as new code. Engine health added that the two new
property reads on line 140 (`charCodeAt`, `length`) are polymorphic.

The time layer measured the same two trees in the same job and said `≈` (within noise) for both
cases. At the median, `match_path` took between 1.13 and 1.21 ms on the base and between 1.11 and
1.18 ms on the PR. The whole case grew by 1.1% in steps, well inside the 7% the timings moved by
on their own.

The full comment is in [docs/sample-comment.md](docs/sample-comment.md).

## Quick start

You need Node 26.4 or newer. CI runs the tests on Node 26.4.0 and on the newest 26, and counts on
the newest 26. Node 22 does not work: on 22.18, 6 of the 166 tests fail (`using` declarations,
which its V8 does not parse, and engine health).

That is the Node Heisenbench runs on, not the Node your library supports. A library tested on
Node 20 or 24 counts its benches in a separate CI job on Node 26, and the counts are as valid: a
count depends on the code and its input, not on the Node version (two Node 26 releases gave the
same steps for all of ogygia's cases, see [Reading the numbers](#reading-the-numbers)).

In a new project:

```bash
npm init -y
npm i -D heisenbench typescript@6
```

TypeScript is optional. `heisenbench dts` needs it, and so does TypeScript that type stripping cannot
run (`enum`, `namespace`, parameter properties). It must be TypeScript 5 or 6: TypeScript 7 is the
native compiler and has no JavaScript API. The other optional peers are `svelte` (for `.svelte`
files) and `playwright` (for the app layer). Heisenbench says which one is missing when a command needs it.

A function to measure, `src/rank.ts`:

```ts
export interface Row {
	id: number;
	tags: string[];
}

function score(row: Row): number {
	let s = 0;
	for (const t of row.tags) {
		s += t.length;
	}
	return s;
}

export function rank(rows: Row[]): number[] {
	const out: number[] = [];
	for (const r of rows) {
		out.push(score(r));
	}
	return out;
}
```

A bench file, `bench/rank.bench.ts`. `setup` builds the input outside the measuring window:

```ts
import { bench } from 'heisenbench/bench';
import { rank } from '../src/rank.ts';

bench('rank: twenty rows', ({ rows }) => rank(rows), {
	setup: () => ({
		rows: Array.from({ length: 20 }, (_, i) => ({ id: i, tags: ['a' + i, 'bb', 'c' + i] }))
	})
});
```

Commit it (a report records the commit it was counted at), and count it:

```bash
git init && echo node_modules > .gitignore
git add . && git commit -m base
npx heisenbench run bench/rank.bench.ts --out base.json
```

```
ok       rank: twenty rows  897 steps
```

Now change the code, here a second loop inside `score`, after the first one:

```ts
for (let i = 0; i < row.tags.length; i++) {
	s += 0;
}
```

Commit, and count again:

```bash
git commit -am pr
npx heisenbench run bench/rank.bench.ts --out pr.json
npx heisenbench diff base.json pr.json --repo .
```

```md
<!-- heisenbench:section -->
### Heisenbench: steps per function

**1** function changed in 1 case(s). Steps are exact counts, not timings.

| Case | Steps | Δ | Odds it shows on the clock |
| --- | ---: | ---: | ---: |
| rank: twenty rows | 897 → 1,417 | +520 (+58.0%) | 73% |

<sub>Odds it shows on the clock: how likely the time layer is to see this step change beyond noise, guessed from 475 timed changes (dataset v2). They were timed on one machine, so on another the odds can be off. Pass or fail never uses them.</sub>

By function:

| Case | Function | Self steps | Δ | Δ allocs | Δ bytes | Δ inclusive |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| rank: twenty rows | `src/rank.ts > score` | 620 → 1,140 | +520 (+83.9%) ≈ +21 ns; model +50 ns, likely +8.2 to +307 | 0 | 0 | +520 |

<details><summary>Where</summary>

| Case | | Line | Δ steps | Δ allocs | Δ bytes |
| --- | --- | --- | ---: | ---: | ---: |
| rank: twenty rows | new code | `src/rank.ts:11` | +400 | 0 | 0 |
| rank: twenty rows | new code | `src/rank.ts:12` | +120 | 0 | 0 |

</details>
```

`--repo .` lets the diff read `git diff` between the two reports' commits, so unchanged lines are
matched even when they moved, and changed lines are marked "new code". Without it, lines are
compared by number.

The first table is the case as a whole (58% more steps); the second is each changed function's
own steps (84% more in `score`). When no function changed, the section says so and then shows the
PR's own counts: the ten heaviest cases, the function and line with the most steps in each, their
growth class when the report has a growth section, and every case that grows faster than linear.
A bench file that did not load on one side is listed under "Did not run" with its error, and its
cases are left out of "New cases" and "Removed cases".

A repository's first PR, the one that adds the bench files, has a base with none. Count the PR's
bench files on the base's code for it:

```bash
npx heisenbench run bench/*.bench.ts --source-from "$(git merge-base origin/main HEAD)" --out base.json
```

Every counted file the base commit has is read as it is there (from git; the working tree is not
touched), and what only the PR has, like the bench files, from disk.

## Bench files

```ts
bench<T>(name: string, fn: (ctx: T) => unknown, options?: {
	setup?: () => T | Promise<T>;     // outside the window, before every run
	teardown?: (ctx: T) => unknown;   // outside the window, after every run
	scale?: (ctx: T, factor: number) => T; // for `heisenbench growth`, when the generic scaler cannot grow ctx
	grammar?: GrammarOption; // for `heisenbench search`: 'html', 'markdown', 'url', 'js', 'json', 'text', or { 'page.body': 'html' }
});
```

`fn` may be async. Each case runs three times: once to warm up and record IO, then twice measured.
The two measured counts must match exactly or the case is reported unstable. The bench file's top
level, `setup`, `scale` and `teardown` read the same clock and randomness the window does (from
2024-01-01, the same seed), so an input built from `Date.now()` is the same in every run.

### Private functions

The counting build appends one line to every module:

```ts
export const __heisenbench = { score };
```

with every top-level binding the module does not export. A bench file imports private functions
from it:

```ts
import { bench } from 'heisenbench/bench';
import { __heisenbench } from '../src/rank.ts';

bench('score: one row with three tags', ({ row }) => __heisenbench.score(row), {
	setup: () => ({ row: { id: 1, tags: ['a1', 'bb', 'c1'] } })
});
```

TypeScript does not know about `__heisenbench`. `heisenbench dts` writes the types, from the TS checker:

```bash
npx heisenbench dts src/rank.ts --out bench/__heisenbench.d.ts
```

```ts
// Generated by heisenbench: types of the `__heisenbench` export (private bindings) of each module.
export {};

declare module '../src/rank.ts' {
	namespace __heisenbench_private {
		export function score(row: Row): number;
	}
	export const __heisenbench: {
		score: typeof __heisenbench_private.score;
	};
}
```

With that file in the project, `tsc` checks the bench file like any other. ogygia regenerates it
before every run and keeps it out of git. Class `#private` methods are measured through their
public callers.

### Complexity contracts

A function can say how fast it may grow, in its doc comment:

```ts
/** @heisenbench linear in rows */
export function rank(rows: Row[]): number[] {
```

`heisenbench growth` keeps the curve of every contracted function a growth case runs, and
`heisenbench contracts src/*.ts --reports report.json` holds each contract against it: the declared
class or a cheaper one needs 90% odds, or the check fails with the class it measured, the exponent,
the sizes and the lines with the most steps at the largest size. A contract nothing measures fails
too. [layers.md](docs/layers.md#complexity-contracts) has the details.

### What a bench file can load

- TypeScript. Types are stripped, as Node does it. A module that stripping cannot run (`enum`,
  `namespace`, parameter properties) is compiled with the project's TypeScript, and its lines map
  back through the compiler's source map.
- Relative imports the way TypeScript projects write them. When Node cannot find one, the source
  file it names is tried: `./clone.js` loads `clone.ts` (`.mjs` loads `.mts`), and `./core` with
  no extension loads `core.ts`, `core.mts`, `core.js`, `core.mjs`, `core/index.ts` or
  `core/index.js`. Packages in `node_modules` resolve the way they ship, except that an import
  with no extension inside one is tried as `.js`, `.mjs` and `/index.js`, as a bundler does
  (Svelte component libraries built with `svelte-package` ship `./helpers`).
- Packages the way your bundler picks their build. Vite with the Svelte plugin resolves with the
  `svelte` export condition, a browser bundle with `browser`; Node with neither, so a package's
  `exports` can hand a bench another build than the app gets. `--conditions svelte` (or
  `svelte,browser`) adds them for the code under test, in every process the command starts.
  Heisenbench's own imports keep Node's conditions (its parser's `browser` build does not run in
  Node, which is why `NODE_OPTIONS=--conditions=browser` breaks it). The loader that applies them
  stays out of the `NODE_OPTIONS` the code under test reads, so a package that checks
  `process.env.NODE_OPTIONS` counts the same with `--conditions` as the user's own flags give it.
- A type imported without `type` (`import { Rule, apply } from './rules.js'`, where `Rule` is an
  `export type`). Node's type stripping keeps that import and the module would not link ("does
  not provide an export named 'Rule'"); a named import that nothing in the module reads is
  dropped instead, as `tsc` does. The module it names still loads.
- `import.meta.env`, as Vite defines it. `import.meta.env.DEV` reads `false`, as a literal that
  costs what a constant costs, in your code and in dependencies, in every build Heisenbench runs.
  The env is a production client build (`DEV: false`, `PROD: true`, `MODE: 'production'`,
  `SSR: false`, `BASE_URL: '/'`); `importMetaEnv` in the package's
  [`heisenbench.config.ts`](#importmetaenv) changes it
  ([how-counting-works.md](docs/how-counting-works.md#importmetaenv)).
- Path aliases, through the config's [`alias`](#alias). Anything else Node cannot load by itself
  (modules only a bundler serves, globals the code expects) through a preload: `--import <file>`
  (below), or the config's [`import`](#import).
- A bench file that throws, does not parse or defines no cases is reported on its own; the other
  files still run.
- `.svelte` components and `.svelte.ts` modules, compiled with the project's own Svelte (server
  output). Lines map back to the `.svelte` source. `--svelte client` compiles them as client
  output instead, and resolves with the `browser` condition, so `mount`, `hydrate` and
  `flushSync` from `svelte` work: a component's hydration and updates are counted. The DOM is the
  bench's to bring, from a preload (`--import bench/dom.ts`, putting happy-dom's `window`,
  `document`, `Node`, `Element`, `Text`, `Comment` and `Event` on `globalThis`); loaded there,
  before counting starts, the DOM's own work is not counted. One process compiles one way, so the
  server and the client benches are two runs; `--append` adds the second run's cases to the
  report the first wrote:

  ```bash
  npx heisenbench run bench/ssr.bench.ts --conditions svelte --out report.json
  npx heisenbench run bench/client.bench.ts --svelte client --import bench/dom.ts --out report.json --append
  ```

- Dependencies are counted like your own code, and reported under their package name and
  version: `acorn@8.18.0/dist/acorn.mjs > Parser`. Work a dependency does for your code is your
  code's work: ogygia's compiler case read 33 times less work after a fix while its wall time
  dropped 1.9 times, because Svelte's template parser, which calls acorn once per expression
  with the whole file, was not counted. Counted, the case grown to 100 times its input is 78%
  acorn (see [growth](docs/layers.md#growth)). `--deps none` counts
  your code alone, `--deps devalue,svelte` only those packages. CommonJS dependencies are
  counted the same way (`typescript@6.0.3/lib/typescript.js > <anonymous>~2726fa > createScanner
  > scan`, inside the bundle's wrapper function), and Node's
  > built-in modules are never counted: the built-ins they reach are priced where counted code
  > calls them.

### Config: `heisenbench.config.ts`

A package keeps its Heisenbench settings in `heisenbench.config.ts`, next to its package.json.
It is the only place they live; package.json holds none, so nothing about benches ships to npm
with the package (leave the file out of `files`).

```ts
import { defineConfig } from 'heisenbench/config';

export default defineConfig({
	benches: ['bench/**/*.bench.ts'],
	import: ['./bench/setup.ts'],
	alias: { '@': './src' },
	conditions: ['svelte'],
	define: { __DEV__: false, 'process.env.NODE_ENV': '"production"' },
	importMetaEnv: { SSR: true, VITE_API_URL: '/api' },
	cache: '.heisenbench-cache',
	outDir: 'reports',
	isolate: 'file',
	limits: { run: { timeoutMs: 600_000 } }
});
```

With that file, `npx heisenbench run` needs no arguments. Each key has its own part below.

- One config per run: the nearest `heisenbench.config.ts` at or above the run's root (`--root`,
  or the directory the command runs in without it). The search goes up no further than the top
  of the git repository (or the filesystem root outside git). That one config gives every setting
  of the run, for every file it loads and every process it starts; a config nearer to some file
  does not change how that file is built.
- The API works the same way: a function given a root (`runBenches`, `measureLayers`,
  `registerHeisenbench`, `engineHealth`, `runGrowth`, ...) builds the code with the config of that
  root, wherever the process runs. Two calls on two roots at once, in one process, each build
  with their own root's config, in every process they start. `runBenches`, `runGrowth`,
  `runSearch`, `replayRecords`, `registerHeisenbench` and `heisenbench/hooks` load the code in
  the calling process, so one process measures one root: whichever of them comes first holds the
  process, and a second root is refused. `runRecordedGrowth` and `runAudit` (unless given a
  growth report) load through `runGrowth`'s loader, and `calibrateWeights` (unless given points) through `runBenches`,
  so they hold the process too. One process also measures one call at a time: while one of
  `runBenches`, `runGrowth`, `runSearch`, `replayRecords`, `runRecordedGrowth`, `runAudit`,
  `calibrateWeights` or `calibratePrices` measures (with its timing children), a second of them,
  on any root, is refused at once; once the first ends, the next call runs as it would alone.
  `runAudit` given a growth report, `calibrateWeights` given points and `calibratePrices` given
  `step_ns` only start children or fit numbers, so they do not hold the process. Two cases the guard cannot see: a `heisenbench/hooks` thread
  started before another entry claimed a root (an earlier `module.register` of any loader) does
  not know that claim; and CommonJS code counted through the hooks never claims its root on the
  main thread (only counted ES modules do). `define_env` from
  `heisenbench/transform`, given no settings, has no root: it uses the settings of the Heisenbench
  command it runs under when there is one, else the config at or above the folder the process
  is in at the call, else the defaults. Of the keys, only `importMetaEnv` and `define` reach the
  API; the others go with their flags, which only the CLI has.
- Paths in the file are relative to the file.
- A flag on the command line replaces the key it matches; the two never merge: files given
  replace `benches`, `--import` replaces `import`, `--conditions` replaces `conditions`, `--cache`
  replaces `cache`, `--out` replaces `outDir`.
- No config file is fine: every setting has its default.
- The file is read as data, never run. Its default export (bare, through `defineConfig(...)`, or
  with `satisfies` / `as`) must be an object literal of literals (`JSON.stringify(<literal>)` is
  read as the literal's JSON text). Its `import` is never resolved,
  so `heisenbench` need not be installed where the file sits; `defineConfig` is only there for
  editor types (`HeisenbenchConfig`). `defineConfig` is also exported from `heisenbench` itself.
- A config that is not plain data, has an unknown key or a bad value is a usage error (exit 2)
  that names the file and the key, for every command, as is a package.json that still sets the
  old `heisenbench.importMetaEnv` field. `--help` works even then.
- The nearest config wins whole; configs higher up do not merge into it. In a monorepo, run each
  package from its own directory (or with `--root`) to use its own config.

#### `benches`

Globs of the bench files. `run`, `health`, `growth`, `search`, `audit`, `record` and `mutate`
count them when no files are given. Every file a glob matches is counted once, in the order of
its path from the config's directory, so every machine counts the cases in the same order.
Nothing inside `node_modules` matches. A glob that matches no file is an error that names it.

#### `import`

Files imported first, before any bench file, by every command that loads bench files (those
that take `--import`), and by every process those commands start. The same as `--import`, which
wins over it.

#### `alias`

Import specifiers the code under test resolves to other ones, the way the bundler does:
`{ '@': './src' }` sends `@/util/sum` to `./src/util/sum`. A key matches the specifier itself and
anything below it (`@` matches `@` and `@/x`, never `@scope/pkg`); a key ending in `/` matches
what starts with it. The longest key wins. A value that is `.` or `..`, starts with `./` or `../`,
or is an absolute path is a path, resolved like a relative import of the file that imports it (so
`@/util/sum` finds `src/util/sum.ts` or `src/util/sum/index.ts`, as `./util/sum` would). Any other
value is a package name (`vue/dist/vue.esm.js`, and `.hidden` too). It applies
to the commands that load bench files and every process they start. Heisenbench's own imports
are never aliased. There is no flag for it.

#### `conditions`

Export conditions the code under test resolves packages with, as `--conditions` sets them (see
[What a bench file can load](#what-a-bench-file-can-load)). `--conditions` wins over it.

#### `define`

Global names and dotted names replaced in the code under test, before it is counted, the way the
bundler's `define` does it: with `{ __DEV__: false }`, `if (__DEV__)` is `if (false)` and the code
inside it costs nothing.

- As in Vite and esbuild, a string value is JavaScript code. The string `production` is
  `'"production"'` or `JSON.stringify('production')`; `'production'` alone reads a global named
  `production`. A string must be one expression; anything more is an error that names the key.
  A name, a property read or a literal goes in as it is; any other expression goes in
  parentheses, so it stays one value (`'1 + 2'` in `x * __N__` is `x * (1 + 2)`).
- A number, boolean or null is its literal.
- `process.env['NODE_ENV']` and `process?.env?.NODE_ENV` match `'process.env.NODE_ENV'` too, and
  the longest key wins.
- Only a read of the global is replaced: a name the code declares itself (a parameter, a `let`,
  an import) is left alone where that declaration is in scope, and so are writes, property names
  (`x.__DEV__`) and labels. `{ __DEV__ }` becomes `{ __DEV__: false }`.
- A replacement shorter than what it replaces is padded with spaces, so no line or column moves.
- It applies in every build Heisenbench runs, to your code and to dependencies, ES modules and
  CommonJS alike, like `importMetaEnv`.
- A global the code reads that nothing defines is still a `ReferenceError`, so the case fails; it
  is never counted as cheap. `import.meta.env` is set with `importMetaEnv`, not here.

#### `importMetaEnv`

`import.meta.env` for the run's code, merged over the default (a production client build), see [What a bench file can load](#what-a-bench-file-can-load) and
[how-counting-works.md](docs/how-counting-works.md#importmetaenv).

#### `cache`

The directory `run` and `growth` keep their cache in, as `--cache` sets it (see
[Counting only what changed](#counting-only-what-changed)). `--cache` wins over it. There is no
flag that turns a configured cache off for one run.

#### `outDir`

The directory reports go to when no `--out` is given, made if it is missing: the report of `run`,
`health`, `growth`, `search`, `audit` and `contracts` (`heisenbench-report.json`, so the layers
still write into one report), `time` (`heisenbench-time.json`), `prove`
(`heisenbench-prove.json`), `receipt` (`heisenbench-receipt.json`) and `gate`
(`heisenbench-gate.json` and `heisenbench-gate.md`). `--out` (and `--md` for `gate`) wins over it.

#### `isolate`

`'file'`: `run` counts each bench file in a process of its own, one file after another, so
nothing one file leaves behind (a global, a patched built-in, a heap that grew) reaches the next.
The report is the one `run <file> --append` per file writes, byte for byte. It is built in a
scratch directory beside `--out` and moved into place at the end, so a file that stops early
never leaves an older report behind as if it were this run's. The run fails when any file has a
case that failed or did not load. Only `run` isolates; there is no flag for it.

#### `limits`

How long a command may run, per command: `{ run: { timeoutMs: 600_000 } }` (any command,
`affected` too). A command with a
limit runs in a child process. Past the limit it is stopped with every process it started,
whatever process group each one is in (Heisenbench's own layer children run in groups of their
own), and it fails with a message that names the key. Each process is stopped first, so it
cannot start another, and then killed. With `isolate: 'file'`, each bench file of `run` has the
limit, and a file stopped at it is in the report as a load error that names the limit; the other
files still count. The same tree is killed when the command is stopped with Ctrl-C, and when the
supervising command is killed outright (`kill -9`): the limited command watches it from a thread
of its own, so a run that blocks its main thread still goes. On that path the limited command's
own process is not stopped first (a thread cannot stop its own process and keep running): it runs
on while the tree is read, and a detached process it starts after the last read is missed and
can survive. On Windows, the tree is killed with `taskkill /T`. A process whose parent
exited before the limit tripped no longer hangs from the tree, and is reached only through its
process group.

`limits.pr.timeoutMs` is the limit of a whole `pr` call. It runs in the process that called it:
past the limit no bench file starts, the ones running are stopped, and the call fails with
`LIMIT_EXCEEDED`. Each bench file `pr` runs has `limits.run.timeoutMs` from its own side's config,
or 600000 ms without one.

#### `pr`

`{ install: 'pnpm install --offline' }`: the command `pr` runs in each tree it writes from git,
through the shell, in the folder of the nearest lockfile (or the tree's top without one). Without
the key, the lockfile picks the command.

#### `tests`

`{ command: 'pnpm vitest run' }`: the project's tests, for `gate`. The command runs through the
shell from the root, with `HEISENBENCH_RECORD` (a JSON file of the functions no bench ran,
`module -> [paths]`) and `HEISENBENCH_RECORD_OUT` (a directory for sample files) set. A test
config that reads them records those functions' inputs and outputs (the
`heisenbench/coverage` recorder plugin, `heisenbench_record_plugin`), one sample file per test
process. Without the key, only benches measure.

#### `unmeasured`

The measurement-source gate (`gate`): `sources`, globs of the files whose every function needs a
measurement source (relative to the config's directory, like `benches`; a glob that matches
nothing is an error), and `exempt`, the functions it leaves alone, each with a reason:

```ts
unmeasured: {
	sources: ['src/**/*.ts'],
	exempt: [{ id: 'src/boot.ts > start', reason: 'runs once at startup' }]
}
```

An exemption's `id` is a function as reports name it, or its place without the shape hash
(`src/lib.ts > total > reduce:0`), which covers every function there. It covers the functions
nested in it too, unless `nested: false`. A reason is required.

## From code

`run`, `diff` and `affected` do what `heisenbench run`, `heisenbench diff` and
`heisenbench affected` do, from a script. A consumer never needs to spawn the CLI.

```ts
import { run, diff, affected, HeisenbenchError } from 'heisenbench';

const report = await run({
	root: 'packages/app',
	benches: ['bench/**/*.bench.ts'],
	filter: 'sort',
	isolate: 'file',
	limits: { run: { timeoutMs: 600_000 } },
	signal: AbortSignal.timeout(900_000),
	onEvent: (e) => {
		if (e.type === 'case') console.log(e.name, e.status, e.steps);
	}
});
const d = await diff(baseReport, report); // d.findings, d.markdown, every section of diff --json
const a = await affected({ root: 'packages/app', base: 'origin/main' }); // a.benches, a.packages
```

- Each call runs in a child process Heisenbench owns. The process that calls it is never
  instrumented: it loads no code under test and patches nothing.
- The options are the keys of `heisenbench.config.ts` and the flags of the command, in camelCase
  (`timeMs` for `--time-ms`). The config is read from `root`, as the CLI reads it, and an option
  replaces the config's key of the same name (it is never merged into it). Relative paths, in
  the config keys and in `files` and `out`, are from `root`.
- `run` resolves with the report, the same object the JSON file holds. Without `out` (or the
  config's `outDir`) it writes no file. Failed and unstable cases are in the report; the promise
  rejects only when there is no report to give.
- `diff` resolves with what `heisenbench diff --json` writes, plus `markdown`, the section it
  prints. Both are equal to the CLI's, byte for byte.
- A case is its bench file plus its name: two bench files may each have a case called `small`.
  So in the diff JSON every `cases[]`, `findings[]`, `changes[]`, `renames[]`, `packages[]` and
  `summary[]` row carries `file` next to its case name; `unstable`, `failed`, `missing.base`,
  `missing.pr` and `measure.time_led` list `{ file, name }`; each `cases[]` row carries its own
  `odds` (`feel` says only which model guessed them); and `measure.ns` and `measure.ranges` are
  keyed `file > case > module > function`. The markdown shows `file > name` only where two files
  share a case name. Blame's `groups[]` carry `files[]` beside `cases[]`, its `ambiguous` list
  names a case as `file > name` when the diff row has a file, and `mutate`'s `failed_cases` lists
  `{ file, name }`. The time comparison (`heisenbench-time.json`, the `TimeComparison` type that
  `diff({ time })` reads) lists `missing.base` and `missing.pr` as `{ file, name }`, and each of
  its `errors[]` carries `file`.
- `affected` resolves with what `heisenbench affected --json` writes
  ([which benches a change reaches](#which-benches-a-change-reaches)). It takes `root`, `base`,
  `head`, `signal`, and the config keys it reads: `benches`, `alias`, `conditions` and `limits`.
- `onEvent` gets `start`, then `file` and `case` events as they happen, and `output`: the text
  the child wrote, Heisenbench's lines and whatever the bench code printed. Order is exact within
  `output` and within the other events, not between them. An `onEvent` that throws stops the run
  like an abort.
- One error type, `HeisenbenchError`, with a `code`: `INVALID_OPTIONS`, `INVALID_CONFIG`,
  `INVALID_REPORT`, `ABORTED`, `LIMIT_EXCEEDED`, `PROCESS_EXITED` or `FAILED`. Its message is
  the line the CLI prints for the same failure.
- When the promise settles, every process the call started has ended. If `signal` aborts before
  the promise settles, the call's whole process tree is killed and the promise rejects with a
  `HeisenbenchError` whose code is `ABORTED`. Past `limits.run.timeoutMs` (`limits.diff` for
  `diff`, `limits.affected` for `affected`) the tree is killed the same way, and the promise rejects with `LIMIT_EXCEEDED`. A child
  that ends before it sends its result (killed from outside, out of memory) rejects with
  `PROCESS_EXITED`, never with a report. So does one whose bench code calls `process.exit` before
  the report is written, whatever the exit code: a file already at `out` is never read as this
  call's. If the calling process exits, or is killed, the call's processes go with it.
- The child's stdin is empty (`ignore`) under `run` and `diff`; under `heisenbench run` bench code
  reads the command's stdin, as it always has.
- Bounds (formal/README.md, model 2): a process whose parent and process group leader both
  exited before the tree is read is missed (issue #43), and a detached process started by a
  child that was killed from outside cannot be found. Bench code that replaces `process.emit` or
  `process.reallyExit`, or starts a process from a worker thread while the child ends, can get
  past the rest. Not on Windows: there a child kills nothing below it when it ends by itself.
- File descriptor 3 is the child's channel to the caller. A bench that writes on fd 3 writes on
  that channel, not on a file of its own: a line that is not a message fails the call
  (`FAILED`; `heisenbench run` prints the same message and exits 1), and a well-formed message
  written there is not seen as forged. Without `isolate`, which file wrote the line is not known,
  so the report is not kept: `out` is left as it was before the call. If `out` could not be read
  before the call, it cannot be put back, so it is left as it is: it may hold this call's report,
  which must not be trusted, and stderr says so. With `isolate: 'file'`, the file whose process
  wrote the line is a load error in the report, whatever it counted is left out, and the other
  files still count.
- Calls may run at once: each has its own processes. Two calls that write the same `out` or use
  the same `cache` directory can race (issue #42), as two CLI runs can.
- `runBenches` stays as the low-level API: it counts in the calling process.

### `gate`

`gate` is the measurement-source gate in one call, and `heisenbench gate` is the same from the
command line. It needs `unmeasured.sources` in the config (or the options).

```ts
import { gate } from 'heisenbench';

const g = await gate({ root: 'packages/app', strict: true, base: 'origin/main' });
if (!g.pass) console.log(g.markdown); // g.failures, g.new_unmeasured, ... as the JSON report
```

- Its steps, one after another, each in a process of its own: count the benches (`run`, with the
  config's `benches`, `isolate` and `limits.run`), take stock of every function of the sources,
  run `tests.command` with the recorder on for the functions no bench ran, replay what it
  recorded (inputs that give the same output again measure the function), and take stock of the
  base commit's sources. A step with nothing to do (no `benches`, no `tests`, nothing to record
  or replay, no source outside a submodule) is skipped.
- The base is `base` (`--base`), else the merge base of HEAD and `origin/HEAD`. Each tree is
  read with its own config. The base's files are chosen with the same globs, from the same
  folder, as the tree's, outside the root too, whatever the current folder. A file git moved
  (`git mv`, staged or committed) keeps its functions old. Files inside a git submodule are left
  out of both trees (a submodule nested in it too), and `skipped_submodules` names each submodule
  that held a source file, as a path from the repository's top, sorted (the Markdown names them
  only when there is one). Which folders are submodules comes from the tree's git index: a
  submodule on the base that is plain files on HEAD reads as new and is not named, and a folder
  that becomes a submodule on HEAD drops out of both. When git cannot read the index, nothing is
  left out, so a submodule's functions read as new and the gate fails. A git repository inside
  the tree that is not a submodule is read like any folder. A base that cannot be read (no git, a ref that names no commit, a
  commit a shallow clone lacks, a file a partial clone lacks, a config that does not read) is
  `unknown` with the reason: unmeasured functions are then `unknown_base`, never old, and the
  gate fails. With nothing unmeasured, it passes.
- It fails on a new function with no measurement source and no exemption, on a function with a
  complexity contract and none, on a new file it cannot read, and on an unknown base. With
  `strict` (`--strict`) it also fails on functions unmeasured on the base already, on
  exemptions that name no function, on bench cases that threw or counted differently on their
  two runs (`stable: false`), on bench files that did not load, and on a test command that
  failed or recorded nothing. An exemption whose function is measured now is listed (remove
  it), never failed. So is an exemption in a file Heisenbench could not read
  (`exemptions.unknown`): the gate cannot tell whether it is still needed.
- It resolves with the report (schema `heisenbench-gate/1`) and its `markdown`, `pass: false`
  included. `out` and `md` (`--out`, `--md`, else `heisenbench-gate.json` and `.md` in
  `outDir`) get the report and the Markdown, each written whole or not at all.
  `heisenbench gate` prints each step, then the Markdown, and exits 1 when the gate fails.
- `onEvent` gets the `run` step's events, `output` from every step (the test command's too), and
  `{ type: 'step', step, status: 'start' | 'done' }` around each step.
- When the promise settles, every process the call started has ended, the test command's whole
  tree among them. If `signal` aborts (or `limits.gate.timeoutMs` passes) between two steps, no
  later step starts. If `signal` aborts before the promise settles, the running step's whole tree
  is killed and the promise rejects with `ABORTED` (`LIMIT_EXCEEDED` for the limit, which counts
  the whole call). Bound (formal/README.md, model 3): a process the test command starts detached
  and leaves running when it exits by itself is not found.

The CLI's `run` and `diff` are these functions: `heisenbench run` always counts in a child of its
own, which writes to the terminal and reads stdin as before. That child takes every process it
started with it when it ends, detached ones too, and ones its bench code starts in an `exit`
listener.

### `pr`

`heisenbench pr --base origin/main` (and `pr({ base: 'origin/main' })`) counts a change in one
call: it prepares the base tree, picks the bench files the change reaches, counts each one on both
sides, several at once, and writes `result.json` and a `section.md` that fits in a PR comment.

```ts
import { pr } from 'heisenbench';

const r = await pr({ root: 'packages/app', base: 'origin/main', out: 'heisenbench-pr' });
// r.files: each bench file on each side, with its status; r.diff: what diff --json gives;
// r.markdown: section.md
```

- The base is `merge-base(base, head)`. The head is the working tree as it is when `head` (default
  `HEAD`) is its commit; `head.dirty` says it has changes not committed (the out folder aside).
  Any other commit is written from git like the base. A tree written from git is a throwaway
  repository in the temp folder that reads this one's objects: this repository gets no worktree,
  ref or index change. `--base-dir` uses a checkout of the merge base that is already installed.
- Each tree written from git is installed first: `pr.install` from the config, run in the folder
  of the nearest lockfile, or the lockfile's own command (`pnpm install --frozen-lockfile
  --prefer-offline`, `npm ci`, `yarn install --frozen-lockfile` for yarn 1 and `yarn install
  --immutable` for yarn 2 and later, `bun install --frozen-lockfile`); no lockfile, no install. A
  failed install leaves that side's files `failed`, never counted. git's repository variables
  (`GIT_DIR`, `GIT_INDEX_FILE`, ..., as a git hook sets them) are left out of every git call, install
  and count in the trees, and no git hook runs there.
- Each side reads its own commit's config for its bench files and `limits.run`. The options' config
  keys replace the config's on both sides. `limits.pr` and `pr.install` come from the working
  tree's config.
- Writes `result.json` (schema `heisenbench-pr/1`), `section.md`, and the two sides' merged
  reports `base.json` and `head.json` into `out`; without `out`, `pr()` writes nothing. The CLI's
  default is `heisenbench-pr` in the `outDir` of the config at `--root`, else in the root.
  `result.json`'s `diff` is what `heisenbench diff --json` gives, with a schema of its own
  (`schema: 'heisenbench-diff/1'`, `DIFF_SCHEMA`), so it can change version without
  `heisenbench-pr/1` changing. `heisenbench-diff/1` is the shape above: every row carries its
  case's `file`, case lists are `{ file, name }`, and `measure` is keyed
  `file > case > module > function`. Two bench files with a case of the same name are two cases
  on each side. The temp folder with the trees is removed when the call settles,
  and when the CLI is stopped with Ctrl-C or SIGTERM. `heisenbench pr` prints each step, then the
  section, and exits 0 when every picked file was counted on both sides, 1 when one was not (or
  the call failed), and 2 on bad options or config.
- First, `affected` reads the two commits. When it saw the whole change (`complete`), only the
  bench files the change reaches run (`selection.mode: 'affected'`), and the others are in
  `selection.skipped` with why; a bench file it did not judge runs. When it reaches none, no tree
  is written and nothing installs. Every bench file runs (`selection.mode: 'all'`, and `why`)
  with `--all`, when the working tree has changes not committed (`affected` reads only commits),
  when `affected` is not complete, and when it fails; only a stop fails the call.

- At most `jobs` bench files run at once (default: the cores less one). Each file on each side is
  a job in a child of its own, with `limits.run.timeoutMs` as its own limit (10 minutes when the
  config sets none). `--budget-ms` is how long the counting may take in all.
- Every picked bench file is in `files` once for each side, with one status: `ok`, `no-cases`,
  `failed`, `stopped` (past its own limit, or running when the budget ran out) or `budget` (not
  started before the budget ran out). A file is `ok` only when its own run sent its report before
  its limit passed and before anything stopped it. A file that was not counted is never a file
  with no change: it is listed in `section.md` and is a load error in its side's report.
- The result is merged only after every file has ended, in the order of the files, never the
  order they finished in. So `result.json` and both reports are the same bytes for any `jobs`,
  and a message that names a file in a tree written from git names it without the temp folder.
- No bench file starts after `signal` aborts, after `limits.pr.timeoutMs` passes, or after the
  budget runs out.
- When the promise settles, every process the call started has ended, and the base tree it wrote
  is gone. The base tree is removed only after every process that could read it has ended.
- If `signal` aborts before the promise settles, every process is killed and the promise rejects
  with `ABORTED`, even when the budget ran out first. Past `limits.pr.timeoutMs` the same happens,
  and the promise rejects with `LIMIT_EXCEEDED`.
- `section.md` is at most `--max-chars` characters (default 60,000; GitHub allows 65,536 in a
  comment). Over that, whole parts are left out from the least important up (bytes, leaks and
  time; packages; Where; the case notes), then the last part left out comes back with rows
  dropped from its end, if some of it fits. A cut section always says what it left out.
- Bounds (formal/README.md, model 4): each job's processes end as model 2 says, with its bounds.
  A caller that is killed, or exits, while the call runs leaves the base tree in the temp folder.

## CLI

`heisenbench --help` prints every command with its flags. Each command reads bench files or reports and
writes JSON; `diff` and a few others also write markdown.

| Command                                                                                | What it does                                                                                                                                   |
| -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `heisenbench run <bench files>`                                                        | Count every case. `--measure time,bytes,leaks` (or `all`) adds the plain-build layers to the same report.                                      |
| `heisenbench run <bench files> --cache <dir>`                                          | Count only the cases whose code or inputs changed; reuse the rest. `--cache-verify n` counts n reused ones again.                              |
| `heisenbench diff <base.json> <pr.json>`                                               | The markdown section: changed functions, lines, engine and growth changes. `--time`, `--weights` add their tables.                             |
| `heisenbench blame <base.json> <pr.json> --root <dir>`                                 | The smallest set of the PR's hunks that makes each regressed case slower, by recounting trees with hunks undone.                               |
| `heisenbench upgrade <base.json> <pr.json> --root <dir> --base-root <dir>`             | The PR's code counted with each side's install: what its dependency upgrades cost, on the package's own lines.                                 |
| `heisenbench upstream draft <upgrade.json>`                                            | An issue for the upgraded package's maintainers: a standalone repro timed on both versions, the counts, the line.                              |
| `heisenbench mutate <bench files> --root <dir> --list <sources>`                       | Plants slowdowns that keep the output in every function; scores what the cases catch, a case for each miss.                                    |
| `heisenbench history <file>[:<function>] --reports <dir>`                              | `git blame` for steps: the commit that last changed each line's cost, by how much; a timeline per function.                                    |
| `heisenbench gc --root <results dir> [--drop policy.json] [--dry-run]`                 | Drops the run files a retention policy names, then every shard no kept run file lists; deletes nothing when any file is unreadable.            |
| `heisenbench dts <source files> --out <file>`                                          | Types for `__heisenbench`.                                                                                                                     |
| `heisenbench affected --base <rev> [--head <rev>]`                                     | The benches and workspace packages a change reaches, each with its reasons; one it cannot see through is `unknown`.                            |
| `heisenbench receipt <bench files> --package <tarball \| name@version>`                | A release's receipt: the published tarball counted in a scratch tree, each case in a process of its own, with everything the counts depend on. |
| `heisenbench verify-receipt <receipt.json> <tarball>`                                  | Counts the tarball again the way the receipt was made: `matches`, or the first case that differs.                                              |
| `heisenbench registry <receipts> --out index.html`                                     | A static page comparing receipts: each package across versions, and packages with each other.                                                  |
| `heisenbench health <bench files>`                                                     | Engine health section: tiers, deopts, inline-cache states.                                                                                     |
| `heisenbench growth <bench files>`                                                     | Steps at 1x, 10x, 100x the input, the fitted curve class and the odds of each shape.                                                           |
| `heisenbench growth --recorded <dir>`                                                  | Growth of every function a recorded test run called, over its real input sizes: no `scale` needed.                                             |
| `heisenbench record <bench files> --targets <file>`                                    | Every bench case run once with the input recorder on: more recorded calls, at bench sizes.                                                     |
| `heisenbench contracts <source files> --reports <a.json,b.json>`                       | Each `@heisenbench` complexity contract held against the growth the reports measured; exit 1 when one fails.                                   |
| `heisenbench search <bench files>`                                                     | Edits the input by its grammar toward the most steps per unit; shrinks, grows 1x to 8x, blames lines.                                          |
| `heisenbench prove <module> <function> --candidate <file>`                             | Accepts a faster version only when it behaves the same on every input and costs fewer steps.                                                   |
| `heisenbench time <bench files> --base <dir> --pr <dir>`                               | Times both trees in one process, in turns, and judges them by the no-overlap rule.                                                             |
| `heisenbench audit <bench files>`                                                      | Times the cases at every growth size; names a price whose steps grow unlike the time.                                                          |
| `heisenbench weights <app reports>` / `heisenbench coverage <app reports> --app <dir>` | Real-app weights per function; which functions the app scenarios reached.                                                                      |
| `heisenbench weights import <profiles>`                                                | Weights of real traffic from production profiles; `diff --weights` then ranks findings by CPU time per day.                                    |
| `heisenbench gate [--strict] [--base <ref>]`                                           | The measurement-source gate in one command: benches, sources, a recorded test run, replay, the base commit; exit 1 when it fails.              |
| `heisenbench pr --base <ref>`                                                          | A change counted in one command: both trees, each bench file on both sides at once, compared; `section.md` capped to fit a PR comment.         |
| `heisenbench inventory`, `heisenbench replay`, `heisenbench unmeasured`                | The measurement-source gate: every function, what measures it, and a failure for new ones that nothing measures.                               |
| `heisenbench calibrate prices\|points\|agree\|weights`                                 | Fit built-in prices and step-to-time weights on a quiet machine, and check that two calibrations agree.                                        |
| `heisenbench verify`                                                                   | Run every planted case of every layer and check Heisenbench flags exactly the planted ones.                                                    |
| `heisenbench feel train\|check`                                                        | Fit the odds a step change shows on the clock; `check` fits `feel.json` again, byte for byte.                                                  |

`health`, `growth`, `search`, `audit` and `contracts` write their section into the report given by `--out`, so
one JSON file per commit holds everything `diff` needs.

A bench file that does not load (it throws on import, or imports a module that is not there) fails
the command that read it, never quietly makes the run smaller: the command exits 1 and its report
names the file and the error (`load_errors` in `run`; `failed` in the `growth`, `search`,
`recorded_growth` and `contracts` sections). The files that load are still counted. `contracts`
fails too when a report it reads has a file that did not load, `record` and `prove --bench` fail
when a bench file does not load, and `coverage` lists and fails on a package module it cannot read.

A plain-build layer that runs but cannot place what it sampled (real bytes or a leak in the
project's code outside `--root`, such as a sibling package of a pnpm workspace) gives that case no
result for the layer and says why in the case's `measure.notes.<layer>`: the result is unknown,
never a measured 0, an elided allocation or "no leak". A note is not a failure; `run` still exits 0
([layers](docs/layers.md)).

### Counting only what changed

Counts are the same on every run, so a case whose code and inputs did not change need not be
counted again. With `--cache <dir>`, `run` and `growth` key each case by a hash of what it ran and
read: the functions it entered in every module (comments and the bodies of functions it never
entered left out), the files it read, the prices, Heisenbench itself and Node. A case whose key is
in the cache is reused, its lines moved to where the code is now; the rest are counted and added.

The quick start's two cases, after a second loop is added to `rank` (which `score`'s case does
not run):

```
counting rank: twenty rows: src/rank.ts changed
ok       rank: twenty rows  1081 steps
reused   score: one row with three tags  31 steps
cache    1 reused, 1 counted
```

On ogygia's 62 cases (M4 Max, the 12 bench files one after another): 15.0 s to count them all,
2.9 s with a warm cache (Node starting 12 times; no file loads), 4.0 s after a change to the
router's `match_one` (the 2 cases that run it counted again). A comment-only change counts
nothing. `--cache-verify n` counts n reused cases again and fails the case, as a cache bug, if
the recount differs. [How counting works](docs/how-counting-works.md#counting-only-what-changed)
has the key, part by part, and what it assumes.

### Which benches a change reaches

`heisenbench affected --base origin/main` reads the change from the merge base of `--base` and
`--head` (default `HEAD`) to the head, as a pull request's, and says which bench files (the
config's `benches`) and workspace packages it reaches, each with its reasons. `--json` prints the
JSON (schema `heisenbench-affected/1`), and `--out <file>` writes it. It exits 0 whatever the
answer.

```
affected   bench/rank.bench.ts  src/rank.ts modified, through bench/rank.bench.ts > src/rank.ts
unaffected bench/score.bench.ts
affected   package app  src/rank.ts modified
1 of 2 benches affected, 0 unknown; 1 of 1 packages affected, 0 unknown; 0 changed file(s) unreached; complete (1 changed file(s) from 3f2a9c1d0e4b to 8b7e6d5c4a3f)
```

- Everything is read from the two commits, never the working tree, the config included: the
  base graph uses the `heisenbench.config.ts` of the merge base, and the head graph the head's
  (its `benches`, `alias`, `conditions` and `import`). A key given to `affected()` inline
  replaces that key on both sides. A config that does not read at a commit fails with
  `INVALID_CONFIG`, naming the file and the commit: without it, that commit's benches are not
  known. The one exception is `limits.affected`, how long the command may run: it is read from
  the working tree's config (or `affected()`'s `limits`), so a working-tree config that does not
  read stops the command with a clear error.
- The import graph of each commit is read without running anything: static imports,
  `export ... from`, `import()` and `require()` of a literal string (also a `require` made by
  `createRequire(import.meta.url)`, where `createRequire` is imported from `node:module`),
  `new URL('./x', import.meta.url)`, and the `<script>` blocks and markup `import()` of `.svelte` files. `import type` and
  `export type ... from` never load a module, so they are left out. Imports resolve the way
  `run` resolves them: the config's `alias` and `conditions`, package `exports` and `imports`,
  a workspace package by its name, and `./x.js` or `./x` for `x.ts`. A `require` follows Node's
  CommonJS order (`./x` is `x.js`, then `x.json`, even next to an `x.ts`), as it does under
  Heisenbench's loader. A symbolic link git tracks is followed to its file.
- A changed file reaches every bench that imports it, through any chain of imports, in either
  commit's graph (the base's for a file the head deleted). Each reason has the shortest chain,
  from the bench to the cause.
- A changed package.json reaches every file under it when `name`, `type`, `main`, `module`,
  `browser`, `exports`, `imports` or `workspaces` changed, and the files whose import of a
  dependency it declares (the nearest package.json at or above the file that names it, as the
  resolver finds it) when that dependency's version changed. `overrides`, `resolutions` and the
  `pnpm` fields that pick versions, a lockfile, or a `pnpm-workspace.yaml` key other than
  `packages` reach every file below them that imports a registry package (`rule: 'coarse'`:
  which versions moved is not read yet). A changed `heisenbench.config.ts`, or a file its
  `import` preloads, reaches every bench.
- `require` is read from an allow list. Read: a direct call of `require` or of a
  `createRequire(import.meta.url)` result with a literal. Quiet, because they load nothing:
  `typeof require`, `require.resolve()`, `require.main` or `require.cache` only tested
  (`require.main === module`), `module.exports` and `exports`, the plain data and methods of
  `process` (`process.env`, `process.on(...)` as a statement, also on `process` imported from
  `node:process` under any name), and `globalThis.<name>` for a name that holds no loader.
  Everything else that could load code is unknown, with its file and line: any other use of
  `require`, `module`, `process` or `globalThis` (kept as a value, passed, destructured, a
  computed key), `process.mainModule`, `process.getBuiltinModule` (also imported from
  `node:process`), any use of `node:module` but `createRequire`, a `.require()` or `._load()`
  call on any object, `eval`, `Function`, `x.constructor` called or kept, `arguments` outside a
  function, and an import of `node:vm`, `node:inspector` or `node:repl`. A local variable of the
  same name (`for (const module of list)`) is not the global. In a file that may run as
  CommonJS (any file but `.mjs`, `.mts` and a Svelte `<script>`), a top-level `var` or function named `require`,
  `module`, `exports`, `__filename` or `__dirname` is the module's own name, not a local.
- Code that hides how it loads files on purpose is not seen. A reader that does not run the code
  cannot follow reflection (`Reflect.get(f, 'constr' + 'uctor')`, a destructured
  `constructor`), `f.caller`, a Worker given source text (`eval: true`), tricks with where a
  `var` is scoped, and the like. Such a bench can read as `unaffected`
  ([#112](https://github.com/PuruVJ/heisenbench/issues/112)).
- What it cannot see is told, never taken as "not affected". A bench or package that no change
  reaches, but whose graph has an import it cannot follow (a computed `import(x)`, a form the
  `require` allow list does not read, an import of no file in the commit, a preload outside the
  repository, a package no package.json declares, a file that does not parse, a symbolic link out of the repository, a
  `.vue` file), is `unknown`, with the file and line. A changed file no bench and no package was
  seen to reach (a fixture read with `fs`, a README), or a code file nothing imports (a Worker
  started by path), is listed in `unreached`. Either sets `complete` to false. Besides code that hides its loads (above), one miss remains:
  a file some module imports that a bench also loads by path at runtime (a Worker, `fs`) is
  counted only through its imports.
- `unknown` is worked out on the head graph only. That is enough: for an import it cannot see to
  hide a path only the base graph has, a file on that path changed or one of its imports went
  elsewhere, and either already makes the bench `affected`.
- A bench at the base that is no bench at the head, or a workspace package the head no longer
  has, is `removed`.
- It needs the history down to the merge base: in a shallow clone (`fetch-depth: 1`) it fails
  and says to fetch more.

### History blame

With one report per commit of main, `heisenbench history <file>[:<function>] --reports <dir>`
prints the file the way `git blame` does, with each line's steps per call today, the commit that
last changed its cost and by how much in front, then each function's timeline. A line is followed
back through moves (`git blame -M -C`), renames of its function and edits that keep it
recognisable. On ogygia's compiler, the walk lines of `transform.ts` name #186:

```
steps/call  last change      Δ steps                   line
    111.56  01dc5b99 (#186)  -89% (-3,096,628.23)      1048  			for (const k of Object.keys(node)) {
     30.28  01dc5b99 (#186)  -89% (-840,828)           1049  				if (k === 'start' || k === 'end' || k === 'loc') continue;
```

Slow creep (the nightly trend) says when a case's total moved; history says which line and which
commit. [layers.md](docs/layers.md#history-blame) has how lines are followed and what a change
leaves out.

`calibrate`, `verify` and `feel` run only in a clone of this repository. The npm package does not
ship the calibration corpus, the training dataset or the planted cases, and from npm these
commands say so and stop. It does ship the fitted `feel.json`.

Every command that loads bench files (`run`, `health`, `growth`, `search`, `audit`, `time`,
`blame`, `mutate`, `record`, `prove`) takes `--import <file>[,<file>]`: a preload imported before the
bench files, in that process and in every process it starts (engine health, time, real bytes
and leak children, blame's and mutate's recounts). A preload that registers a resolve hook
([`module.registerHooks`](https://nodejs.org/api/module.html#customization-hooks)) maps the
imports only a bundler knows, like ogygia's `virtual:ogygia/*` and `$app/*`:

```ts
// bench/preload.ts
import { registerHooks } from 'node:module';

registerHooks({
	resolve(specifier, context, next) {
		if (specifier.startsWith('~/')) {
			return next(new URL(`../src/${specifier.slice(2)}`, import.meta.url).href, context);
		}
		return next(specifier, context);
	}
});
```

```bash
npx heisenbench run bench/*.bench.ts --import bench/preload.ts
```

It is the same as `NODE_OPTIONS=--import=./bench/preload.ts`, which works too.

Exit codes: 0 when everything ran, 1 when a case, a bench file or a layer failed (the report
says which), 2 when the command line is wrong. Errors are one line; `--debug` adds the stack.
A case or a bench file that throws keeps where it threw: the line says `(at helper
(src/lib.ts:7:34))`, the report keeps the frames of the code under test (`error_stack` of the
case, `stack` of a load error), and `--debug` prints them all. Ctrl-C stops the run and every
process it started.

## The PR comment

Every ogygia PR gets one benchmark comment, found by `<!-- ogygia-benchmarks -->`. Heisenbench owns the
`heisenbench` section and the app benchmark owns `apps`. Each rewrites only its own section, so Heisenbench can
post first (it counts from source and needs no published preview) and the app benchmark fills its
part when it finishes.

For a PR, Heisenbench checks out the PR commit and the commit it branched from, finds the bench files
whose import graph reaches a changed file, and on both trees counts them, checks engine health and
grows the cases that declare a scaler. Then it times both trees in one process. A push to ogygia's
main and a nightly run count every bench file with every layer. Results go to the `results` branch
of [ogygiajs/bench](https://github.com/ogygiajs/bench) under `heisenbench/`. [docs/ci.md](docs/ci.md) has the details, and
[docs/sample-comment.md](docs/sample-comment.md) is a real comment.

The step table shows any change, down to one step: counts do not need a noise floor. The time table
uses one.

Another repository gets the same comparison on its PRs from one workflow file:
[docs/ci-any-repo.md](docs/ci-any-repo.md) has it, about 80 lines, with the first PR and the
read-only and comment jobs handled.

## Reading the numbers

**A step** is one simple operation: a property read, a comparison, an assignment, an arithmetic
op. A call costs 4, `new` 6, an `await` 20. A block's price is the sum of its operations. In `score`
above, the block before the loop costs 10 (an assignment, a property read and starting a `for..of`
at 8) and the loop body costs 7. Twenty rows of three tags: 20 × 10 + 60 × 7 = 620 steps.

**Built-ins** are priced by the size they work on, from a calibration on one machine.
`Map.prototype.get` is 24.5 steps; `Array.prototype.sort` is 66 n log n. Prices are binary
fractions, so a count can have a fraction: the `.13` in the example above is `.125`, rounded for
display. Counts are still exact.

**The ns next to a Δ** (`≈ +21 ns`) is an estimate: the change in each kind of operation times its
fitted cost in ns. It is not a measurement. Only the time layer measures.

**The odds it shows on the clock** (`73%` above) are a bet from a small model fitted on timed
changes: of step changes like this one, how many the time layer saw beyond noise. They were
timed on one quiet 4-core runner, and pass or fail never uses them. This one is a bet the model
loses: that very loop never showed on the clock, as the engine makes it nearly free.
[docs/feel-odds.md](docs/feel-odds.md) has the model, its held-out scores and where it is weak.

**The model next to the ns** (`model +50 ns, likely +8.2 to +307`) is a second estimate with a range,
from small boosted trees trained on measured changes (`ranges.json`,
[docs/calibration.md](docs/calibration.md#ranges-steps-to-ms-with-a-range)): on held-out commits,
80% or more of measured times fell inside the range. It never changes a verdict.

**The same code with the same input always counts the same.** Inside the measuring window:

- `Date`, `performance.now` and `process.hrtime` read a clock that starts at 2024-01-01 and moves
  1 ms per read.
- `Math.random` and `crypto` randomness come from one seeded generator.
- Timers run on a fake loop, in due-time order.
- File reads and `fetch` are recorded in the warm-up run and replayed. Anything else that touches
  the network or writes a file throws.
- Every run gets fresh module state, so a cache filled by one run does not make the next one fast.
- Every path the counted code can see names the run root `/heisenbench/root`: `import.meta.url`
  and its `filename`, `dirname` and `resolve`, `__filename` and `__dirname`, `require.resolve`,
  `error.stack` and `process.cwd()`. Code that splits, slices or matches its own path counts the
  same in every checkout, at any depth. Files under it still read and import. Environment
  variables that name the run root name `/heisenbench/root` too (`NODE_OPTIONS`, where `--import`
  puts the preload's path, `INIT_CWD`, `npm_package_json`): a package that checks
  `process.env.NODE_OPTIONS?.includes(...)` counted 150 steps more in a checkout with a longer path.

**What changes the count:**

- The code that runs, and how often each block runs.
- The sizes passed to priced built-ins.
- The price file. A report records the price version it was counted with. When two reports differ,
  `heisenbench diff` recounts both with the current prices from the units each report keeps, and compares
  those.

**What does not:** the machine, the Node version, the checkout path (a dependency is named
`name@version` wherever it is installed), and code Heisenbench does not count. A priced built-in
is charged only when counted code calls it directly. Built-ins that Node's own JavaScript (or a
dependency left out with `--deps`) calls are free, whatever counted code called into them.
ogygia `86e537b` counted in two checkouts at different depths, and under Node 26.4.0 and
26.13.0: all 57 cases and 934 functions gave the same steps.

A report records Node, V8, the platform and the weights it was counted with. `heisenbench diff` says so
at the top when two reports differ in any of them, and leaves engine health out: what V8 does is
only comparable on one V8.

## Limits

- **Steps are not time.** In the quick start, the second loop added 58% to the case's steps. The
  time layer measured between 83 and 84 ns before and 84 ns after: `≈`. The engine made that loop nearly free.
  Steps say what the code asks for; how cheap the engine makes it is the time layer's job.
- **Engine effects only the time layer sees.** ogygia commit `a99a49a` replaced a `console.warn`
  on a path that never runs. Steps did not change and engine health was the same on both trees,
  yet the case it touches got 11% slower at the median, likely from the new module graph. Heisenbench's
  step layer cannot see this.
- **Built-in prices are curves fitted on one machine** (an M4 Max, Node 26.4). On ogygia commit
  `a217b913` they overstated new `replace`, `JSON` and regex work: +134% steps against +69% time.
  The seed prices understated the same change (+31%).
- **Built-ins without a price cost one call.** `Array.prototype.push` is 4 steps whatever it does.
- **Regular expressions are priced by input length.** A pattern that backtracks badly costs no more
  steps than one that does not in `heisenbench run`. Only the worst-case search counts
  backtracking, on a model of V8's matcher; lookbehind, `\p{}` and the `v` flag are left to V8.
- **The byte estimate misses what grows in place.** It covers allocations written in counted code
  and what priced built-ins return (`split`, `slice`, `map`, `JSON.parse`). The backing store
  that `push` grows is not in it. In the quick start, `rank` is estimated at 16 B and V8 allocates
  907.66 B, most of it the `out` array growing.
- **Real bytes are per function, not per line.**
- **Built-ins called in ways the transform cannot see are free.** A priced built-in costs steps
  when counted code calls it by name (`xs.slice(1)`, `structuredClone(v)`, `Array.prototype.map.call(xs, f)`).
  Through a computed name (`xs['slice']()`) or a variable holding the function
  (`const s = String.prototype.slice; s.call(x)`), it costs one call.
- **Some paths stay real.** A path that does not come from the module's own location
  (`process.argv`, `os.tmpdir()`, `module.filename`, a `CallSite`'s file name, a stack formatted by
  a `prepareStackTrace` of the code's own) is the real one, and work done on it can follow the
  checkout's path. So can a path outside the run root, a package linked from elsewhere
  ([how counting works](docs/how-counting-works.md#the-same-count-every-time)).
- **Engine health repeats what V8 repeats.** On ogygia's 57 cases, three rounds of `heisenbench health`
  gave the same report every time. A function or inline cache that differs between runs is marked
  unstable and never becomes a finding; the comment says how many were skipped. That is not proof
  against a PR that only moves allocation: young collections then land at other points, and a
  string method's inline cache can see another string shape. A case that allocates past 1 GB of
  old space also gets a full collection, at a point its own allocation sets.
- **Coverage is low today.** ogygia's gate on PR #180: 1,524 of 8,234 functions (18.5%) have a
  measurement source, 555 through a bench and 969 through unit-test inputs that replay. The counted
  app scenarios reach 619 of `@ogygia/core`'s 3,434 functions (18%).
- **A real cost rests on the bench's input looking like the traffic's.** A planted O(n) pass in
  an O(1) function, priced from a sampled profile alone, read 43 times what the planted build
  then measured. With the app scenarios' call counts as a second way, the two ways disagreed
  1,756x and said so, and their range held the measured cost
  ([layers.md](docs/layers.md#real-traffic)).
- **Not every layer runs on PRs.** PRs get steps, engine health, growth and time. Real bytes,
  leaks and the price audit run on main and nightly. The worst-case search runs on a PR only for
  changed cases that declare a `setup`, within a 4 minute budget, and nightly on every case. Blame
  runs on a PR only for cases whose steps grew by 1% and 1,000 steps or more, within 60 recounts
  and 5 minutes.
- **The mutation score plants four kinds of slowdown only.** Twice the steps, one more pass over
  a loop's collection, one more allocation, a defeated memo of a few shapes. A slowdown of another
  shape is not planted, compiled Svelte modules are not mutated, and an async function takes no
  2x mutant ([layers.md](docs/layers.md#mutation-score)).
- **Blame sees hunks, not their meaning.** It names the smallest set of hunks that carries the
  extra steps. Hunks that only load together (a renamed function and its callers) come out as one
  set; a regression from a dependency or the lockfile is said to be outside the hunks, since every
  candidate tree shares the head's `node_modules`. `heisenbench upgrade` answers that one: it counts
  the PR's code with the base's install and with its own.
- **An upgrade is placed on lines, not on the upstream commit.** It names the package's function
  and lines between the two installed versions; which release or commit between them made the
  change is left to the package's own history.
- **An upstream draft needs a call a stranger can make.** The function the project called must be
  exported, and its recorded arguments must rebuild as source (strings, numbers, arrays, plain
  objects, Map, Set, Date, RegExp). Otherwise `--entry` and `--input` say what to call and with
  what.

## How it compares

- **tinybench, mitata** time a function many times and report statistics. They are what Heisenbench's
  time layer uses (tinybench) and the right tool for "how fast is this". They inherit the
  machine's noise and do not say which line moved.
- **CodSpeed** runs benchmarks in CI under CPU simulation (Valgrind) or on quiet machines, and
  reports per benchmark. For JavaScript, instruction counting includes the engine: the JIT, the GC
  and the interpreter all count, and they move when the code does not.
- **Valgrind's Cachegrind, `perf stat` instruction counts** are the practice of
  [rustc-perf](https://github.com/rust-lang/rustc-perf) (instructions as the main metric for the
  Rust compiler) and of SQLite (performance work measured in Cachegrind cycles). That works well for
  compiled code, where instructions map to source. For JS they count V8's work, not the script's.
- **Heisenbench** counts at the source level instead: blocks and built-in calls of your code, so the count
  maps to a line and does not move when V8 changes its mind. The cost is that it is a model. The
  layers above exist because the model misses things.

## Proof

### `heisenbench verify`

Planted cases for every layer: slowdowns that must be flagged at the line they were planted on,
and no-ops (renames, comments, reordering, formatting, same-line twins) that must stay quiet.
CI runs it on every pull request and every push to main of this repository. Output on an M4 Max,
Node 26.4.0:

```
Heisenbench verify: 36 of 36 planted cases pass
pass  steps/comments             no-op    nothing flagged
pass  steps/extra-allocation     planted  flagged lines 17 (+240 steps)
pass  steps/extra-loop           planted  flagged lines 11,12 (+520 steps)
pass  steps/formatting           no-op    nothing flagged
pass  steps/quadratic-helper     planted  flagged lines 6,20 (+1720 steps)
pass  steps/rename               no-op    nothing flagged
pass  steps/reorder              no-op    nothing flagged
pass  elision/elided-allocation  planted  elided at lines 9 (est 960 B, real 4 B)
pass  leak/leak                  planted  leak of `seen` at lib.ts:14
pass  leak/leak-closure          planted  leak of `cache` at lib.ts:15
pass  leak/leak-closure-twin     no-op    no leak
pass  leak/leak-twin             no-op    no leak
pass  engine/comments            no-op    nothing flagged
pass  engine/delete              planted  deopt in make_items:7, deopt in total:15, inline cache in total:18
pass  engine/delete-twin         no-op    nothing flagged
pass  engine/int-double          planted  deopt in make_items:7, deopt in total:15
pass  engine/int-double-twin     no-op    nothing flagged
pass  engine/megamorphic         planted  inline cache in label_len:34
pass  engine/megamorphic-twin    no-op    nothing flagged
pass  engine/rename              no-op    nothing flagged
pass  engine/shape-order         planted  deopt in total:18, inline cache in total:18
pass  engine/shape-order-twin    no-op    nothing flagged
pass  growth/constant-factor     no-op    no class change
pass  growth/quadratic           planted  rank: linear -> quadratic
pass  contract/broken            planted  broken: measured quadratic, most steps on lib.ts:22
pass  contract/holds             no-op    holds
pass  search/order               planted  worst/typical 11.24, flagged
pass  search/count               planted  worst/typical 8.11, flagged
pass  search/total               no-op    worst/typical 1.00, not flagged
pass  app/cold-large             planted  configure: cold, shown (+774 steps/call)
pass  app/cold-small             planted  configure: cold, suppressed (+5 steps/call)
pass  app/hot-noop               no-op    nothing ranked
pass  app/hot-small              planted  render_part: heavy, shown (+4 steps/call, 14 calls/request)
pass  time/comments              no-op    work same (CPU/op 0%, p50 +1% same, steps =), steady same (CPU/op 0%, p50 +0% same, steps =)
pass  time/faster                planted  work faster (CPU/op -75%, p50 -75% faster, steps down), steady same (CPU/op 0%, p50 +3% same, steps =)
pass  time/slowdown              planted  work slower (CPU/op +300%, p50 +312% slower, steps up), steady same (CPU/op 0%, p50 +1% same, steps =)
```

The planted cases are in `test/*-key/`. Each is a base file and a changed copy with an
`expect.json` that names the planted lines.

### The real-world check

Do step changes track time changes on real commits? 29 commits of ogygia's main since
2026-11-01, each against its parent; 18 of them reached a bench file, for 190 case measurements.
Steps counted on both trees; time measured on the plain build, both trees taking turns, 8 rounds,
judged by the PR comment's rule.

|                        | Time significant | Time same |
| ---------------------- | ---------------: | --------: |
| **Steps changed ≥ 3%** |                2 |         0 |
| **Steps changed < 3%** |                1 |       187 |

When steps moved by 3% or more, time moved the same way (2 of 2). Steps raised no false alarm. The
one time change steps missed is the `a99a49a` engine effect above. The history is short: only 3
rows changed enough to matter. [calibration/results.md](calibration/results.md) has every row and
how the machine was checked for quiet first.

### The fuzzer

In a clone of this repository, `pnpm fuzz -- --seed N --runs M --time T` generates programs from a seed and
checks the counting build against things it does not control:

- **Semantics.** The counted program logs the same values, in the same order, and returns or
  throws the same as the plain one.
- **Counts.** Every block's count and every function's calls equal V8's own precise coverage of
  the same code; every allocation site's count equals V8's count at the allocation.
- **Call graph.** Every caller to callee edge equals one read from V8 stack traces.
- **Determinism.** A second count on fresh module state, and a count in another process, give the
  same report.
- **Diff.** Rewrites that change nothing (comments, renames, reordering, indentation) report
  nothing; a planted cost is reported on its line with the right delta.
- **Source maps.** Lines map back through the TypeScript transpiler and the Svelte compiler.
- **Robustness.** The transform takes every file of a corpus (ogygia and its dependencies); huge
  counts, deep recursion and loops that never end are handled.

A failing program is cut down to the smallest one that still fails. CI runs 60 programs on fixed
seeds for every PR of this repository, and a nightly job runs for longer on new seeds. One local
run: 160,000 programs, 392,728 executions, 18,070,739 block counts and 6,085,991 allocation sites
compared with V8, 3,997 reports compared across processes, all 61 syntax node types the transform
handles, and 369 corpus files. What it found is fixed, each with a test in
`test/fuzz-regressions.test.ts`.

## More

- [How counting works](docs/how-counting-works.md): the transform, prices, built-ins, determinism,
  source maps, the shadow call stack, allocations and the byte model.
- [Layers](docs/layers.md): engine health, time, real bytes, leaks, growth, search, proofs of a
  faster version, app weights, coverage and the gate.
- [CI](docs/ci.md): the ogygia suite, the workflows, the comment, the results branch.
- [CI for any repo](docs/ci-any-repo.md): one workflow that counts a PR and its base and posts
  the diff.
- [Calibration](docs/calibration.md): prices, weights, the quietness check, recounts, versions.
- [Odds it shows on the clock](docs/feel-odds.md): the model behind the odds next to a step
  change, its held-out scores, and the quiet runner its labels come from.
- [Release receipts](docs/receipts.md): a release's counts that anyone can check by counting
  again, and the registry page that compares them.
