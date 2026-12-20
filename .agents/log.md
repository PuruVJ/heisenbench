# Work log

One line per event: agent started, review verdict, merge, decision. Newest last.

- 2026-12-20: repository split out of ogygiajs/bench at 4ae18a4 (heisenbench 0.4.4 era history kept).
- 2026-12-20: open feedback to triage: Kyle Mathews' 0.4.4 field report,
  https://gist.github.com/KyleAMathews/228437decae2821a99fd82aed62b45eb
- 2026-12-20: Kyle's report triaged. Reproduced and filed #1 (existing value counted as allocation), #2 (splice const price), #3 (non-real root attributes nothing, reported as elided). Health-mode and evidence-labelling asks parked as owner calls (public surface).
- 2026-12-20: consumer glue audit done (ogygia ~11,750 lines, dnd ~2,900). Proposal in docs/proposals/consumer-api.md; owner reading it before any API work.
- 2026-12-20: coordinator took over in this thread. PR #21 red only from pkg.pr.new 409 (push and pull_request both publish one head). Filed #22, opened PR #23 (push previews only on main). Decision: branches without a PR get no automatic preview.
- 2026-12-20: started Sonnet reviewer for PR #23 and Opus implementer for #4 (config). #1 waits for a free agent slot (cap 2).
- 2026-12-20: owner asked for a programmatic API (no spawning the CLI). Proposal sent to owner, waiting on shape choice. Note: src/config.ts already has defineConfig with importMetaEnv; runBenches exists but instruments the caller's process (one root per process).
- 2026-12-20: PR #23 round 1 (Sonnet) blocked (2): same-SHA republish on reopen/ready/manual, stale docs. Fixed in 8e35826 (skip step checks the preview URL). Round 2 reviewer started.
- 2026-12-20: owner chose free functions, exported from root (`import { run, diff, gate, pr, affected } from 'heisenbench'`), not a subpath. Each runs in a child Heisenbench owns. runBenches stays as the same-process low-level API.
- 2026-12-20: found sk-islands clones ogygiajs/bench at a pin and builds heisenbench (heisenbench.ts checkout + file-lock.ts, ~900 lines with tests); now replaceable by the npm package or a pkg.pr.new URL.
- 2026-12-20: PR #23 round 2 blocked (1): curl failure failed the step. Fixed in fbfa6f1 (|| true, -m 10, lookup first). Round 3 reviewer started.
- 2026-12-20: PR #23 round 3 (Sonnet) pass at fbfa6f1. Waiting on checks to merge.
- 2026-12-20: started Opus implementer for #1 (alloc freshness).
- 2026-12-20: PR #23 merged (8ce48eb).
- 2026-12-20: #1 implementer done: PR #25 (Map#get/find/reduce/reduceRight no longer charged; Kyle fixture 100 allocs -> 0). Filed #26 (unsized fresh results reported as 0 B). Opus round 1 reviewer started.
- 2026-12-20: PR #21 merged (c28cb5d). AGENTS.md, decisions, log and ws.mjs now on main.
