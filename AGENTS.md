# How agents work in this repository

Heisenbench is a benchmark engine. Its whole promise is that a count is exact and the same on every
run. Every rule below protects that promise, or protects the owner's time.

## Start of every session

- Read `.agents/decisions.md` first: the owner's rulings, so they are never asked again.
- Read `.agents/log.md`: what is open, merged, running and parked.
- After every meaningful event (an agent started, a review verdict, a merge, a decision), add one
  line to `.agents/log.md`. The log carries the work across context resets.

## Planning work

- **One change, one PR.** Every bug gets a GitHub issue first, then its own PR. A bug never rides
  along inside an unrelated PR.
- **Big asks become a work order:** numbered items, each one PR, in dependency order. Write the
  order down, with the reason for each wait.
- **Before starting an issue**, check that no open PR already covers it, and that no open branch
  touches the same files. If one does, sequence the work.
- **Fix the class, not the instance.** When a bug turns up, find every site of the same pattern
  (every builtin priced the same wrong way, every path compared without `realpath`) and fix them
  in one PR.
- **Scope discipline.** A tooling or docs PR touches no engine code and weakens no test. Anything
  else it finds goes in the PR body or gets its own issue. If an agent widens scope, send it back.
- **Stop at public surface.** A new CLI flag, export, report field, schema version, price-file
  format or default needs the owner's yes before anyone builds it. So does any policy value.
- **Measure before answering.** When the owner asks whether something would work, try it for
  real, then give options with a recommendation. Follow the owner's choice even when it is not the
  recommended one.

## What counts as done

- **A bug fix is two commits.** First a test that fails on the old code: run it, and write how it
  failed in the commit message. Then the fix. The test name states the behaviour in plain words.
  - A test-only fix may be one commit if the failing run on `main` is in the PR body.
- **A change to what Heisenbench counts or prices** also needs:
  - a planted case in `heisenbench verify` that the change must catch (and that the old code
    misses, or misprices);
  - the counts that moved, old → new, for the affected fixtures, in the PR body;
  - a check that the counts stay byte-identical across fresh processes.
- **A refactor that should not change output:** run the same cases before and after and diff the
  reports byte for byte. Same for the built `dist/`.
- **A layer that can fail to see something must say so.** A missing match, an unattributed frame or
  a skipped file is reported as unknown or inconclusive, never as a measured zero.
- **Flakes.** Order-dependent tests are bugs. Keep every failing fuzz seed as a test. Never re-run
  a real failure hoping it passes.
- **Local checks before every push:**
  ```bash
  pnpm format
  pnpm typecheck
  pnpm lint
  pnpm test
  node src/cli.ts verify            # the planted cases; every one must pass
  pnpm fuzz -- --seed 1 --runs 60 --jobs 4
  ```
  CI (`.github/workflows/check.yml`) runs the same, plus the oldest supported Node.
- **Merge rule:** every check passes and the merge state is clean. Squash merge with the expected
  head SHA, so the merge refuses if the head moved. Then log the merge and fast-forward local
  `main`.

## Formal models

- Any part with a lifecycle or concurrency (the measuring window, child processes and their
  shutdown, the results branch, shards and GC) gets a model before a protocol change.
- Each documented promise becomes a property that quotes the README or docs sentence it checks.
- Model the code's real steps. Never merge two steps into one atomic step if other code can run
  between them.
- Every property gets a planted bug: a broken version of the design that must fail it with a trace.
  A property no planted bug can fail is vacuous.
- Write down each bound and what it cannot see.
- When a model finds a real bug: file an issue, then fix it in a separate test-first PR.

## Agents, reviewers and checkouts

- **At most 2 agents at once**, reviewers included. Each gets its own git worktree. When it
  finishes, remove the worktree by its exact path. Never touch another project's worktrees.
- **Every worktree goes in the VS Code workspace** `~/Projects/ogygia.code-workspace` while it is in
  use, and comes out when its work is done: `node .agents/ws.mjs add <path> "<issue>: <what>"`, then
  `node .agents/ws.mjs remove <path>`. The script only touches entries named `heisenbench: …`; never
  add, move or remove anyone else's entries in that file.
- **Start agents with T3 `delegate_task` and `isolation: "worktree"`.** Right after launch, find
  the child's worktree path (`git worktree list`) and add it to the workspace file. Remove it when
  the agent's PR merges or the agent stops.
- **Tiers:**
  - **Easy** (docs, wording): no reviewer.
  - **Medium** (tests, scripts, CI, small fixes): implementer, then one cheaper-model review.
  - **Hard** (`src/runtime`, `src/transform`, prices and weights, measuring layers, report schema,
    formal models): top-model implementer, then a top-model review.
- **A brief is the agent's only context.** It holds the goal, what is already measured or ruled
  out, the exact files, these rules, the commands to run, and the required last line:
  `PR <url>, head <sha>, checks <state>`. It also says: do not merge, do not review your own work.
- **Reviewers read cold.** Give them the PR and the claims to check, never your conclusion. Ask
  them to re-run the claims, mutate guards (a `<` to `<=` must fail a named test), and look for
  vacuous tests and weakened assertions.
- **Review rounds:**
  - Record each round in the PR body:
    `Round <n>, head <full sha>, <model>: pass | blocked (<count>)`, and what was done about each
    finding.
  - From round 2, review only what changed since the last reviewed head. A finding in code that
    already existed at round 1 becomes an issue.
  - Any new head, even a clean merge of `main`, needs a round that names that exact head.
  - After 3 failed rounds, stop, rethink the design or the scope, and tell the owner.
- Fix small findings yourself (a sentence, a comment, a PR body) and push to the PR branch.
- **No polling.** No sleep loops, no timed status checks. Watch PRs and let completion events
  wake you.

## Branches, commits and PRs

- `main` is development. Never force push. Bring `main` in by merging, never rebasing.
- Every change users see gets a changeset (`pnpm changeset`): one sentence, at most 40 words, about
  what changed for users. Tests, CI and docs-only changes get none. `.changeset/README.md` has the
  release flow.
- Comments: JSDoc on exports, and `// @why <fact> (test: file › name)` where a reason is not
  obvious. Before deleting a comment, write the test that would fail without what it says.
- No customer, employer or vendor names anywhere, except in a field report someone shared on
  purpose.
- Format before committing. Do not commit badly formatted code and fix it later.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. PR bodies end with
  `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.
- Name the issue as `Issue: #N`. Never use a closing phrase ("fixes #N"): the coordinator closes
  issues after the merge.

## Reporting to the owner

- Plain sixth-grade words. Short sentences. No em dashes, no preamble.
- The answer first, then short bullets. "Also found" goes last.
- Ask one question at a time, with 2 to 4 options and the recommended one first. Only ask about
  real owner calls; decide the rest and log the decision.
- Report outcomes plainly: what merged, what waits on what, what is running, what failed and why.
- When you are wrong, say so plainly and fix it.
