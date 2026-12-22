# Formal models

A test tries the orders of events somebody thought of. A model is the same rules written small
enough that a checker can try every order. These are TLA+ models, checked by
[everystate](https://www.npmjs.com/package/everystate) (TLC's language, built to WebAssembly, no
Java).

```bash
pnpm formal                      # every check (about 5 s of checking; --trace makes it about 30 s)
node formal/run.ts --only guard  # the checks whose name contains "guard"
node formal/run.ts --trace       # every expected failure's trace, state by state
```

## Files

- `MeasuringWindowPromise.tla`: what a user is owed, written from the README and
  `docs/how-counting-works.md`, never from the code. Each operator quotes its sentence.
- `MeasuringWindow.tla`: the code's steps, and the promises applied to them.
- `ProcessShutdownPromise.tla` and `ProcessShutdown.tla`: the same pair for how `run` and `diff`
  end their processes (model 2).
- `GateStepsPromise.tla` and `GateSteps.tla`: the same pair for how `gate` runs its steps one
  after another (model 3).
- `PrPoolPromise.tla` and `PrPool.tla`: the same pair for how `pr` runs bench files at once and
  ends (model 4).
- `Planted.tla`: `Bug("name")`, how a check plants a bug.
- `run.ts`: every check and what it must give.

## How `pnpm formal` decides

Each check is one configuration of a model (a design, a case shape, the outside work, planted
bugs):

- `holds`: these properties are checked together and must pass, at the pinned number of distinct
  states. A model change that moves the number fails the run until `states` is updated on purpose.
- `NoOwnOk` must fail too: some order ends with the case `ok` and counting exactly its own work.
  So nothing in `holds` passes only because no case is ever `ok`.
- `fails`: each property is checked alone and must fail with a trace. These are the planted bugs,
  and the known bugs of a design with their issue.

## Model 1: the measuring window and who holds the process

The code: `src/loader/one-root.ts` (`measuring`, the guard), `src/runner.ts` (`run_case`: fresh
copy, setup under `within`, open, the case, settle, close and snapshot, teardown),
`src/runtime/determinism.ts` (open, close, settle's real `setImmediate` turns), and PR #56's
`src/runtime/outside.ts` (real callbacks started outside the window are held back or seen).

One step is one stretch of synchronous code between two awaits. Other code can run between two
steps, never inside one. Two parts are one step only where the code has no real turn between them,
and the model says why at each one: the guard's check and set; `det.open` up to the case's first
await (the case starts as a microtask, before settle's first real turn); `det.close`, the
snapshot and teardown's synchronous part (`outside` calls teardown before its first await).

Between the end of setup and `det.open` the code has only microtasks (`within`'s race and
`finally`), whether setup returned at once or its own real wait just resumed. The model keeps
that place as its own state, `"open"`, and lets no real callback, real timer or settle turn run
while any call is there (`RealTurn`). `pr56_drain`'s wait really awaits, so it is its own state,
`"drain"`, where real turns do come.

### Designs

| `Design`           | What it is                                                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `main`             | main at 677f1de. A real callback left by code outside the window can run in a settle turn and be counted.                                   |
| `pr56`             | PR #56 at 1fdf02e. Real timers, fs and fetch wait for the close ("held"); sockets and zlib fail the run ("seen").                           |
| `pr56_release`     | A candidate fix of #56's round 1: held callbacks run inside the window, their own steps not counted.                                        |
| `pr56_drain`       | Another candidate: before opening, wait until the work this call's outside code started has run.                                            |
| `pr56_r2`          | PR #56 at 9e1208d: at an idle point, release every held callback that came due, uncounted; no limit on the wait.                            |
| `pr56_ordered`     | A candidate fix of #56's round 2: at an idle point, release one held item of this run, the next in start order.                             |
| `pr56_drain_unref` | The owner's design for #56 round 3: `pr56_drain` with the 5 s limit, but a timer marked unref is not waited on; it is held until the close. |

`Limit = TRUE` adds the owner's 5 s limit on waiting for setup's unfinished work, abstractly: at each
wait, the work comes first or the limit passes first, and both orders are explored. `pr56_ordered`
waits for the next item in order; past the limit the case never finished. `pr56_drain` with `Limit`
waits only for the kinds PR #56 tracks (real timeouts, immediates, fs, fetch: `outside_pending`),
not sockets (the seen layer watches those); past the limit the case never finished and its window
never opens.

### Properties

| Property          | Promise (quoted in `MeasuringWindowPromise.tla`)                                               |
| ----------------- | ---------------------------------------------------------------------------------------------- |
| `SameOnEveryRun`  | README: "an exact number per function and per line, the same on every run"                     |
| `OwnWorkOnly`     | README "`setup` builds the input outside the measuring window"; AGENTS.md (#56's docs replace) |
| `OneAtATime`      | README: "a second of them, on any root, is refused at once"                                    |
| `GuardReleased`   | README: "once the first ends, the next call runs as it would alone"                            |
| `GlobalsComeBack` | the same sentence: a call that ended leaves the real globals                                   |
| `NoStrayCode`     | the same sentence: no code of a call that ended runs while the next call measures              |
| `NoFalseStuck`    | no docs sentence yet; README "`fn` may be async." is the nearest; PR #56's test 71674c8        |

`SameOnEveryRun` is about all behaviours at once, and an invariant sees one. It is checked as
"every `ok` count equals `Own`", the case's own work in the design's own order: everything outside
already done when the window opens, or, for the designs that release held work at an idle point
(`pr56_r2`, `pr56_ordered`), each awaited promise settling at an idle point, after the fake timers
armed before it. `NoOwnOk` failing shows `Own` is reached as an `ok` count. So where
`SameOnEveryRun` fails too, there are two different `ok` counts.

`pr56_drain_unref` (always with `Limit`) is the owner's design, modelled as the code must run it:

1. When setup's code ends (it returned, or its own real wait resumed and it returned), check at
   once, with no await before the check (`"drain_check"`, no real turn): is any one-shot outside
   work of this call still pending and ref'd? One-shot work is a real timeout or immediate, an fs
   callback, an fs.promises or fetch result, a timers/promises sleep, from the top level, setup,
   the previous teardown, or a callback of any of them. A timeout or immediate counts only while
   Node's `hasRef()` says true, read at that moment. A timers/promises sleep started with
   `{ ref: false }` (`setTimeout(ms, v, { ref: false })`, `setImmediate(v, { ref: false })`) is an
   unref'd timer: the wrapper reads `options.ref === false` when the sleep starts (it cannot change
   later) and the drain skips that token. fs, fetch and other promise tokens have no ref state:
   always waited on. Intervals and sockets: never (the async hook watches sockets).
2. Nothing pending: `det.open` follows in the same microtasks. Else wait in real turns, checking
   again each turn with `hasRef()` read live, until nothing is pending (then open, with no real
   turn between the check and `det.open`), or the run's 5 s budget passes (the case fails as never
   finished and its window never opens).
3. In the window, every held kind (ref'd or unref'd) that comes due waits for the close. Nothing
   is released at an idle point. Settle's stuck rule does not wait on held work.

Item attributes: `ref` (FALSE when the timer is unref'd when the code that started it returns),
and `act`/`arg`: a callback can start another item (a `kid`), or call `.ref()` or `.unref()` on
one. The drain reads `ref` live.

`NeverFails` (every run ends without a failure) is not a docs promise: it is the owner's check
"a case that does not await the unref'd timer is ok every run". `NoOwnOk` and `NeverFails` failing
in one check means the real clock picks between `ok` and failed.

`NoFalseStuck` with `Limit`: when the limit passes on work the case awaits, "never finished" is the
owner's ruling, not a false stuck. A drain past its budget (`DrainLate`) is never a false stuck
either, by the owner's ruling, even when the work it waits on is work the case does not await
(docs admission 1). After the window opens, when the limit passes on work the case does not await
while work it awaits has come, it is a false stuck.

### What the checks show

| Check                                      | main                            | PR #56                       | release    | drain |
| ------------------------------------------ | ------------------------------- | ---------------------------- | ---------- | ----- |
| setup leaves a real timer                  | fails Same, Own (#41)           | holds                        |            |       |
| top-level timer, setup socket, teardown    | fails Same, Own (#41)           | holds                        | holds      | holds |
| a kept `setTimeout` called in the case     | fails Same (#41)                | holds                        |            |       |
| the case awaits work its setup started     | fails Same, Own (#41), never ok | fails NoFalseStuck, never ok | fails Same | holds |
| the same, setup then waits on a real event | fails Same, Own (#41)           | fails NoFalseStuck           |            |       |
| two calls, a setup times out, a throw      | fails Stray, Same, Own (#59)    | fails Stray (#59)            |            |       |

The round 2 designs (`ordered` and `drain 5 s` with `Limit`):

| Check                                           | PR #56 r2  | ordered            | drain 5 s |
| ----------------------------------------------- | ---------- | ------------------ | --------- |
| setup leaves a real timer                       |            | holds              | holds     |
| top-level timer, setup socket, teardown         | holds      | holds              | holds     |
| a kept `setTimeout` called in the case          |            | holds              | holds     |
| the case awaits work its setup started          | holds      | holds              | holds     |
| the same, setup then waits on a real event      | fails Same | fails Same         | holds     |
| the case awaits a socket read its setup started |            | holds, never ok    | holds     |
| the case awaits two held items (round 2's case) | fails Same | holds              | holds     |
| the same, setup then waits on a real event      |            | fails Same         | holds     |
| unawaited work first, then work the case awaits |            | fails NoFalseStuck | holds     |
| the case awaits work its top level started      |            |                    | holds     |

The owner's design, `pr56_drain_unref` (all with `Limit`). Every config of the drain table above
also holds on it, at these state counts: 39, 872, 21, 36, 45, 42, 33 (never ok: nothing ref'd is
pending, so the window opens at once and the socket read always lands inside it and is flagged,
as on PR #56), 57, 78, 54. New configs:

| Check                                                                              | States | Result                                                                  |
| ---------------------------------------------------------------------------------- | -----: | ----------------------------------------------------------------------- |
| (a) setup leaves an unref'd timer the case does not await                          |     83 | holds, and `NeverFails` holds: ok every run                             |
| (a) the same, setup then waits on a real event                                     |    165 | holds, `NeverFails` holds                                               |
| (b) the case awaits an unref'd timer its setup started                             |     11 | fails NoFalseStuck in every order, never ok                             |
| (b) the same, setup then waits on a real event                                     |     48 | fails NoFalseStuck; ok also reachable: by the clock                     |
| (b) the case awaits an unref'd timer its top level started                         |     45 | fails NoFalseStuck; ok also reachable: may be by the clock (see bounds) |
| (b) setup starts ref'd work it does not use, then an unref'd timer the case awaits |     75 | fails NoFalseStuck; ok also reachable: by the clock                     |
| (c) a ref'd timer whose callback starts the timer the case awaits                  |     45 | holds                                                                   |
| (c) a ref'd timer whose callback calls `.ref()` on the unref'd timer it awaits     |     54 | holds                                                                   |
| (c) a ref'd timer whose callback calls `.unref()` on the timer the case awaits     |     75 | fails NoFalseStuck; ok also reachable: by the clock                     |
| (c) an unref'd timer starts the ref'd timer the case awaits                        |     13 | fails NoFalseStuck in every order, never ok                             |
| (c) the same, setup then waits on a real event                                     |     78 | fails NoFalseStuck; ok also reachable: by the clock                     |
| (c) an unref'd timer starts a ref'd timer, nothing awaited                         |    297 | holds; `NeverFails` fails (run 2's budget, below)                       |

`SameOnEveryRun`, `OwnWorkOnly`, `OneAtATime`, `GuardReleased`, `GlobalsComeBack` and
`NoStrayCode` hold on every `pr56_drain_unref` config: never two `ok` counts, never outside work
in an `ok` count. Only `NoFalseStuck` fails, and only where the case awaits a timer that is
unref'd at the drain check (rule 2, the owner's choice). A drain past its budget is never a false
stuck, by the owner's ruling.

"never ok": no order ends with the case `ok` (`own_ok: false` in `run.ts`), so what holds there
holds only because no case is ever `ok`.

Also shown:

- PR #56, a case that awaits work its setup started, where setup returns with the read still
  pending (PR #56's test 71674c8): no real turn comes before the window opens, so the read is
  always held, and the case is failed as never finishing in every order. The same failure every
  time, as 71674c8 says. On main the read always lands inside the window, and its chained work is
  counted.
- The same case, where setup then waits on a real event of its own: the read can land during
  that wait. On PR #56 the case ends `ok` when it does, and is failed as never finishing when it
  lands after the window opens. Which one depends on the real clock: never a wrong count, but a
  flaky failure. On main, an `ok` count holds the case's own work or the read's work too, by the
  real clock.
- `release` lets the awaited work resume the case inside the window. A fake timer the case armed
  then runs before or after it, by the real clock, and two `ok` counts differ. `drain` passes
  every check, within its bound below.
- On main, issue #59's stray setup code is counted in the next call's case. With PR #56 a stray
  real timer is held until the window closes, so no count moves, but the code still runs while the
  next call measures.
- PR #56 at 9e1208d (`pr56_r2`), round 2's case (setup returns p1 and p2, the code after p1 arms a
  fake timer that sets `flag`, the code after p2 does big work if `flag`, else small work): both
  held items come due before the first idle point and are released together (small work), or p1
  alone, then its fake timer, then p2 (big work). By the real clock: 162 or 6156 in the review.
  Trace: `Open > RealCallback > RealCallback > SettleReleaseAll > SettleTimer > SettleDone`, three
  runs, `ok` with the small count.
- `pr56_r2` and `pr56_ordered`, a case that awaits work its setup started, where setup then waits
  on a real event: the work lands before the window opens (the case goes on at once, before its
  fake timer runs) or is held and released at an idle point (after it). Two `ok` counts. Trace
  (ordered): `Setup > RealCallback > RealCallback > Open > SettleDone`, `ok` with work a only,
  where the idle-point order gives a and b. The same for two items. This is why releasing one at a
  time in a fixed order is not enough: whether a piece of work is held at all is the real clock's
  pick, unless no real turn comes between its start and the open.
- `pr56_ordered`, setup first starts work the case never awaits (a library's 30 s timer), then a
  read the case awaits: the case waits for the first item in order, and past the limit it is
  failed as never finishing while the read it awaits has come. Trace: `Open > SettleTimer >
  SettleLate`. It fails every time the first item takes over 5 s, not only by the clock.
- `pr56_drain` with `Limit` passes every check, on every window config above plus two held items
  (with and without setup's own real wait), a read the top level started, and unawaited work
  first. Its only use of the real clock: work that ends near 5 s after setup gives `ok` or "never
  finished" by run. Never two `ok` counts.
- `pr56_drain_unref`, (b), a case that awaits an unref'd timer its setup started: when setup
  returns at once, no real turn comes before the check, the timer is never waited on, so it is
  held and the case is failed as never finishing in every run (trace: `Setup > DrainCheck > Open >
  SettleTimer > SettleStuck`). The same every run. But when any real turn comes between the
  timer's start and the check (setup's own real wait, a top-level timer and the fresh import's
  turns, or the drain waiting on other ref'd work), the timer may run in that turn: then the case
  ends `ok` with its own count. Which one is the real clock's pick (ok trace: `Setup >
  RealCallback > RealCallback > DrainCheck > Open > SettleDone`).
- (c), `.unref()` later: a ref'd timer whose callback unrefs the timer the case awaits. The drain
  waits for both; if the callback comes first, the awaited timer is unref'd at the next check, so
  it is held and the case never finishes. If the awaited timer comes first, `ok`. By the clock.
  Trace: `DrainCheck > RealCallback > Drain > Open > SettleTimer > SettleStuck`.
- (c), `.ref()` later: an unref'd awaited timer that a ref'd callback refs again is waited on from
  that check on, so the case never fails falsely (holds, 54 states). This needs `hasRef()` read at
  each check: planted `ref_flag_sticks` (a flag set when `unref()` is called) fails it.
- (c), an unref'd timer whose callback starts ref'd work: if the timer runs during the drain, its
  child is waited on like any outside work (planted `kids_untracked` fails without it). If it is
  held, it runs after run 1's close, and the ref'd work it starts is pending at run 2's drain:
  run 2 waits for it, and past the budget run 2 never finished. Trace: `... SettleDone > Fresh >
  RealCallback > Setup > DrainCheck > DrainLate > Finish`. The code's pending list is process-wide,
  so this is what the code does.
- A sketch for #59 (`AfterTimeout = "refuse_later_calls"`: after a timeout, the process refuses
  every later measuring call) passes every check. It is a sketch, not a decision.

Planted bugs, each on PR #56's design except `root_only_guard` (on main, where the bug was: PR #56
holds the second call's real setup wait while the first window is open, so the two windows never
overlap there; this holds because the modelled setup wait is a timer, which PR #56 holds; a setup
that waits on a socket would not be held), each failing with a trace:

| Bug                      | What it breaks                                                                                                                         | Fails                           |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `root_only_guard`        | only another root is refused (the guard before PR #54)                                                                                 | `OneAtATime`, `GlobalsComeBack` |
| `check_then_await_set`   | an await between the busy check and the set                                                                                            | `OneAtATime`                    |
| `release_not_in_finally` | the guard is released only when the call returns                                                                                       | `GuardReleased`                 |
| `kept_to_real`           | a kept `setTimeout` stays real inside the window (main's behaviour)                                                                    | `SameOnEveryRun`                |
| `no_seen_layer`          | no async hook: socket or zlib work from setup is counted                                                                               | `OwnWorkOnly`                   |
| `stream_needs_work`      | the hook flags a socket callback only when its own callback works (the old rule): a socket read that wakes the case is not flagged     | `SameOnEveryRun`                |
| `drain_setup_only`       | the drain (with `Limit`) waits for setup's work, not the top level's                                                                   | `NoFalseStuck`                  |
| `unref_not_held`         | `pr56_drain_unref`: an unref'd timer is not held in the window, so it runs in a settle turn and is counted                             | `OwnWorkOnly`, `SameOnEveryRun` |
| `drain_waits_unref`      | `pr56_drain_unref`: the drain waits for unref'd timers too, so a case that never awaits one fails past the limit                       | `NeverFails`                    |
| `drain_skips_ref`        | `pr56_drain_unref`: the drain waits for no timer, ref'd or not (round 1's finding again)                                               | `NoFalseStuck`                  |
| `ref_flag_sticks`        | `pr56_drain_unref`: a timer once unref'd stays skipped after `.ref()` (a flag, not `hasRef()`)                                         | `NoFalseStuck`                  |
| `kids_untracked`         | `pr56_drain_unref`: the drain does not wait for work an outside callback starts                                                        | `NoFalseStuck`                  |
| `drain_waits_turn`       | `pr56_drain_unref`: the drain awaits a real turn before its first check, so (b) gives ok on some runs instead of never finished on all | `NoOwnOk`                       |

`pr56_r2` failing `SameOnEveryRun` on two held items is #56's round 2 finding, the planted bug
for release order. `pr56_ordered` failing `NoFalseStuck` on unawaited work first is the planted bug
for the limit's reading of `NoFalseStuck`.

`main` failing `SameOnEveryRun` is issue #41 (a real bug from history), PR #56 failing
`NoFalseStuck` is its round 1 finding, and both designs failing `NoStrayCode` is issue #59: each
is a planted bug too. `NoStrayCode` and `NoFalseStuck` have no planted bug of their own: the known
bugs #59 and #56 round 1 are the only things that fail them.

### What the docs must admit (the owner's design)

1. A case waits for setup's one-shot work even when it does not use it (a slow read, a 3 s
   timer): its run starts later, and that work counts against the run's 5 s budget.
2. Work that ends near 5 s after setup gives `ok` on some runs and "never finished" on others.
3. A case that awaits a timer marked unref (`timer.unref()`, often inside a library) is not
   waited for: the case fails as never finished. When a real turn comes between the timer's start
   and the window (setup awaits something real, the timer comes from the top level, or setup also
   left ref'd work), the timer may run first (for a top-level timer only if the code has a real
   turn between the top level and setup, which it may not: then it is never finished every run), and the case is `ok` on some runs and "never
   finished" on others. The fix for the user: `await` the work in setup, or do not unref it.
4. An unref'd timer held in the window runs after the close. Ref'd work its callback starts is
   waited for by the next run, and counts against that run's budget: run 1 `ok`, run 2 "never
   finished" is possible.
5. A socket or other unwatched work the case awaits lands in the window and fails the run (as on
   PR #56). The drain does not wait for it.

### Bounds, and what they cannot see

- One case per call. Two calls in the guard checks, one in the window checks.
- Three runs in the window checks (record, then two measured), one in the guard checks.
- At most one fake timer per case (T, F or K), at most three pieces of outside work per run, at
  most two promises the case awaits. Outside work starts other outside work only one level deep
  (`act: "start"`, a `kid`), and `act` runs only in `Fire`. So the model cannot see a start order
  picked by the real clock across deeper chains (two reads whose callbacks each start a timer
  whose callbacks start more); `pr56_ordered` would need that too.
- The model's `ref` stands for both kinds of unref'd timer: a Timeout or Immediate with `hasRef()`
  false, and a timers/promises sleep started with `{ ref: false }` (fixed at start).
- Dropping 9e1208d's "not stuck while `outside_pending()`" rule is argued, not checked: the
  10 minute watchdog is not in the model, so no check fails if the rule stays. With it, a case
  that awaits a held unref'd timer would hang until the watchdog.
- `Close` puts `det.close`, snapshot and teardown's synchronous part in one step. PR #56's
  `runner.ts` has `await outside_flushed()` between them, which gives real turns. No count moves:
  both sides are outside code, and `Fire` can already run before the next `Fresh`.
- `Limit` is abstract: no clock, only "the work first" or "the limit first" at each wait. It
  cannot tell a 5 s budget per wait from one per run, nor see how long a run takes.
- `pr56_drain`'s wait is modelled as a place where real turns come even when nothing is pending.
  An implementation that goes on at once when nothing is pending has fewer orders, not more.
- Counts are steps per tag (`<<call, "a" | "b" | "out">>`), not real numbers. The model sees
  whose work a count holds and how much of it, not what the code computes.
- When real turns come: at every await of a real event (a fresh import's file read, a setup's
  own wait, settle's `setImmediate` turns, `pr56_drain`'s wait, the report's write), and between
  a fresh import's top level and setup's synchronous part (the code may have none there; nothing
  counted depends on it). Never from the end of setup to `det.open` (`pc = "open"`), never inside
  a step. The model has no setup or teardown that waits on something real without a timeout check
  (`SetupAwaits` is the only one, and teardown waits on nothing real).
- PR #56's seen layer fails a measured run only when a marked callback ran counted code
  (`foreign_steps > 0`); in the model, a stream callback whose `work` is false is not flagged, unless it wakes the case
  (then the case's own steps run in the same marked turn and count as foreign). In the model a
  wake always adds a step to the case's count; the real hook flags only when more than zero steps
  are counted (`foreign_steps > 0`), so a real case that counts no steps after its await is not
  flagged.
- Real work comes due within settle's idle limit (1000 turns): a case is failed as stuck only
  when no pending real callback can run. Slower real work is out of the model.
- `pr56_drain` without `Limit` waits for every piece of outside work to run. Work that never ends
  (an interval, a server) would hang it; the model has none. With `Limit` it waits for held kinds
  only. Intervals are not in the model at all: an interval tick must never be waited on.
- `pr56_drain_unref`: a timer's ref state changes only in an outside callback (`act`), at a real
  turn. Not modelled: `.ref()` or `.unref()` called by the case inside the window (the timer is
  held either way, so it cannot change a count); `.unref()` called in setup's own continuation
  after a real wait (the same as a callback doing it); a held timer's ref state after the close
  (the next run's check reads it live, as for any pending timer). `act` runs only when a callback
  runs as a real callback (`Fire`), not in `Release` (`pr56_r2`, `pr56_ordered`); no check gives
  those designs an `act`.
- One level of kids: a kid starts nothing. A chain of three is the same rule applied twice.
- The drain's waits are polls: the model lets other callbacks run between the last waited one
  and the check that ends the wait. An implementation that ends the wait inside the last
  callback's microtasks has fewer orders.
- `pr56_r2`, `pr56_ordered`, `pr56_drain` and `pr56_drain_unref` have no guard check (two calls); the
  guard checks run on `main` and `pr56`. A released stray setup callback is not modelled.
- Not modelled: prices and V8; GC timing (finalizers drain between runs); real IO contents; the
  watchdog thread (it ends a behaviour, it does not reorder one); the hooks thread and its copy
  of the root claim; work that finishes as a V8 task with no event-loop callback (issue #60: the
  model's two kinds are "held" and "seen"); code that took a real timer function before PR #56's
  guards were installed; nested and overlapping `case_world` holds.
- The guard's other entries (`runGrowth`, `replayRecords`, ...) take the same guard: one kind of
  call stands for all of them.

### When a check fails

- `BAD ... states N, pinned M`: the model changed. If on purpose, update `states` in `run.ts`.
- `BAD ... FAILED invariant X`: a property that should hold does not. Run with `--trace`, map
  each step to the code (the comment on each action names the code it stands for), and decide: a bug in the
  code (file an issue, fix it test-first in its own PR), or a wrong model (fix the model).
- `BAD ... expected to fail, got ok`: a planted bug no longer breaks its property, so the property
  is vacuous for it. Fix the property or the bug.

## Model 2: how `run` and `diff` end their processes

The code: `src/api/launch.ts` (`start_child`, in the caller), the child's side in `src/cli.ts`
(`channel_exit`, what the child does after its last `exit` listener) and `src/cli-main.ts`
(`send_result`), and `src/proc.ts` (`kill_process_tree`, `watch_supervisor`).

The design, as the model runs it:

1. The child is started detached, so it leads a process group of its own.
2. The child sends `result` on its channel once its files are written whole (`Result`), or the
   error it stopped on. A child that ends with neither has no answer, whatever its exit code.
3. When the child ends by itself (its `exit` event: a normal end, `process.exit`, a signal its
   handler turned into an exit), every `exit` listener runs first, the code under test's too
   (`Exit`), and any of them may start a process. Only then does the child kill every process
   below it (`kill_process_tree` sparing itself) and exit (`Final`). These are two steps because
   the bench's listeners run between them. The kill runs after `process.emit('exit')` returns, and
   in `process.reallyExit` for an `exit` listener that calls `process.exit` again. Code under
   test may call `process.emit('exit')` by hand (`HandEmit`, outside event `emit`): that runs the
   listeners but not the kill. Only the real exit does: the outermost `exit` emit, with
   `process._exiting` set (Node sets it before it emits `exit`, on the natural end and in
   `process.exit`; checked on Node 26.4, the oldest supported).
4. An abort or the limit kills the child's whole tree from the caller, until the caller sees the
   child's `exit` (a child that died a moment before still has its group killed).
5. When the caller sees the child's `exit`, it kills the child's group. A process left in the
   group whose parent is gone (the child crashed) is reached only that way. The limit's timer is
   cleared here.
6. The promise settles on `close`, never on `exit`. Node emits `close` after `exit`.
7. The caller's own `exit` listener kills the tree of every child whose `exit` it has not seen.
   If the caller is killed with no handler run, the child's watch thread sees its parent gone
   and kills the child's whole tree.

How it settles: an abort first (if the signal aborts, or `onEvent` throws, before the promise
settles, it rejects `ABORTED`, even when `result` came first), then the limit, then `result` (or
the child's error), else `PROCESS_EXITED`.

### Properties

| Property          | Promise (quoted in `ProcessShutdownPromise.tla`)                                       |
| ----------------- | -------------------------------------------------------------------------------------- |
| `Gone`            | README: "When the promise settles, every process the call started has ended."          |
| `AbortRejectsP`   | README: "If `signal` aborts before the promise settles, ... rejects ... `ABORTED`."    |
| `LimitRejectsP`   | README: "Past `limits.run.timeoutMs` ... rejects with `LIMIT_EXCEEDED`."               |
| `NoResultUnsentP` | README: "A child that ends before it sends its result ... never with a report."        |
| `CallerGone`      | README: "If the calling process exits, or is killed, the call's processes go with it." |

`NeverResult`, `NeverAborted`, `NeverLimit`, `NeverExited` and `NeverCallerGone` must each fail
where a check names them: that outcome is reached, so what holds there is not vacuous.

### Planted bugs

| Bug                      | The broken design                                                   | Fails             |
| ------------------------ | ------------------------------------------------------------------- | ----------------- |
| `settle_on_exit`         | settle on `exit`, not `close` after the group kill                  | `Gone`            |
| `kill_child_only`        | abort kills the child alone (`child.kill()`)                        | `Gone`            |
| `kill_group_only`        | abort kills the child's group alone (`kill(-pid)`)                  | `Gone`            |
| `no_self_kill`           | the child exits without killing what is below it                    | `Gone`            |
| `no_exit_group_kill`     | the caller does not kill the child's group on its `exit`            | `Gone`            |
| `kill_in_first_listener` | the kill runs in the child's first `exit` listener                  | `Gone`            |
| `kill_on_any_emit`       | a hand-made `exit` emit runs the kill and closes the channel        | `Gone`            |
| `kill_on_nested_emit`    | a hand-made `exit` emit inside a real `exit` listener runs the kill | `Gone`            |
| `first_cause_wins`       | a `result` sent before the abort resolves the promise               | `AbortRejectsP`   |
| `crash_resolves`         | an exit with no `result` is read as a result                        | `NoResultUnsentP` |
| `watch_kills_self_only`  | the watch thread kills the child alone                              | `CallerGone`      |

### Bounds, and what they cannot see

- Issue #43: a process whose parent and group leader both exited before a kill reads the process
  table is in no tree and no group the kill reaches. It outlives the call (check
  `shutdown bound #43`).
- A child that dies with no handler run (out of memory, SIGKILL from outside) cannot kill what
  is below it. A detached grandchild then hangs from init, in a group of its own, and outlives the
  call (check `shutdown bound: the child crashes, a detached grandchild`). A grandchild in the
  child's group is still killed (step 4).
- `kill_process_tree` is one step. The code stops each process it finds and reads the table
  again, up to `TREE_ROUNDS` times. A tree that still grows after that, or a process started by
  the root itself after the last read, is not modelled. In `Final` the root is the child, which
  is not stopped: a worker thread of the bench's that starts a process while the child ends can
  start it after the last read.
- `Final` runs after `process.emit('exit')` returns, or in `process.reallyExit`. Code under test
  that replaces `process.emit` with a function of its own (not calling the one it found), or
  `process.reallyExit`, can skip it; the model does not see that code. Neither does it see code
  that sets `process._exiting` itself before a hand-made `exit` emit: that runs the kill early,
  as the planted `kill_on_any_emit` does.
- The channel is file descriptor 3, and a bench that writes on fd 3 (or a process it starts
  that gets fd 3) writes on the channel: it can forge the channel or break it. A line that is
  not a message makes the call fail (`FAILED`; the CLI says so and exits 1); a forged `result`
  line is not seen as forged. The model's `sent` is the child's own. The channel is not on a
  higher fd: the caller would have to hold every fd below it open while the child starts, and
  that races the caller's other threads (Node aborts, or the call hangs).
- The tree is at most two deep, and the child starts each kind of grandchild once. Deeper trees
  use the same kill rule.
- A grandchild that holds the child's pipes and is never killed keeps `close` from firing, so
  the promise never settles. That is a hang, not a broken promise, and invariants cannot see
  it. In the bounds above, with `PipeHeld`, the call hangs instead of settling early.
- The watch thread is one step after the caller goes. In the code it polls every 200 ms.
- One call. Concurrent calls each own their child and do not share processes. Their shared
  files (`out`, `cache`) can race (issue #42); the model does not see files.

## Model 3: how `gate` runs its steps

The code: `src/api/gate.ts` (`gate`, its `step` helper) over `src/api/launch.ts` (`start_child`,
which also starts the shell of `tests.command`).

The design, as the model runs it:

1. The steps run one after another (count the benches, take stock, the test command, replay,
   take stock of the base). Each is one process: a child of the CLI, or the shell that runs
   `tests.command`. Each is started detached, so it leads a process group of its own.
2. Before a step starts, the call checks its stop signal (the caller's `signal`, or the limit's
   timer, which aborts the same signal), then sends the step's `start` event (`Ready`). That
   event is the caller's own code, and it may stop the call. Then `start_child` checks the signal
   again and spawns the step, with nothing between the two (`Begin`). Once the call has stopped,
   no step starts: `Begin`'s check is the one that holds.
3. A stop kills the running step's whole tree, until the step's `exit` is seen (`Stop`).
4. A CLI child kills every process below it when it ends by itself (model 2's `Final`). The test
   command's shell does not (`End`).
5. When the call sees a step's `exit`, it kills the step's group (`ExitSeen`): a test runner's
   workers are in it.
6. A step is over on `close`, after that group kill, never on `exit` (`Close`). Only then can
   the next one start.
7. The promise settles once no step runs: rejected after a stop, else with the report
   (`Settle`).

### Properties

| Property       | Promise (quoted in `GateStepsPromise.tla`)                                                                              |
| -------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `NoLateStep`   | README: "If `signal` aborts (or `limits.gate.timeoutMs` passes) between two steps, no later step starts."               |
| `Gone`         | README: "When the promise settles, every process the call started has ended, the test command's whole tree among them." |
| `StopRejectsP` | README: "If `signal` aborts before the promise settles ... the promise rejects with `ABORTED`."                         |

`NeverResult` and `NeverAborted` must each fail: both outcomes are reached.

### Planted bugs

| Bug                | The broken design                                             | Fails        |
| ------------------ | ------------------------------------------------------------- | ------------ |
| `no_stop_check`    | `start_child` spawns a step without checking the stop signal  | `NoLateStep` |
| `kill_leader_only` | a stop kills the step's own process, not its tree             | `Gone`       |
| `no_group_kill`    | the call does not kill a step's group when it sees its `exit` | `Gone`       |
| `settle_on_exit`   | a step is over on `exit`, before its group is killed          | `Gone`       |

### Bounds, and what they cannot see

- A process the test command starts detached (a group of its own) and leaves running when it
  exits by itself is in no tree and no group the call reaches, so it outlives the call (check
  `gate steps bound`). A stop while the test command still runs does reach it: it is in the
  tree.
- One step's own end (exit listeners, a crash, the caller going away) is model 2, not repeated.
  So are its bounds (#43).
- The git commands that read the base run to their end in the calling process, between steps.
  They start no process that outlives them and are not modelled.
- Three steps, two kinds. More steps repeat the same rules.

## Model 4: how `pr` runs bench files at once, and how it ends

The code: `src/pr/pool.ts` (`run_pool`, in the caller), `src/api/pr.ts` (the stop, the budget,
the merge, and the base tree's removal in `finally`), and each job's child through
`src/api/launch.ts` (`start_child`, model 2). Files: `PrPoolPromise.tla` (the README's promises)
and `PrPool.tla` (the steps).

A job is one bench file on one side. The design, as the model runs it:

1. The pool starts a job while fewer than `jobs` run. In one stretch of code it checks the stop,
   sends the job's `start` event, checks the stop again, and calls `start_child`, which checks its
   own signal before it spawns (`Launch`). An `onEvent` that throws on that event stops the call,
   and the job does not start (`LaunchThrow`).
2. Each job has its own limit, `limits.run.timeoutMs` (start_child's timer, `FileLimit`).
3. A stop (the signal, an `onEvent` throw, `limits.pr`, the budget) aborts one signal that every
   running job's child listens to: all are killed in one stretch of code (`Abort`, `Limit`,
   `Budget`).
4. A job ends when `start_child` settles, which it does only once the child's whole tree is gone
   (model 2). Only then is its status written and its slot freed (`Record`). A killed job may
   still have sent its report: it is `stopped` all the same.
5. The pool resolves once no job runs, and every job has started or the call is stopped
   (`Drain`).
6. Unless aborted or past the limit, the merge: jobs never started are `budget`, and every
   report is read (`Merge`).
7. `finally` removes the base tree and the scratch files (`Remove`), then the promise settles: an
   abort first, then the limit, then the result (`Settle`).

### Properties

| Property            | Promise (quoted in `PrPoolPromise.tla`)                                                                                 |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `Gone`              | README: "When the promise settles, every process the call started has ended, and the base tree it wrote is gone."       |
| `RemovedAfterGoneP` | README: "The base tree is removed only after every process that could read it has ended."                               |
| `NoLateStart`       | README: "No bench file starts after `signal` aborts, after `limits.pr.timeoutMs` passes, or after the budget runs out." |
| `AtMostJobsP`       | README: "At most `jobs` bench files run at once."                                                                       |
| `EveryJobEndedP`    | README: "Every picked bench file is in `files` once for each side, with one status ..."                                 |
| `OkInTime`          | README: "A file is `ok` only when its own run sent its report before its limit passed ..."                              |
| `MergeAfterEndP`    | README: "The result is merged only after every file has ended ..."                                                      |
| `AbortRejectsP`     | README: "If `signal` aborts before the promise settles, ... rejects with `ABORTED` ..."                                 |
| `LimitRejectsP`     | README: "Past `limits.pr.timeoutMs` the same happens, and the promise rejects with `LIMIT_EXCEEDED`."                   |

`NeverResult`, `NeverAborted`, `NeverLimit`, `NeverOk`, `NeverFailed`, `NeverStopped`,
`NeverBudget` and `NeverFull` (every slot in use at once) must each fail where a check names them.

### Planted bugs

| Bug                  | The broken design                                                                     | Fails               |
| -------------------- | ------------------------------------------------------------------------------------- | ------------------- |
| `no_stop_check`      | no stop check before a job starts (the pool's and start_child's)                      | `NoLateStart`       |
| `record_on_timer`    | a file's limit writes `stopped` and frees its slot before its tree is gone            | `AtMostJobsP`       |
| `settle_on_stop`     | the pool resolves at once on a stop, with jobs still running                          | `RemovedAfterGoneP` |
| `merge_early`        | the pool resolves once every job has started                                          | `MergeAfterEndP`    |
| `timeout_reads_sent` | a report sent by a job its limit killed is `ok`                                       | `OkInTime`          |
| `drop_unstarted`     | jobs the budget kept from starting are left out of the result                         | `EveryJobEndedP`    |
| `no_finally`         | the base tree is removed only after a merge                                           | `Gone`              |
| `budget_wins`        | a call whose budget ran out resolves with its result even if aborted after            | `AbortRejectsP`     |
| `budget_beats_limit` | a call whose budget ran out resolves with its result even if `limits.pr` passed after | `LimitRejectsP`     |

`no_stop_check` is planted twice: once with the budget, once with an `onEvent` that throws on a
job's `start` event.

### Bounds, and what they cannot see

- Two jobs, run one at a time or both at once. More jobs use the same steps; the pool has no
  rule that depends on the number past two (a third job is one more `wait` that `Launch` takes).
- A job's processes are one unit, `alive`. Model 2 checks that `start_child` settles only once
  the child's whole tree is gone, with its bounds (issue #43, a detached grandchild of a child
  killed from outside). Those bounds hold here for each job.
- The caller exits, or is killed, while the call runs: each job's processes go (model 2), but the
  base tree stays in the temp folder. Not modelled.
- The budget's timer and `limits.pr` are each one step. The time they take is not modelled, only
  the orders they can come in.
- What the merge computes (the reports, the diff, the section) is checked by tests
  (`test/pr-merge.test.ts`, `test/pr-section.test.ts`), not here.
- The steps before the pool (writing the trees from git, the installs) are steps like `gate`'s:
  each checks the stop signal before it starts, and an install is one `start_child` with the stop
  signal (model 3's pattern). They are not modelled again here; `test/pr-api.test.ts` checks that
  a stop during them leaves no process and no temp folder.
