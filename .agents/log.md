# Work log

One line per event: agent started, review verdict, merge, decision. Newest last.

- 2026-12-20: repository split out of ogygiajs/bench at 4ae18a4 (heisenbench 0.4.4 era history kept).
- 2026-12-20: open feedback to triage: Kyle Mathews' 0.4.4 field report,
  https://gist.github.com/KyleAMathews/228437decae2821a99fd82aed62b45eb
- 2026-12-20: Kyle's report triaged. Reproduced and filed #1 (existing value counted as allocation), #2 (splice const price), #3 (non-real root attributes nothing, reported as elided). Health-mode and evidence-labelling asks parked as owner calls (public surface).
- 2026-12-20: consumer glue audit done (ogygia ~11,750 lines, dnd ~2,900). Proposal in docs/proposals/consumer-api.md; owner reading it before any API work.
