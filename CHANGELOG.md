# heisenbench

## 0.6.1

### Patch Changes

- [#149](https://github.com/PuruVJ/heisenbench/pull/149) [`9c8aca1`](https://github.com/PuruVJ/heisenbench/commit/9c8aca1ac9ff2c11334cf80d610a6e59ce97dd58) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `gate` and `unmeasured` list an exemption naming an enclosing place, such as an object passed to a call or a class, under measured once its functions are measured, instead of as a typo that fails `--strict`.

- [#151](https://github.com/PuruVJ/heisenbench/pull/151) [`fe99668`](https://github.com/PuruVJ/heisenbench/commit/fe99668f50a66e1b944ff1b8d4e88109d8846cbb) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `run`, `diff`, `gate` and `pr` no longer fail with "not a multiple of 1/64 below 2^47" from a time estimate, or from a big `slice` or regex `test` whose unpriced n^2 size passes 2^47.

## 0.6.0

### Minor Changes

- [#93](https://github.com/PuruVJ/heisenbench/pull/93) [`42ca08f`](https://github.com/PuruVJ/heisenbench/commit/42ca08fbea4f436f4d45aa3aabf0e2080c8514e5) Thanks [@PuruVJ](https://github.com/PuruVJ)! - New `heisenbench affected --base <rev>` and `affected()` from the package root: which bench files and workspace packages a change reaches, with the import chain or package.json and lockfile rule behind each, and `unknown` where an import cannot be followed.

- [#138](https://github.com/PuruVJ/heisenbench/pull/138) [`ade9ef2`](https://github.com/PuruVJ/heisenbench/commit/ade9ef296e55f908e4366cf8bec374b7ffe29b27) Thanks [@PuruVJ](https://github.com/PuruVJ)! - Breaking: results name cases by bench file: diff rows gain `file`; `unstable`, `failed`, `missing`, `time_led`, the time result's `missing` and mutate's `failed_cases` list `{ file, name }`; odds moved onto case rows; `measure` keys include the file.

- [#95](https://github.com/PuruVJ/heisenbench/pull/95) [`61fd8b3`](https://github.com/PuruVJ/heisenbench/commit/61fd8b311c9f4c1c0eee5e2d2db75016b2786377) Thanks [@PuruVJ](https://github.com/PuruVJ)! - New `gate()` and `heisenbench gate`: the measurement-source gate in one call. It counts benches, takes stock of `unmeasured.sources`, records during `tests.command`, replays, and compares with the base commit; `--strict` also fails on old gaps, stale exemptions and bad cases.

- [#92](https://github.com/PuruVJ/heisenbench/pull/92) [`15ac594`](https://github.com/PuruVJ/heisenbench/commit/15ac5944ba6e3d99d8728b131969ed2292f09736) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `heisenbench unmeasured` splits the exemptions it did not use: `stale_exemptions` in its JSON becomes `exemptions.measured` (no longer needed), `exemptions.unmatched` (names no function) and `exemptions.unknown` (its file could not be read).

- [#118](https://github.com/PuruVJ/heisenbench/pull/118) [`b9921c8`](https://github.com/PuruVJ/heisenbench/commit/b9921c890ea0cc4487ae8a65a39672fc380d2415) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `heisenbench gate` leaves files inside a git submodule out of both trees, so they no longer read as new, and the report's new `skipped_submodules` names each one.

- [#125](https://github.com/PuruVJ/heisenbench/pull/125) [`1448874`](https://github.com/PuruVJ/heisenbench/commit/14488748c9f683f432c17f444a21a4c75360f52a) Thanks [@PuruVJ](https://github.com/PuruVJ)! - New `pr()` and `heisenbench pr --base <ref>`: counts a change in one call. It writes and installs the base tree, counts each bench file on both sides at once with limits and a budget, and writes `result.json` and a capped `section.md`.

- [#86](https://github.com/PuruVJ/heisenbench/pull/86) [`ed89368`](https://github.com/PuruVJ/heisenbench/commit/ed893686d48c48851762f0b740b5696ba471fcea) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `run` and `diff` from the package root count and compare from code in a child process, with typed events, `HeisenbenchError` codes and aborts that kill the whole tree; `heisenbench run` now kills processes a bench leaves running when it ends.

### Patch Changes

- [#120](https://github.com/PuruVJ/heisenbench/pull/120) [`86aebba`](https://github.com/PuruVJ/heisenbench/commit/86aebbad1fafc91254009280ba3a2ce6bd80d460) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `heisenbench affected` now marks a bench `unknown` when a file it imports exports a require function, `process` or `node:module` as a declaration, or reaches one through TypeScript (`export = <any>req`, `import cr = M.createRequire`).

- [#103](https://github.com/PuruVJ/heisenbench/pull/103) [`4304fa0`](https://github.com/PuruVJ/heisenbench/commit/4304fa0a6177cd925c574938a4f03a9804bc4e01) Thanks [@PuruVJ](https://github.com/PuruVJ)! - The audit's `explained_by` now names the constant or the engine whenever the case-wide check drops a finding, instead of sometimes staying null with no reason given.

- [#76](https://github.com/PuruVJ/heisenbench/pull/76) [`1780ef3`](https://github.com/PuruVJ/heisenbench/commit/1780ef3c7f80ba63488d7e370f42fd5e07d2fb18) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `heisenbench audit` keeps a price finding when one timing round was bent by other work on the machine: a round only a per-call cost or a slower engine explains no longer clears the case.

- [#102](https://github.com/PuruVJ/heisenbench/pull/102) [`679ca73`](https://github.com/PuruVJ/heisenbench/commit/679ca73e58b59e38797ddff1fc18c65a61851858) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `heisenbench unmeasured` no longer lets an exemption that names only a file exempt that file's functions; it is listed as naming no function. Two exemptions with the same id now stop the gate with an error naming the id.

- [#121](https://github.com/PuruVJ/heisenbench/pull/121) [`a7e4d54`](https://github.com/PuruVJ/heisenbench/commit/a7e4d54d2296b8560af2930f6da975b6dcd73947) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A bench that writes a stray line on fd 3 no longer leaves a report that looks clean: with `isolate: 'file'` that file is a load error and the rest are kept; without it, `out` stays as before.

- [#87](https://github.com/PuruVJ/heisenbench/pull/87) [`94cafca`](https://github.com/PuruVJ/heisenbench/commit/94cafca72e2745dd78308deaf28fc1f2cb2b80db) Thanks [@PuruVJ](https://github.com/PuruVJ)! - When a supervised command outlives its supervisor and kills its own tree, it no longer sends signals to the finished `ps` calls it used to read the process table.

- [#131](https://github.com/PuruVJ/heisenbench/pull/131) [`0b97031`](https://github.com/PuruVJ/heisenbench/commit/0b970319dda8b67ed465fb4ae341591bcc110ff3) Thanks [@PuruVJ](https://github.com/PuruVJ)! - Two bench files with a case of the same name now stay apart: `run --append` and `isolate: 'file'` keep both, and the app summary, worst-case search diff, growth ranking and `mutate` compare each case with its own file's.

- [#136](https://github.com/PuruVJ/heisenbench/pull/136) [`5eeb29e`](https://github.com/PuruVJ/heisenbench/commit/5eeb29e22682ef54bd10111ab5687761757f905c) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `run` without isolate now writes its report when the old `--out` file cannot be read; after a bad fd 3 line it leaves `out` as it is and warns it may hold an untrusted report.

- [#113](https://github.com/PuruVJ/heisenbench/pull/113) [`c3d77cd`](https://github.com/PuruVJ/heisenbench/commit/c3d77cde6b5f93316a454a32dbd25ce1d23d744e) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `heisenbench verify` judges its planted time cases on CPU per call, read from a clock the planted code owns, so a loaded machine no longer makes a fourfold slowdown pass as "same".

## 0.5.1

### Patch Changes

- [#67](https://github.com/PuruVJ/heisenbench/pull/67) [`b80a56e`](https://github.com/PuruVJ/heisenbench/commit/b80a56e128b6ed166fef0db1bb5d9ada1f2b4b36) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A price file with a price that is not a multiple of 1/64, or is negative, is now refused with the key named, and a count or recount past 2^41 steps fails instead of rounding.

- [#54](https://github.com/PuruVJ/heisenbench/pull/54) [`677f1de`](https://github.com/PuruVJ/heisenbench/commit/677f1de7863fb8305f8581ac6dab657db35a3db8) Thanks [@PuruVJ](https://github.com/PuruVJ)! - Two measuring calls at once in one process (`runBenches`, `runGrowth`, `runSearch`, `replayRecords`, `runAudit` and the others) no longer mix their cases or crash: the second is refused at once with a clear error.

- [#56](https://github.com/PuruVJ/heisenbench/pull/56) [`c55d30d`](https://github.com/PuruVJ/heisenbench/commit/c55d30d1489dd5d976fa75d75744d1635ee32426) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A timer, read or fetch that setup, teardown or a top level leaves running is never counted: the window waits up to 5 s for it, or the case fails as never finished. Other outside work counted fails the case.

- [#70](https://github.com/PuruVJ/heisenbench/pull/70) [`5437d96`](https://github.com/PuruVJ/heisenbench/commit/5437d96cc7200408df3e03c04179cfcb7f7c66c3) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A built-in given an odd size, such as `randomBytes(2.5)`, a negative array-like length or a NaN regex `lastIndex`, is now charged for what the engine really does, so a count never goes below zero.

## 0.5.0

### Minor Changes

- [#28](https://github.com/PuruVJ/heisenbench/pull/28) [`0ee3acf`](https://github.com/PuruVJ/heisenbench/commit/0ee3acf4c0696314e45e00228c502708dd1201ed) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `heisenbench.config.ts` now sets benches, import, alias, conditions, define, cache, outDir, isolate and limits for every command, typed by `defineConfig` from the new `heisenbench/config` entry; flags still win.

### Patch Changes

- [#46](https://github.com/PuruVJ/heisenbench/pull/46) [`cea491a`](https://github.com/PuruVJ/heisenbench/commit/cea491af01e8da78c91d2738abb89396c11a41f4) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `splice`, `shift`, `unshift` and `copyWithin` now cost by the elements they move and `fill` by the elements it fills, so an insert at the front of a long array costs more than one at the end.

- [#25](https://github.com/PuruVJ/heisenbench/pull/25) [`6386157`](https://github.com/PuruVJ/heisenbench/commit/63861571ddc7b3e943a36e71fef9aa51323a397a) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A built-in that hands back a value the program already has (`Map#get` of a stored array, `find`, `reduce`) is no longer counted as a new allocation, and its steps stay the same.

- [#34](https://github.com/PuruVJ/heisenbench/pull/34) [`9779848`](https://github.com/PuruVJ/heisenbench/commit/97798483aee0ba43b944f0e989a2530f4807806e) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A `--root` given through a symbolic link now measures like its real path, and real bytes or leaks held by code outside the root are unknown, with a note in `measure.notes`, never 0 B elided or no leak.

## 0.4.4

### Patch Changes

- [#88](https://github.com/ogygiajs/bench/pull/88) [`318cf59`](https://github.com/ogygiajs/bench/commit/318cf591d53a1a98ed1761c9ca931e6ff2a0d06b) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A bench case that never returns no longer hangs `heisenbench run` in silence. Every measured run has a step ceiling (4 billion steps, and for the two replay runs 10 times what the case's own recording run counted): past it the case fails with `HB_RUNAWAY`, naming the case, its file and the function it was spinning in, and the other cases still count (the run exits 1). A case stuck in code Heisenbench does not count is stopped after 10 minutes on the real clock with `HB_STALLED` on stderr, naming the case and its file.

## 0.4.3

### Patch Changes

- [#85](https://github.com/ogygiajs/bench/pull/85) [`3ead562`](https://github.com/ogygiajs/bench/commit/3ead56211d6b60a97a606ad96269cf68b7e957ad) Thanks [@PuruVJ](https://github.com/PuruVJ)! - Recording no longer runs a getter or a Proxy trap on a call's inputs or output. Sizing, the depth check and the clone read only own data properties, so code that watches which keys are read (a request wrapped to see which headers or cookies a render reads) sees the same reads recorded as unrecorded. An input or output with a Proxy or an own getter anywhere in it is now counted as not cloneable instead of kept with the getter's value frozen into the sample.

## 0.4.2

### Patch Changes

- [#83](https://github.com/ogygiajs/bench/pull/83) [`9ab0a80`](https://github.com/ogygiajs/bench/commit/9ab0a80431e3b26efed630c6b86c3a6f351aaf7b) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A bench file that does not load now fails the command instead of quietly dropping out of it. `growth`, `search`, `growth --recorded`, `record`, `prove --bench` and `coverage` exit 1 when a bench file (or a recorded or package module) does not load, and the `growth`, `search`, `recorded_growth`, `contracts` and coverage reports name each one with its error in a new `failed` (coverage: `unreadable`) list. `contracts` fails when a report it reads has such a file, or when a source file cannot be read, and a growth diff lists those files as failed.

## 0.4.1

### Patch Changes

- [#81](https://github.com/ogygiajs/bench/pull/81) [`b2313fd`](https://github.com/ogygiajs/bench/commit/b2313fd16819a4c8db7db177fdf81b50b74647f5) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `heisenbench run` and the processes it starts no longer hang at the end of a run with a big report (a deadlock between V8's background compiler and the exit). A timer or socket a bench leaves open is now named on stderr before the run exits, and reports are written in pieces, without one big string in memory.

## 0.4.0

### Minor Changes

- [#79](https://github.com/ogygiajs/bench/pull/79) [`b90764a`](https://github.com/ogygiajs/bench/commit/b90764a50e32250153dc3b025df83d36407ab17a) Thanks [@PuruVJ](https://github.com/PuruVJ)! - Prices v5 give native calls their measured cost instead of a plain call's 4 steps: `new URL()`, `node:crypto` (`createHmac`, with a Buffer key's per-call key object priced apart, `createHash`, `update`, `digest`, `hash`, `timingSafeEqual`, `randomBytes`, `randomUUID`), WebCrypto's `getRandomValues` and `randomUUID`, and Node's module loader (`import()` and `require()` as op kinds of their own), so keeping a key object, a loaded module or a string path in place of a URL parse now shows in steps; a price key can name a `node:` module's export or a constructor, and `calibrate prices --step-ns` keeps the file's step time.

## 0.3.1

### Patch Changes

- [#77](https://github.com/ogygiajs/bench/pull/77) [`93ddd54`](https://github.com/ogygiajs/bench/commit/93ddd54f34abc426a5b22c50f885ce09e204869e) Thanks [@PuruVJ](https://github.com/PuruVJ)! - The recording build no longer breaks a `.svelte.ts` / `.svelte.js` module: the names it injects no longer start with `$`, which Svelte reserves.

## 0.3.0

### Minor Changes

- [#70](https://github.com/ogygiajs/bench/pull/70) [`5698901`](https://github.com/ogygiajs/bench/commit/5698901704c4884bb72516519d17593b04964af0) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A variable a nested function uses costs a property read or write on every use, as V8 keeps it in a context object (a module variable nothing reassigns stays free), and a getter or setter costs a call when it runs, so state moved from a closure to class fields no longer reads as slower.

- [#73](https://github.com/ogygiajs/bench/pull/73) [`a32f5de`](https://github.com/ogygiajs/bench/commit/a32f5def27301439013d37eaafbae224d1515f5e) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A package's settings (`importMetaEnv`) live in a `heisenbench.config.ts` next to its package.json, typed with the new `defineConfig`, so nothing about benches ships to npm; the package.json `heisenbench.importMetaEnv` field is no longer read, and a package.json that still sets it is an error that says where to move it.

### Patch Changes

- [#75](https://github.com/ogygiajs/bench/pull/75) [`c707f95`](https://github.com/ogygiajs/bench/commit/c707f957e18a23ccb8d71b9c79d4efeebf078aab) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A bench file's top level, `setup`, `scale` and `teardown` read the same clock and randomness the measuring window does (from 2024-01-01, the same seed), so a case whose input is built from `Date.now()` or `Math.random()` counts the same in every run and every process instead of moving each time.

- [#75](https://github.com/ogygiajs/bench/pull/75) [`c707f95`](https://github.com/ogygiajs/bench/commit/c707f957e18a23ccb8d71b9c79d4efeebf078aab) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `heisenbench run` names the counted files that differ from the commit (changed, staged or not tracked) in the report's `git.changed` and on the console, so a count from a checkout with uncommitted changes is never read as that commit's.

## 0.2.0

### Minor Changes

- [#63](https://github.com/ogygiajs/bench/pull/63) [`355c922`](https://github.com/ogygiajs/bench/commit/355c9229107b4aa6564d265094743bcd5d67bd2f) Thanks [@PuruVJ](https://github.com/PuruVJ)! - Growth flags a case that keeps its class when the steps a change adds grow quadratically or worse, so a pass added under a case that is quadratic already is a finding in the PR comment and in `mutate`.

- [#60](https://github.com/ogygiajs/bench/pull/60) [`a59cd58`](https://github.com/ogygiajs/bench/commit/a59cd5832ea2db46b816e662611b2f4b945f0877) Thanks [@PuruVJ](https://github.com/PuruVJ)! - Code that reads `import.meta.env` runs in every build, defined as a Vite production build defines it, and a project changes the env with `heisenbench.importMetaEnv` in its package.json.

- [#62](https://github.com/ogygiajs/bench/pull/62) [`0292685`](https://github.com/ogygiajs/bench/commit/0292685f329d4f8f798702b8fce2239f67640e3f) Thanks [@PuruVJ](https://github.com/PuruVJ)! - The diff marks code moved between a caller and a new or removed function as moved, with the net change of the move, and pairs a function moved to another module by its body.

- [#63](https://github.com/ogygiajs/bench/pull/63) [`355c922`](https://github.com/ogygiajs/bench/commit/355c9229107b4aa6564d265094743bcd5d67bd2f) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `mutate` takes `--import`, `--conditions` and `--svelte` like every command that loads bench files, and exits 1 when a bench file did not load or a case threw on the root.

- [#65](https://github.com/ogygiajs/bench/pull/65) [`0e151d3`](https://github.com/ogygiajs/bench/commit/0e151d3cd1ffcdd68ab33dbd8c0cc8f67af6ebbe) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `prove` takes a method of a top-level class (`'Cache > get'`, `'Cache > static of'`), with the recorded `this` rebuilt on each side's own class.

- [#65](https://github.com/ogygiajs/bench/pull/65) [`0e151d3`](https://github.com/ogygiajs/bench/commit/0e151d3cd1ffcdd68ab33dbd8c0cc8f67af6ebbe) Thanks [@PuruVJ](https://github.com/PuruVJ)! - Async functions are recorded, with what their promise settles to, so `prove` and recorded growth take them.

- [#67](https://github.com/ogygiajs/bench/pull/67) [`b5db759`](https://github.com/ogygiajs/bench/commit/b5db75973bedaf1c7d684dea543a2d1939200015) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `heisenbench gc --root <dir> [--drop policy.json] [--dry-run]` collects a results tree: it drops the run files a retention policy names, then every shard no kept run file lists, and deletes nothing when any run file or shard cannot be read.

- [#62](https://github.com/ogygiajs/bench/pull/62) [`0292685`](https://github.com/ogygiajs/bench/commit/0292685f329d4f8f798702b8fce2239f67640e3f) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `Object.keys`, `values`, `entries` and `assign` are priced linear in the keys (prices v4), with the keys of a wide object at V8's dictionary rate, so a wide object no longer reads as quadratic.

### Patch Changes

- [#64](https://github.com/ogygiajs/bench/pull/64) [`66e33a2`](https://github.com/ogygiajs/bench/commit/66e33a272d50b45a40db79865c83c99c7a976a3f) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A contract on a method of a module TypeScript compiles (a class with a parameter property, an enum) is measured, instead of reading "unmeasured".

- [#62](https://github.com/ogygiajs/bench/pull/62) [`0292685`](https://github.com/ogygiajs/bench/commit/0292685f329d4f8f798702b8fce2239f67640e3f) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `--conditions` keeps the engine's loader out of the `NODE_OPTIONS` the code under test reads, so counts no longer depend on where Heisenbench is installed.

- [#65](https://github.com/ogygiajs/bench/pull/65) [`0e151d3`](https://github.com/ogygiajs/bench/commit/0e151d3cd1ffcdd68ab33dbd8c0cc8f67af6ebbe) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A recorded input nested deeper than 1,000 levels is counted and not kept, so `prove` no longer crashes reading back a deep walk's recording.

- [#62](https://github.com/ogygiajs/bench/pull/62) [`0292685`](https://github.com/ogygiajs/bench/commit/0292685f329d4f8f798702b8fce2239f67640e3f) Thanks [@PuruVJ](https://github.com/PuruVJ)! - Reports written under the engine's former name (`abax-report/1`) are read by `diff`, `history` and every command that reads a report.

- [#65](https://github.com/ogygiajs/bench/pull/65) [`0e151d3`](https://github.com/ogygiajs/bench/commit/0e151d3cd1ffcdd68ab33dbd8c0cc8f67af6ebbe) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `prove` grows an argument only up to 4,000,000 units of input, stopping at the largest factor that fits and saying so, instead of running out of memory at 100x.

- [#65](https://github.com/ogygiajs/bench/pull/65) [`0e151d3`](https://github.com/ogygiajs/bench/commit/0e151d3cd1ffcdd68ab33dbd8c0cc8f67af6ebbe) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `prove`'s sandbox reads the `node_modules`, `package.json` and `svelte.config` files above the root, so a package of a workspace can be proven.

- [#65](https://github.com/ogygiajs/bench/pull/65) [`0e151d3`](https://github.com/ogygiajs/bench/commit/0e151d3cd1ffcdd68ab33dbd8c0cc8f67af6ebbe) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `record` and `prove --bench` resolve `./x.js` to `x.ts` and extensionless imports, and `record` and `time` load `.svelte` files from packages.

- [#65](https://github.com/ogygiajs/bench/pull/65) [`0e151d3`](https://github.com/ogygiajs/bench/commit/0e151d3cd1ffcdd68ab33dbd8c0cc8f67af6ebbe) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `prove`'s safety check follows scopes: a local named like a global, `typeof window`, a harmless `globalThis` property, a class's `this.constructor` and a `'__proto__'` string that is no key no longer refuse a candidate.

- [#66](https://github.com/ogygiajs/bench/pull/66) [`7c51d08`](https://github.com/ogygiajs/bench/commit/7c51d085633e9d0bfd514a4e0bb17a6758b8d211) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `heisenbench history --reports` reads run files written as a manifest of content-hashed shards (the results branch's `heisenbench/shards/`), checking each shard's size and hash, and still reads whole run files.

## 0.1.0

### Minor Changes

- [#37](https://github.com/ogygiajs/bench/pull/37) [`36f1872`](https://github.com/ogygiajs/bench/commit/36f187251a017a316f3a8fed91fd62c455b921c4) Thanks [@PuruVJ](https://github.com/PuruVJ)! - The worst-case search learns which edits keep making the input denser and makes more of them (`--schedule fixed` keeps the old schedule); each case says on which try it found its slow input.

- [#23](https://github.com/ogygiajs/bench/pull/23) [`d3f8528`](https://github.com/ogygiajs/bench/commit/d3f85282ea711abcd7c5949c50a042802051d5a9) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A slower PR names the change that made it slower.

- [#33](https://github.com/ogygiajs/bench/pull/33) [`393c2dc`](https://github.com/ogygiajs/bench/commit/393c2dcd21c3bdf6b1b2549e1223bc910a08a6eb) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `split`, `replace`, `replaceAll`, `match`, `join` and `Array.from` are priced by the parts, matches, callbacks and items they make, not only by length, so their counts follow measured time.

- [#51](https://github.com/ogygiajs/bench/pull/51) [`f273ac2`](https://github.com/ogygiajs/bench/commit/f273ac26a7bb2aeea86a9243e1d54407faf39449) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `--conditions svelte` (or `svelte,browser`) resolves packages with the export conditions your bundler uses, for the code under test only, and an import with no extension inside a package (`./helpers`) loads as a bundler would load it.

- [#33](https://github.com/ogygiajs/bench/pull/33) [`393c2dc`](https://github.com/ogygiajs/bench/commit/393c2dcd21c3bdf6b1b2549e1223bc910a08a6eb) Thanks [@PuruVJ](https://github.com/PuruVJ)! - CommonJS dependencies are counted and named `name@version/path`, like ES module ones.

- [#35](https://github.com/ogygiajs/bench/pull/35) [`d1eaf1a`](https://github.com/ogygiajs/bench/commit/d1eaf1a81c0212d1270a47b0a673b33371037aed) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A function can declare how fast it may grow (`/** @heisenbench linear in items */`), and `heisenbench contracts` fails when it grows faster or nothing measures it.

- [#30](https://github.com/ogygiajs/bench/pull/30) [`bb8a878`](https://github.com/ogygiajs/bench/commit/bb8a8789d167dd70f961aac34a23e490aa49a6bf) Thanks [@PuruVJ](https://github.com/PuruVJ)! - The nightly report spots slow creep: steps that rise in many small moves across main commits, told apart from a single step.

- [#33](https://github.com/ogygiajs/bench/pull/33) [`393c2dc`](https://github.com/ogygiajs/bench/commit/393c2dcd21c3bdf6b1b2549e1223bc910a08a6eb) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A cache that grows per call inside a dependency is reported as a leak, with its package and what holds it.

- [#39](https://github.com/ogygiajs/bench/pull/39) [`89ee037`](https://github.com/ogygiajs/bench/commit/89ee037df13a7bd773c27e79db144398492c31e0) Thanks [@PuruVJ](https://github.com/PuruVJ)! - When no function changed, `heisenbench diff` shows the PR's own counts: the heaviest cases, where their work is, and how they grow.

- [#35](https://github.com/ogygiajs/bench/pull/35) [`d1eaf1a`](https://github.com/ogygiajs/bench/commit/d1eaf1a81c0212d1270a47b0a673b33371037aed) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `heisenbench dts` keeps each private function's doc comment, so editors show it where the function is used.

- [#44](https://github.com/ogygiajs/bench/pull/44) [`071d5eb`](https://github.com/ogygiajs/bench/commit/071d5ebcc787b4ead48868ec6fde8a9bee0e8386) Thanks [@PuruVJ](https://github.com/PuruVJ)! - Each changed case in the diff shows the odds its step change shows up on the clock ("+58% steps, 57%"), from a small model fitted on timed changes; pass or fail never uses them, and `heisenbench feel train` refits it.

- [#35](https://github.com/ogygiajs/bench/pull/35) [`d1eaf1a`](https://github.com/ogygiajs/bench/commit/d1eaf1a81c0212d1270a47b0a673b33371037aed) Thanks [@PuruVJ](https://github.com/PuruVJ)! - Growth from recorded calls names a line once, even when a callback on that line has steps of its own.

- [#28](https://github.com/ogygiajs/bench/pull/28) [`c947548`](https://github.com/ogygiajs/bench/commit/c947548dbb7047e4247afe80398b96ba9fd5af99) Thanks [@PuruVJ](https://github.com/PuruVJ)! - Growth shapes come with odds ("quadratic 93%, n log n 7%"), one more size is counted when two shapes are close, and a growth finding needs 90% odds of quadratic or worse (`--superlinear-odds`).

- [#49](https://github.com/ogygiajs/bench/pull/49) [`c1db84a`](https://github.com/ogygiajs/bench/commit/c1db84aeb9304261cecd0de27a769da7b7a10540) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `heisenbench history <file>[:<function>]` is `git blame` for steps: each line's cost today, the commit that last changed it and by how much, followed through moves and edits, with a timeline per function.

- [#36](https://github.com/ogygiajs/bench/pull/36) [`edc8f82`](https://github.com/ogygiajs/bench/commit/edc8f827f67da9e99539b94201badb9542884d98) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `--import <file>` loads a preload (resolve hooks for path aliases, Vite-only modules) before the bench files, in every process a command starts.

- [#43](https://github.com/ogygiajs/bench/pull/43) [`451e36a`](https://github.com/ogygiajs/bench/commit/451e36a20d7009135e02c71b4e2808ba440fb40e) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A case is counted again only when the code it runs or the files it reads changed (`heisenbench run --cache`, `heisenbench growth --cache`).

- [#48](https://github.com/ogygiajs/bench/pull/48) [`456e0d1`](https://github.com/ogygiajs/bench/commit/456e0d1c22a9718c5018dcdf4511e470d053186b) Thanks [@PuruVJ](https://github.com/PuruVJ)! - Estimated times come with a range from a small model trained on measured changes ("model 1.2 ms, likely 0.9 to 1.6"), next to the weights' estimate in the step table, the ranked findings, blame, case estimates and the audit; `heisenbench calibrate ranges` retrains it.

- [#45](https://github.com/ogygiajs/bench/pull/45) [`6a3d973`](https://github.com/ogygiajs/bench/commit/6a3d973f10ec8290de05866313c924c717bd5aaf) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `heisenbench mutate` plants slowdowns that keep each function's output the same and reports which ones no bench case notices, with a suggested case for each.

- [#22](https://github.com/ogygiajs/bench/pull/22) [`d653894`](https://github.com/ogygiajs/bench/commit/d65389430e0380b6af9630c7e298588bccd9299f) Thanks [@PuruVJ](https://github.com/PuruVJ)! - Prices audit themselves against measured time.

- [#27](https://github.com/ogygiajs/bench/pull/27) [`9dfdc86`](https://github.com/ogygiajs/bench/commit/9dfdc86b9238ec5f96f07cb5774936570636b0cf) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A faster version of a function is accepted only when it is proven the same and cheaper (`heisenbench prove`).

- [#25](https://github.com/ogygiajs/bench/pull/25) [`d7b33d1`](https://github.com/ogygiajs/bench/commit/d7b33d12265f8dcacdee1d06d67ca44df094f7b3) Thanks [@PuruVJ](https://github.com/PuruVJ)! - Findings are ranked by what they cost on real traffic.

- [#24](https://github.com/ogygiajs/bench/pull/24) [`bbceb8e`](https://github.com/ogygiajs/bench/commit/bbceb8e8f3852ed28145f47fbddc335559919334) Thanks [@PuruVJ](https://github.com/PuruVJ)! - Growth is found from recorded calls, with no hand-written scale needed.

- [#46](https://github.com/ogygiajs/bench/pull/46) [`09eb1b0`](https://github.com/ogygiajs/bench/commit/09eb1b06902ea316920e06dd191163a4724900b8) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A release can carry a receipt of its counts that anyone checks by counting the published tarball again, and a registry page compares receipts across versions and packages.

- [#39](https://github.com/ogygiajs/bench/pull/39) [`89ee037`](https://github.com/ogygiajs/bench/commit/89ee037df13a7bd773c27e79db144398492c31e0) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `heisenbench run --source-from <sha>` counts these bench files on another commit's code, so a repo's first PR has a baseline to diff against.

- [#21](https://github.com/ogygiajs/bench/pull/21) [`a733425`](https://github.com/ogygiajs/bench/commit/a733425e008cf4cd56c496a4d03b3188a11e818f) Thanks [@PuruVJ](https://github.com/PuruVJ)! - Anonymous functions keep their id when unrelated code moves, and dependencies are counted by default.

- [#52](https://github.com/ogygiajs/bench/pull/52) [`b2ca24f`](https://github.com/ogygiajs/bench/commit/b2ca24fed5f1b65f8f664d30e467133e9e12d5f8) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `--svelte client` counts Svelte components as client output (hydration, mounting, updates on a DOM a preload brings), and `run --append` adds a second run's cases to the same report, so server and client benches diff as one.

- [#42](https://github.com/ogygiajs/bench/pull/42) [`836708f`](https://github.com/ogygiajs/bench/commit/836708fd2e51860bde637d0615b228aceea730ba) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A dependency upgrade is counted on its own and placed on the package's own lines.

- [#42](https://github.com/ogygiajs/bench/pull/42) [`836708f`](https://github.com/ogygiajs/bench/commit/836708fd2e51860bde637d0615b228aceea730ba) Thanks [@PuruVJ](https://github.com/PuruVJ)! - An upgrade's slowdown is drafted as an issue for the package's maintainers, with a repro timed on both versions.

- [#26](https://github.com/ogygiajs/bench/pull/26) [`a977420`](https://github.com/ogygiajs/bench/commit/a977420f019dca09e1bb6b194193336e9429c94f) Thanks [@PuruVJ](https://github.com/PuruVJ)! - The worst-case search builds valid inputs and steers toward the most work.

### Patch Changes

- [#56](https://github.com/ogygiajs/bench/pull/56) [`89225d9`](https://github.com/ogygiajs/bench/commit/89225d96f95bad22fd4670fe33b27e0bbe060956) Thanks [@PuruVJ](https://github.com/PuruVJ)! - The CI recipe says where generated inputs and build output come from on a first PR counted with `--source-from` (disk, the PR's), and where steps before counting (fixtures, a build) go.

- [#20](https://github.com/ogygiajs/bench/pull/20) [`80ffd77`](https://github.com/ogygiajs/bench/commit/80ffd772e8397d31f6cd3b7381f17b2e4389ad28) Thanks [@PuruVJ](https://github.com/PuruVJ)! - Long joins are cons strings, so building a string in a loop counts as linear, not quadratic.

- [#39](https://github.com/ogygiajs/bench/pull/39) [`89ee037`](https://github.com/ogygiajs/bench/commit/89ee037df13a7bd773c27e79db144398492c31e0) Thanks [@PuruVJ](https://github.com/PuruVJ)! - The diff gives each changed case's steps, base to PR, and its percent, above the per-function table.

- [#39](https://github.com/ogygiajs/bench/pull/39) [`89ee037`](https://github.com/ogygiajs/bench/commit/89ee037df13a7bd773c27e79db144398492c31e0) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A bench file that did not load on one side is listed under "Did not run" in the diff, and its cases are no longer called new or removed.

- [#55](https://github.com/ogygiajs/bench/pull/55) [`b46ed73`](https://github.com/ogygiajs/bench/commit/b46ed7304dea771f67c02fcb09bc1287544dbd1f) Thanks [@PuruVJ](https://github.com/PuruVJ)! - Environment variables that name the checkout (`NODE_OPTIONS` with an `--import` preload, `INIT_CWD`) read as `/heisenbench/root` inside the measuring window, so code that reads them counts the same in every checkout.

- [#36](https://github.com/ogygiajs/bench/pull/36) [`edc8f82`](https://github.com/ogygiajs/bench/commit/edc8f827f67da9e99539b94201badb9542884d98) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A failed case says where it threw (`at helper (src/lib.ts:7:34)`), keeps its frames in the report, and `--debug` prints them all.

- [#38](https://github.com/ogygiajs/bench/pull/38) [`b7951a4`](https://github.com/ogygiajs/bench/commit/b7951a4eba4eba5900fe0843a6d2085319d16470) Thanks [@PuruVJ](https://github.com/PuruVJ)! - The generic growth scaler keeps a circular input circular instead of following it until the stack overflows.

- [#54](https://github.com/ogygiajs/bench/pull/54) [`2df3610`](https://github.com/ogygiajs/bench/commit/2df361084ccc4fcd55dde76878aa8b6c1770289c) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A growth line whose odds back another shape than its fitted exponent (90% or more) leads with that shape and says what the exponent alone reads (`n log n by the odds (>99%), linear by the exponent alone`), in the CLI and in the diff's own counts.

- [#38](https://github.com/ogygiajs/bench/pull/38) [`b7951a4`](https://github.com/ogygiajs/bench/commit/b7951a4eba4eba5900fe0843a6d2085319d16470) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A growth case that overflows the call stack at a size keeps the sizes below it, fitted, and says where it overflowed.

- [#38](https://github.com/ogygiajs/bench/pull/38) [`b7951a4`](https://github.com/ogygiajs/bench/commit/b7951a4eba4eba5900fe0843a6d2085319d16470) Thanks [@PuruVJ](https://github.com/PuruVJ)! - Growth says when no step moved as the input grew, and when a fixed part makes the exponent read low.

- [#57](https://github.com/ogygiajs/bench/pull/57) [`d0b9c48`](https://github.com/ogygiajs/bench/commit/d0b9c483a0e99c319dd6dec3a00a70a155caf5b0) Thanks [@PuruVJ](https://github.com/PuruVJ)! - The odds next to a step change and the ms ranges are now trained on a dataset timed on a quiet 4-core runner, so the odds no longer lean low and the ranges are tighter.

- [#38](https://github.com/ogygiajs/bench/pull/38) [`b7951a4`](https://github.com/ogygiajs/bench/commit/b7951a4eba4eba5900fe0843a6d2085319d16470) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `growth`, `health`, `search` and `audit` take an empty `--out` file or `--out /dev/null` as a new report.

- [#53](https://github.com/ogygiajs/bench/pull/53) [`68f59a7`](https://github.com/ogygiajs/bench/commit/68f59a78330d3ad0f041e6aef7bb782daa708a79) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A count no longer depends on where the project lives: every path the counted code reads (`import.meta`, `__filename`, `require.resolve`, stacks, `process.cwd()`) names the root `/heisenbench/root`, and receipts no longer pad their root to a fixed length.

- [#36](https://github.com/ogygiajs/bench/pull/36) [`edc8f82`](https://github.com/ogygiajs/bench/commit/edc8f827f67da9e99539b94201badb9542884d98) Thanks [@PuruVJ](https://github.com/PuruVJ)! - A type imported without `type` no longer stops a module from loading ("does not provide an export named").

- [#36](https://github.com/ogygiajs/bench/pull/36) [`edc8f82`](https://github.com/ogygiajs/bench/commit/edc8f827f67da9e99539b94201badb9542884d98) Thanks [@PuruVJ](https://github.com/PuruVJ)! - `./x.js` imports of `x.ts` files, and imports with no extension (`./core`, `./parser`), load without a preload.
