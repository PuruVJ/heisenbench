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
