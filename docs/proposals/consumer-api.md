# Proposal: consumers use Heisenbench as it is

Status: **approved by the owner on 2026-12-20, all items.** Built in the order at the end, one issue and one PR per item.

Rule (`.agents/decisions.md`, 2026-12-20): ogygia and TanStack dnd should use Heisenbench mostly as it
is. What they need beyond that becomes an explicit Heisenbench API.

## What the audit found (2026-12-20)

| Consumer                                  |   Glue today |                                                                     Would go away | Stays (project-specific)                                               |
| ----------------------------------------- | -----------: | --------------------------------------------------------------------------------: | ---------------------------------------------------------------------- |
| ogygia: `sk-islands/internal/heisenbench` | ~3,400 lines |                                                                            ~2,850 | stub mapping, macro compiler choice, tsc check loop                    |
| ogygia: `ogygiajs/bench` `suites/ogygia`  | ~8,350 lines | ~4,300, plus ~2,300 that are Heisenbench's own calibration research and move here | retention policy, results branch, comment meta, workflows              |
| dnd: `scripts/bench`, bench helpers, lint | ~2,900 lines |                                                                            ~1,900 | scoreboard trees, DOM geometry and counters, budget and exemption data |

Both consumers built the same things separately: a macro mirror plus regex "unmirror" of report
paths, an unmeasured gate wrapper, a per-file process pool with timeouts and report merging, and an
import-graph "what does this PR touch" selector.

## Proposed APIs, most value first

1. **`heisenbench.config.ts`, real config** (data only, typed `defineConfig`). Keys: `benches` (globs),
   `import` (preloads for every command and child), `alias`, `conditions`, `define`, `svelte`,
   `cache`, `outDir`, `isolate: 'file'`, `limits` (per command, with a process-group kill), `exempt`,
   `tests: { command }`. Replaces repeated flags, per-file loops, alias and ESM shims. Both need it.
2. **`transform` config key**: a module exporting `(code, file, ctx) => { code, map } | null`, run
   before counting, with ids and lines mapped back through the map (like `./plugin` does for Vite).
   Removes both macro mirrors and every `unmirror`. Both need it.
3. **`heisenbench gate`**: counts benches, takes the inventory, records during unit tests, replays,
   builds the base inventory from git, applies exemptions. `--strict` fails on old unmeasured
   functions, exemptions that name nothing, and cases that threw or were unstable. Writes atomic JSON
   and a Markdown summary. Both need it.
4. **`heisenbench pr --base --head`**: prepares both trees, runs the chosen layers per file in parallel
   with time limits, merges, and writes `result.json` plus a capped `section.md`. ogygia's suite
   becomes mostly this; dnd likely uses it in CI.
5. **`heisenbench affected --base --head`**: static import graph plus manifest and lockfile rules; which
   benches and test packages a change reaches. Used by `gate`, `pr` and `blame`. Both need it.
6. **`heisenbench contracts` with no arguments**: finds tagged sources from config
   (`contracts: { sources, wrappers }`), runs growth itself, fails on any tag not judged. Reads through
   wrapper calls like `$hot(...)`.
7. **Per-case options in `bench()`**: `budget: { steps, allocations }` with `known: '#issue'`, and
   `counters: () => ({ ... })` for custom counts (DOM reads and writes) that land in the report.
8. **`heisenbench/vitest`**: `heisenbenchRecord()` Vite plugin, off unless recording, saves per file.
9. **Small ones**: `heisenbench/env/happy-dom` preset (fresh page per case, rAF on the fake clock),
   `diff --best a.json,b.json`, `dts --benches <glob>`, `slim <report>`, `weights` stamping commit and
   environment, a `heisenbench/lint` oxlint plugin with `scaled-cases`.

Also: move `suites/ogygia` calibration research (`training*.ts`, `planted.ts`, `correlate.ts`,
`sizes-child.ts`, `training-data.yml`) into this repository. It already deep-imports
`packages/heisenbench/src/...`, which broke when Heisenbench moved out.

## Suspected Heisenbench bugs the glue works around (need a repro, then an issue each)

- Memory grows across bench files in one process (dnd runs one process per file and raises the heap
  to 8 GB).
- A timed-out run leaves child processes alive (Heisenbench's children use their own process groups).
- `--state fresh` gives a fresh module graph but keeps globals a bench file installed, so counts can
  depend on file order (ogygia's `BenchWorld`).
- A contract tag that a transform drops vanishes silently instead of failing.
- `unmeasured` mixes "exemption now measured" with "exemption names nothing", never fails on either,
  and does not fail on cases that threw.
- Consumers deep-import `src/identity.ts` and `src/coverage/gate.ts`, which the package does not export.
- `growth` has no stable machine output that consumers use; ogygia regex-parses its stdout.

## Suggested order

Config (1) and transform (2) first: every other item reads config, and the transform removes the
largest shared workaround. Then the bugs above, then `gate` (3), `affected` (5), `pr` (4), the rest.
