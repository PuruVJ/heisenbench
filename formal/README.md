# Formal models

A test tries the orders of events somebody thought of. A model is the same rules written small
enough that a checker can try every order. These are TLA+ models, checked by
[everystate](https://www.npmjs.com/package/everystate) (TLC's language, built to WebAssembly, no
Java).

```bash
pnpm formal                      # every check (about 25 s)
node formal/run.ts --only guard  # the checks whose name contains "guard"
node formal/run.ts --trace       # every expected failure's trace, state by state
```

## Files

- `MeasuringWindowPromise.tla`: what a user is owed, written from the README and
  `docs/how-counting-works.md`, never from the code. Each operator quotes its sentence.
- `MeasuringWindow.tla`: the code's steps, and the promises applied to them.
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

| `Design`       | What it is                                                                                                        |
| -------------- | ----------------------------------------------------------------------------------------------------------------- |
| `main`         | main at 677f1de. A real callback left by code outside the window can run in a settle turn and be counted.         |
| `pr56`         | PR #56 at 1fdf02e. Real timers, fs and fetch wait for the close ("held"); sockets and zlib fail the run ("seen"). |
| `pr56_release` | A candidate fix of #56's round 1: held callbacks run inside the window, their own steps not counted.              |
| `pr56_drain`   | Another candidate: before opening, wait until the work this call's outside code started has run.                  |
| `pr56_r2`      | PR #56 at 9e1208d: at an idle point, release every held callback that came due, uncounted; no limit on the wait.  |
| `pr56_ordered` | A candidate fix of #56's round 2: at an idle point, release one held item of this run, the next in start order.   |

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

`NoFalseStuck` with `Limit`: when the limit passes on work the case awaits, "never finished" is the
owner's ruling, not a false stuck. When it passes on work the case does not await while work it
awaits has come, it is.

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
- A sketch for #59 (`AfterTimeout = "refuse_later_calls"`: after a timeout, the process refuses
  every later measuring call) passes every check. It is a sketch, not a decision.

Planted bugs, each on PR #56's design except `root_only_guard` (on main, where the bug was: PR #56
holds the second call's real setup wait while the first window is open, so the two windows never
overlap there; this holds because the modelled setup wait is a timer, which PR #56 holds; a setup
that waits on a socket would not be held), each failing with a trace:

| Bug                      | What it breaks                                                                                                                     | Fails                           |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `root_only_guard`        | only another root is refused (the guard before PR #54)                                                                             | `OneAtATime`, `GlobalsComeBack` |
| `check_then_await_set`   | an await between the busy check and the set                                                                                        | `OneAtATime`                    |
| `release_not_in_finally` | the guard is released only when the call returns                                                                                   | `GuardReleased`                 |
| `kept_to_real`           | a kept `setTimeout` stays real inside the window (main's behaviour)                                                                | `SameOnEveryRun`                |
| `no_seen_layer`          | no async hook: socket or zlib work from setup is counted                                                                           | `OwnWorkOnly`                   |
| `stream_needs_work`      | the hook flags a socket callback only when its own callback works (the old rule): a socket read that wakes the case is not flagged | `SameOnEveryRun`                |
| `drain_setup_only`       | the drain (with `Limit`) waits for setup's work, not the top level's                                                               | `NoFalseStuck`                  |

`pr56_r2` failing `SameOnEveryRun` on two held items is #56's round 2 finding, the planted bug
for release order. `pr56_ordered` failing `NoFalseStuck` on unawaited work first is the planted bug
for the limit's reading of `NoFalseStuck`.

`main` failing `SameOnEveryRun` is issue #41 (a real bug from history), PR #56 failing
`NoFalseStuck` is its round 1 finding, and both designs failing `NoStrayCode` is issue #59: each
is a planted bug too. `NoStrayCode` and `NoFalseStuck` have no planted bug of their own: the known
bugs #59 and #56 round 1 are the only things that fail them.

### Bounds, and what they cannot see

- One case per call. Two calls in the guard checks, one in the window checks.
- Three runs in the window checks (record, then two measured), one in the guard checks.
- At most one fake timer per case (T, F or K), at most three pieces of outside work per run, at
  most two promises the case awaits. Released callbacks start no new outside work; outside work
  never starts other outside work. So the model cannot see start order picked by the real clock
  (two reads whose callbacks each start a timer); `pr56_ordered` would need that too.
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
- `pr56_r2`, `pr56_ordered` and `pr56_drain` with `Limit` have no guard check (two calls); the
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
