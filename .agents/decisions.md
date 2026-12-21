# Standing decisions

The owner's rulings. Read before asking anything. Newest last.

- 2026-12-20: Heisenbench moved out of ogygiajs/bench (`packages/heisenbench`) into its own
  repository, PuruVJ/heisenbench, with its history. The parts of `@bench/compare` it used (noise
  rule, formatting, shards, GC) were copied into `src/compare/`. The ogygia suite stays in
  ogygiajs/bench.
- 2026-12-20: Consumers (ogygia, TanStack dnd) should use Heisenbench mostly as it is, with very
  little custom glue. When a consumer needs more, Heisenbench exposes an explicit, well-designed
  API for it (config, CLI or export), rather than the consumer working around it.
- 2026-12-20: The owner approved every API in `docs/proposals/consumer-api.md` (config, transform,
  gate, pr, affected, contracts, per-case budget and counters, vitest plugin, the small ones, and
  moving the calibration research here). Design details are decided by the agent and logged; the
  shapes in the proposal are the starting point, not frozen.
- 2026-12-20: Heisenbench gets a programmatic API, so consumers never spawn the CLI. Free functions
  exported from the package root (`run`, `diff`, `gate`, `pr`, `affected`, and a
  `HeisenbenchError` with a `code`), not a subpath and not an instance. Each call runs in a child
  process Heisenbench owns and returns typed results. `runBenches` stays as the same-process
  low-level API.
- 2026-12-20: Bytes or leaks a layer cannot place are noted in the report's `measure.notes`, and
  the run exits 0. Bytes read as unknown only when the unplaced bytes are more than 1% of what
  was sampled (PR #34).
- 2026-12-20: The config file (PR #28) has no process-wide build setting. Each call passes its
  own root's settings to every child it starts.
- 2026-12-20: In one process, only one measuring call runs at a time. A second call while one is
  measuring is refused at once with a clear error (#45).
- 2026-12-20: Formal models use TLA+ through `everystate` (a devDependency) with a `pnpm formal`
  script, added with the first model.
- 2026-12-20: `Array.prototype.shift` is priced by the elements it moves, even where V8 can
  avoid the copy (PR #46).
- 2026-12-20: Release 0.5.0 went out first on its own, to prove npm trusted publishing works.
- 2026-12-21: Negative prices are refused when a price file loads (#67).
- 2026-12-21: A case waits up to 5 s for unfinished work its setup started, then fails as "never
  finished". This is a fixed value, not a setting. Unref'd timers are not waited on; they are held
  until the window closes (#56).
- 2026-12-21: An audit round that only a cost per call or a slower engine explains abstains
  instead of clearing the case. A case the constant or the engine explains as a whole gets no
  finding, and the false findings left are written in `docs/calibration.md` (#76).
- 2026-12-21: The full programmatic API ships as `run` and `diff` from the package root, then
  `gate`, `pr` and `affected`, released together as 0.6.0. Inline options replace the config
  file's value for the same key, paths resolve from `root`, and both calls run in a child process.
