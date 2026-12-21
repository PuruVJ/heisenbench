---- MODULE MeasuringWindow ----
\* The measuring window and who holds the process: src/loader/one-root.ts `measuring` (the guard),
\* src/runner.ts run_case (`run_once`: fresh copy, setup under `within`, open, the case, settle,
\* close and snapshot, teardown), src/runtime/determinism.ts (open, close, settle's real
\* setImmediate turns), and PR #56's src/runtime/outside.ts (real callbacks held back or seen).
\*
\* One step is one stretch of synchronous code between two awaits: other code (a real timer, an
\* IO callback, another call) can run between two steps and never inside one. Where the code has
\* no real turn between two parts, they are one step, and the comment on it says why. Where two
\* steps are apart only by microtasks (an await of a promise that settles without a real event),
\* the model keeps them apart but lets no real callback run between them: `pc = "open"` is such a
\* place (see RealTurn).
\*
\* Design picks the code:
\*   "main"          main at 677f1de: settle turns the real loop, and any real callback left by
\*                   code outside the window can run there and be counted (issue #41).
\*   "pr56"          PR #56 at 1fdf02e: real timers, fs and fetch callbacks started outside wait
\*                   until the window closes ("held"); other work started outside (a socket,
\*                   zlib) is seen by an async hook and fails a measured run ("seen"); a real
\*                   setTimeout kept by reference goes to the fake loop.
\*   "pr56_release"  a candidate fix of PR #56's round 1 finding (a case that awaits work its
\*                   setup started never finishes): held callbacks run inside the window after
\*                   all, and their own steps are not counted.
\*   "pr56_drain"    another candidate: before the window opens, wait until the work this call's
\*                   outside code started has run. With Limit, it waits only for held kinds
\*                   (timers, fs, fetch; the seen layer watches the rest) and fails the case as
\*                   never finishing once the 5 s limit passes.
\*   "pr56_r2"       PR #56 at 9e1208d: held callbacks wait in `deferred`; when the fake loop is
\*                   idle and the case has not finished, settle releases every one that came due,
\*                   uncounted (release_held), and the case goes on counted. While one-shot
\*                   outside work is pending, settle is not idle (outside_pending, no limit).
\*   "pr56_ordered"  a candidate fix of PR #56's round 2: at an idle point, release exactly one
\*                   held item of this run, the next by start order; if it has not come due yet,
\*                   wait for it (with Limit, up to the 5 s limit, then the case never finished).
\*   "pr56_drain_unref"  the owner's design for PR #56 round 3: pr56_drain with Limit, but a timer
\*                   marked unref (`timer.unref()`) is not waited on: like every held kind, it is
\*                   held until the window closes. The drain checks at once when setup's code ends
\*                   ("drain_check", no real turn): nothing ref'd pending, the window opens; else it
\*                   waits in real turns, reading each timer's ref state (hasRef()) live at every
\*                   check. Nothing is released at an idle point inside the window.
EXTENDS Naturals, FiniteSets, Planted

CONSTANTS
    Design,
    \* What the case does in its window: "timers" (work a, then a fake timer doing work b),
    \* "kept" (work a, then work b through a setTimeout the bench file kept by reference),
    \* "awaits" (arms a fake timer T doing work b, awaits promise 1 its setup started, then does
    \* work a and clears T), or "two" (PR #56 round 2's case: `a = p1.then(() => arm fake timer
    \* F, which sets flag)`, `b = p2.then(() => flag ? work b : work a)`, `await Promise.all`).
    Shape,
    \* What each run's outside code leaves running, a set of
    \* [kind |-> "timer" (setTimeout, setImmediate, fs, fetch: what PR #56 holds; each item fires
    \*           once, so no setInterval) or
    \*           "stream" (a socket, a worker message, zlib: what PR #56 can only see),
    \*  from |-> "top" (the fresh copy's top level), "setup" or "teardown",
    \*  res  |-> the promise its callback settles: 0 none, 1 or 2 (the case awaits 1, or 1 and 2),
    \*  work |-> its callback runs counted code,
    \*  ord  |-> its place in the order the outside code starts things (distinct per item),
    \*  ref  |-> FALSE when the timer is marked unref (`timer.unref()`) when the outside code that
    \*           started it returns (only pr56_drain_unref reads it),
    \*  act  |-> what its callback does to other work: "none", "start" (starts the item whose ord is
    \*           `arg`, a `kid`), "ref" or "unref" (calls `.ref()` or `.unref()` on this run's item
    \*           whose ord is `arg`),
    \*  arg  |-> that ord (0 for "none"),
    \*  kid  |-> TRUE when a callback starts it (act "start"), not the outside code itself]
    Work,
    \* The measuring calls (runBenches) in the one process.
    Calls,
    \* Runs of each case: run 1 records IO, the rest replay it and are measured.
    Runs,
    \* `within` may give up on a setup that awaits (after OUTSIDE_LIMIT_MS on the real clock).
    Timeouts,
    \* Setup awaits a real event of its own before it returns.
    SetupAwaits,
    \* A call may throw at its end (writing the report fails), past the cases.
    Throws,
    \* What a timed-out setup leaves: "release" (main and PR #56: the call goes on and releases
    \* the guard while the setup still runs), or "refuse_later_calls" (a sketch for issue #59:
    \* the process refuses every later measuring call).
    AfterTimeout,
    \* The owner's 5 s limit on waiting for setup's unfinished work can pass while a design waits
    \* (pr56_ordered at an idle point, pr56_drain before the window). Abstract: at every such
    \* wait, the work either comes first or the limit passes first, and both orders are explored.
    Limit

VARIABLES
    pc,         \* each call's place in its code
    run,        \* each call's current run of its case
    busy,       \* the guard's flag (globalThis[Symbol.for('heisenbench.measuring')])
    poisoned,   \* the #59 sketch: a timed-out setup made the process refuse later calls
    open,       \* each call's Determinism has its window open
    globals,    \* who patched the globals: "real", or the call whose open patched them
    saved,      \* what each call's open saved, and its close puts back
    count,      \* the runtime's counters, process-wide: steps per tag <<call, work>>
    snap,       \* each call's snapshot of each run
    failed,     \* each call's case failed (stuck, a seen callback, a timed-out setup)
    result,     \* each call's report of its case
    pend,       \* real callbacks pending on the real event loop
    fake,       \* each call's fake timers
    casest,     \* each call's case in its window: "idle", "waiting" on its promise, "finished"
    resolved,   \* each call's promises from setup (ids 1, 2) that have settled
    got,        \* the promises whose settling the case has seen (its code after them ran)
    held,       \* pr56_r2, pr56_ordered: callbacks that came due while a window was open (`deferred`)
    foreign,    \* PR #56's async hook saw a callback from outside the window counted inside it
    falsestuck, \* a case was failed as never finishing while the work it waits on was coming
    stray       \* code of a call that ended ran while another call measured

vars == <<pc, run, busy, poisoned, open, globals, saved, count, snap, failed, result, pend, fake,
          casest, resolved, got, held, foreign, falsestuck, stray>>

P == INSTANCE MeasuringWindowPromise

Tags == Calls \X {"a", "b", "out"}
Zero == [t \in Tags |-> 0]
Charge(c, t) == [c EXCEPT ![t] = @ + 1]

\* Between taking the guard and releasing it.
Measuring == {"fresh", "setup", "setup_wait", "drain_check", "drain", "open", "settle", "done"}
\* The runs the self-check compares: the two measured runs (or the only run).
Measured == IF Runs >= 3 THEN {Runs - 1, Runs} ELSE {Runs}

Pr56 == Design \in {"pr56", "pr56_release", "pr56_drain", "pr56_r2", "pr56_ordered", "pr56_drain_unref"}
\* Held callbacks wait in `deferred` and settle releases them at an idle point.
Releases == Design \in {"pr56_r2", "pr56_ordered"}
\* PR #56's held layer: a real timer, fs or fetch callback started outside waits for the close.
Holds == Design \in {"pr56", "pr56_drain", "pr56_drain_unref"}
\* PR #56's seen layer: the async hook (det.open(mode, steps) and det.foreign_steps).
Seen == Pr56 /\ ~Bug("no_seen_layer")
\* PR #56: a real setTimeout kept by reference and called inside the window goes to the fake loop.
KeptToFake == Pr56 /\ ~Bug("kept_to_real")

AnyOpen == \E c \in Calls : open[c]

\* A real turn of the event loop can come now: no call is between the end of its setup and its
\* det.open. In src/runner.ts run_once, `await outside('setup', ...)` goes through `within`
\* (Promise.race(...).finally(...)): when setup itself waits on nothing real, or once its own wait
\* has resumed, only microtasks run from setup's return to rt.reset() and det.open. So no real
\* callback (Fire), no real timer (TimesOut) and no settle turn runs while a call is at "open".
\* pr56_drain's wait really awaits, so it is its own place, "drain", where real turns come.
\* pr56_drain_unref first checks without awaiting ("drain_check"): no real turn there either.
RealTurn == ~\E c \in Calls : pc[c] \in {"open", "drain_check"}
\* Where setup's code ends: pr56_drain waits for this call's outside work first; pr56_drain_unref
\* checks first (planted drain_waits_turn: it awaits a real turn before its first check).
AfterSetup ==
    CASE Design = "pr56_drain" -> "drain"
      [] Design = "pr56_drain_unref" -> IF Bug("drain_waits_turn") THEN "drain" ELSE "drain_check"
      [] OTHER -> "open"

\* A piece of work of call `e`'s run `r`. `ref0`: its ref state when it was started (a later
\* `.ref()` or `.unref()` changes `ref`, never `ref0`).
Of(e, r, w) == [kind |-> w.kind, from |-> w.from, res |-> w.res, work |-> w.work, ord |-> w.ord,
                ref |-> w.ref, ref0 |-> w.ref, act |-> w.act, arg |-> w.arg, kid |-> w.kid,
                call |-> e, run |-> r]
Item(e, w) == Of(e, run[e], w)
Leaves(e, from) == {Item(e, w) : w \in {x \in Work : x.from = from /\ ~x.kid}}
Plain(kind, from) == [kind |-> kind, from |-> from, res |-> 0, work |-> TRUE, ord |-> 0,
                      ref |-> TRUE, act |-> "none", arg |-> 0, kid |-> FALSE]
SetupAwaitItem(e) == Item(e, Plain("timer", "setup_await"))
KeptItem(e) == Item(e, Plain("kept", "case"))
\* Its callback settles a promise the case may await, or starts work that does.
Leads(i) == i.res # 0 \/ (i.act = "start" /\ \E w \in Work : w.ord = i.arg /\ w.res # 0)
\* What its callback does to other pending work `p` (pend without it).
Act(i, p) ==
    CASE i.act = "start" -> p \cup {Of(i.call, i.run, w) : w \in {x \in Work : x.ord = i.arg}}
      [] i.act \in {"ref", "unref"} ->
           {IF j.call = i.call /\ j.run = i.run /\ j.ord = i.arg
            THEN [j EXCEPT !.ref = (i.act = "ref")] ELSE j : j \in p}
      [] OTHER -> p
Promises == {1, 2}

\* A pending real callback can run at this real turn (PR #56 holds a timer-kind one while any
\* window is open: its guarded wrapper defers it, and it runs after the close).
\* (Planted unref_not_held: a timer marked unref is not held, so it runs inside the window.)
Fireable(i) == i.kind = "timer" => ~(Holds /\ AnyOpen /\ ~(Bug("unref_not_held") /\ ~i.ref))

\* The work each case owns, in the design's own order: with everything outside done before its
\* window opens, or, where settle releases held work at an idle point (Releases), with each
\* awaited promise settling at an idle point, after every fake timer armed before it ran ("awaits":
\* T runs, then work a; "two": F sets flag, then work b). NoOwnOk shows each check reaches it.
Own(e) == [t \in Tags |->
    IF t[1] # e THEN 0
    ELSE IF Shape \in {"timers", "kept"} THEN (IF t[2] = "out" THEN 0 ELSE 1)
    ELSE IF Shape = "awaits" THEN
        (IF t[2] = "a" THEN 1 ELSE IF t[2] = "b" /\ Releases THEN 1 ELSE 0)
    ELSE \* "two"
        (IF t[2] = "a" /\ ~Releases THEN 1 ELSE IF t[2] = "b" /\ Releases THEN 1 ELSE 0)]
NotOwn(e) == {t \in Tags : t[1] # e \/ t[2] = "out"}

Init ==
    /\ pc = [e \in Calls |-> "start"]
    /\ run = [e \in Calls |-> 1]
    /\ busy = FALSE
    /\ poisoned = FALSE
    /\ open = [e \in Calls |-> FALSE]
    /\ globals = "real"
    /\ saved = [e \in Calls |-> "real"]
    /\ count = Zero
    /\ snap = [e \in Calls |-> [r \in 1..Runs |-> Zero]]
    /\ failed = [e \in Calls |-> FALSE]
    /\ result = [e \in Calls |-> "none"]
    /\ pend = {}
    /\ fake = [e \in Calls |-> {}]
    /\ casest = [e \in Calls |-> "idle"]
    /\ resolved = [e \in Calls |-> Promises]
    /\ got = [e \in Calls |-> {}]
    /\ held = {}
    /\ foreign = [e \in Calls |-> FALSE]
    /\ falsestuck = FALSE
    /\ stray = FALSE

\* measuring(): claim_root, `if (g[BUSY]) throw`, `g[BUSY] = true`, then `await fn()`. The check
\* and the set have no await between them: one step.
Enter(e) ==
    /\ pc[e] = "start"
    /\ IF Bug("root_only_guard")
       \* before PR #54: only another root was refused
       THEN /\ pc' = [pc EXCEPT ![e] = "fresh"]
            /\ busy' = TRUE
            /\ UNCHANGED result
       ELSE IF busy \/ poisoned
       THEN /\ pc' = [pc EXCEPT ![e] = "refused"]
            /\ result' = [result EXCEPT ![e] = "refused"]
            /\ UNCHANGED busy
       ELSE IF Bug("check_then_await_set")
       \* an await between the check and the set
       THEN /\ pc' = [pc EXCEPT ![e] = "entering"]
            /\ UNCHANGED <<busy, result>>
       ELSE /\ pc' = [pc EXCEPT ![e] = "fresh"]
            /\ busy' = TRUE
            /\ UNCHANGED result
    /\ UNCHANGED <<run, poisoned, open, globals, saved, count, snap, failed, pend, fake, casest,
                   resolved, got, held, foreign, falsestuck, stray>>

EnterSet(e) ==
    /\ pc[e] = "entering"
    /\ pc' = [pc EXCEPT ![e] = "fresh"]
    /\ busy' = TRUE
    /\ UNCHANGED <<run, poisoned, open, globals, saved, count, snap, failed, result, pend, fake,
                   casest, resolved, got, held, foreign, falsestuck, stray>>

\* fresh_copy: the import reads the file (real IO, so real turns come before it), then runs the
\* bench file's top level again, which may leave real work. Bound: the model lets a real turn
\* come between the top level and setup's synchronous part, which the code may not have; nothing
\* counted depends on it, since both run outside every window.
Fresh(e) ==
    /\ RealTurn
    /\ pc[e] = "fresh"
    /\ pend' = pend \cup Leaves(e, "top")
    \* the promises this copy's top level starts are new (unsettled)
    /\ resolved' = [resolved EXCEPT ![e] = @ \ {w.res : w \in {x \in Work : x.from = "top"}}]
    /\ pc' = [pc EXCEPT ![e] = "setup"]
    /\ UNCHANGED <<run, busy, poisoned, open, globals, saved, count, snap, failed, result, fake,
                   casest, got, held, foreign, falsestuck, stray>>

\* setup's synchronous part: it leaves its work, starts the promises the case may await, and may
\* await a real event of its own (then `within` races it against the time limit).
Setup(e) ==
    /\ pc[e] = "setup"
    /\ pend' = pend \cup Leaves(e, "setup")
                    \cup (IF SetupAwaits THEN {SetupAwaitItem(e)} ELSE {})
    /\ resolved' = [resolved EXCEPT ![e] = @ \ {w.res : w \in {x \in Work : x.from = "setup"}}]
    /\ pc' = [pc EXCEPT ![e] = IF SetupAwaits THEN "setup_wait" ELSE AfterSetup]
    /\ UNCHANGED <<run, busy, poisoned, open, globals, saved, count, snap, failed, result, fake,
                   casest, got, held, foreign, falsestuck, stray>>

\* `within` rejects: run_once throws, run_case rejects, count() reports the case failed and the
\* call goes on. The setup's own await is still pending and will run its code later (#59).
TimesOut(e) ==
    /\ Timeouts
    /\ RealTurn
    /\ pc[e] = "setup_wait"
    /\ failed' = [failed EXCEPT ![e] = TRUE]
    /\ poisoned' = (poisoned \/ AfterTimeout = "refuse_later_calls")
    /\ pc' = [pc EXCEPT ![e] = "done"]
    /\ UNCHANGED <<run, busy, open, globals, saved, count, snap, result, pend, fake, casest,
                   resolved, got, held, foreign, stray, falsestuck>>

\* What pr56_drain waits for: with Limit, the one-shot kinds PR #56 tracks (a real timeout,
\* immediate, fs callback, fs.promises or fetch result: `outside_pending`); without it, every
\* piece of work (a bound: a socket that never ends would hang it). pr56_drain_unref also skips a
\* timer marked unref at the moment of the check (Node's hasRef(), read live), and waits for work
\* that outside callbacks start (kids). Planted bugs: drain_skips_ref (waits for no timer at all),
\* drain_waits_unref (waits for unref'd ones too), ref_flag_sticks (a timer once unref'd stays
\* skipped after `.ref()`: a flag set by unref(), not hasRef()), kids_untracked (work a callback
\* starts is not waited for).
Waited(i) == i.ref /\ ~(Bug("ref_flag_sticks") /\ ~i.ref0)
Drains(e, i) ==
    /\ i.call = e
    /\ i.from \in {"top", "setup", "teardown"}
    /\ (Limit => i.kind = "timer")
    /\ ~(Bug("drain_setup_only") /\ i.from # "setup")
    /\ (Design = "pr56_drain_unref" =>
          /\ ~Bug("drain_skips_ref")
          /\ ~(Bug("kids_untracked") /\ i.kid)
          /\ (Waited(i) \/ Bug("drain_waits_unref")))

\* pr56_drain_unref: setup's code has ended (it returned, or its own real wait resumed and it
\* returned); `if (outside_pending_ref())` runs in the same microtasks, with no await before it.
\* Nothing to wait for: det.open follows with no real turn. Else the wait starts.
DrainCheck(e) ==
    /\ pc[e] = "drain_check"
    /\ pc' = [pc EXCEPT ![e] = IF \E i \in pend : Drains(e, i) THEN "drain" ELSE "open"]
    /\ UNCHANGED <<run, busy, poisoned, open, globals, saved, count, snap, failed, result, pend, fake,
                   casest, resolved, got, held, foreign, falsestuck, stray>>

\* pr56_drain: wait (real turns come) until every piece of work this call's outside code started
\* has run. The wait's promise settles in the last such callback's microtasks, so from here to
\* det.open no real turn comes ("open"). pr56_drain_unref re-checks at a real turn of its own (a
\* poll), so other callbacks (an unref'd timer) can run between the last waited one and the check:
\* the model lets them (Drain is not forced the moment nothing is left).
Drain(e) ==
    /\ pc[e] = "drain"
    /\ ~\E i \in pend : Drains(e, i)
    /\ pc' = [pc EXCEPT ![e] = "open"]
    /\ UNCHANGED <<run, busy, poisoned, open, globals, saved, count, snap, failed, result, pend, fake,
                   casest, resolved, got, held, foreign, falsestuck, stray>>

\* pr56_drain with Limit: the 5 s limit passes while the drain still waits. The case is failed as
\* never finishing (the owner's ruling), and its window never opens.
DrainLate(e) ==
    /\ Limit
    /\ RealTurn
    /\ pc[e] = "drain"
    /\ \E i \in pend : Drains(e, i)
    /\ failed' = [failed EXCEPT ![e] = TRUE]
    /\ pc' = [pc EXCEPT ![e] = "done"]
    /\ UNCHANGED <<run, busy, poisoned, open, globals, saved, count, snap, result, pend, fake,
                   casest, resolved, got, held, foreign, falsestuck, stray>>

\* The case's code that runs when the promises in `n` settle, in one microtask drain, from count
\* `c`, fake timers `fk`, seen promises `g` and state `st`. Microtask order within the drain does
\* not move a count here: in "two", work b reads flag, and flag is set only by the fake timer F,
\* which runs on a later settle turn.
Resume(e, n, c, fk, g, st) ==
    LET new == n \ g IN
    CASE Shape = "awaits" ->
           IF 1 \in new
           THEN [count |-> Charge(c, <<e, "a">>), fake |-> fk \ {"T"}, got |-> g \cup {1},
                 st |-> "finished"]
           ELSE [count |-> c, fake |-> fk, got |-> g, st |-> st]
      [] Shape = "two" ->
           LET flag == 1 \in g /\ "F" \notin fk
               g2 == g \cup new
           IN [count |-> IF 2 \in new THEN Charge(c, <<e, IF flag THEN "b" ELSE "a">>) ELSE c,
               fake |-> IF 1 \in new THEN fk \cup {"F"} ELSE fk,
               got |-> g2,
               st |-> IF g2 = Promises THEN "finished" ELSE st]
      [] OTHER -> [count |-> c, fake |-> fk, got |-> g, st |-> st]

\* rt.reset(), det.open (saves and patches the globals), builtins.install, then
\* `Promise.resolve().then(() => c.fn(ctx))` and the first await of settle. The case's first part
\* runs as a microtask before settle's first real turn, and an awaited promise that has already
\* settled resumes in the same microtask drain: one step, no real callback between.
Open(e) ==
    /\ pc[e] = "open"
    /\ open' = [open EXCEPT ![e] = TRUE]
    /\ saved' = [saved EXCEPT ![e] = globals]
    /\ globals' = e
    /\ foreign' = [foreign EXCEPT ![e] = FALSE]
    /\ LET a == Charge(Zero, <<e, "a">>) IN
       CASE Shape = "timers" ->
              /\ count' = a
              /\ fake' = [fake EXCEPT ![e] = {"T"}]
              /\ casest' = [casest EXCEPT ![e] = "finished"]
              /\ UNCHANGED <<pend, got>>
         [] Shape = "kept" ->
              /\ count' = a
              /\ casest' = [casest EXCEPT ![e] = "finished"]
              /\ UNCHANGED got
              /\ IF KeptToFake
                 THEN /\ fake' = [fake EXCEPT ![e] = {"K"}]
                      /\ UNCHANGED pend
                 ELSE /\ pend' = pend \cup {KeptItem(e)}
                      /\ fake' = [fake EXCEPT ![e] = {}]
         [] Shape \in {"awaits", "two"} ->
              \* "awaits" arms T first, then awaits promise 1; "two" registers both thens
              LET r == Resume(e, resolved[e], Zero, IF Shape = "awaits" THEN {"T"} ELSE {}, {},
                              "waiting")
              IN /\ count' = r.count
                 /\ fake' = [fake EXCEPT ![e] = r.fake]
                 /\ got' = [got EXCEPT ![e] = r.got]
                 /\ casest' = [casest EXCEPT ![e] = r.st]
                 /\ UNCHANGED pend
    /\ pc' = [pc EXCEPT ![e] = "settle"]
    /\ UNCHANGED <<run, busy, poisoned, snap, failed, result, resolved, held, falsestuck, stray>>

\* A real callback runs, at any real turn: one of settle's setImmediate turns, or any await of any
\* call outside its window. Its code counts into the process-wide counters (a window's open resets
\* them, so what runs outside every window is dropped there). A promise it resolves resumes its
\* waiters in the same microtask drain. Where settle releases held work (Releases), a held kind
\* that comes due while a window is open runs no code: `guarded` (or `held`'s then) pushes it to
\* `deferred`.
Fire(i) ==
    /\ RealTurn
    /\ i \in pend
    /\ Fireable(i)
    /\ IF Releases /\ i.kind = "timer" /\ AnyOpen
       THEN /\ held' = held \cup {i}
            /\ pend' = pend \ {i}
            /\ UNCHANGED <<count, pc, stray, resolved, got, casest, fake, foreign>>
       ELSE
       LET e == i.call
           \* pr56_release: a held callback runs inside the window, its own steps not counted
           uncounted == Design = "pr56_release" /\ i.kind = "timer" /\ AnyOpen
           resumes_setup == i.from = "setup_await" /\ pc[e] = "setup_wait" /\ run[e] = i.run
           is_stray == i.from = "setup_await" /\ ~resumes_setup
           settles == i.res # 0 /\ i.run = run[e]
           wakes == settles /\ casest[e] = "waiting"
           c1 == IF i.from = "case" THEN Charge(count, <<e, "b">>)
                 ELSE IF i.work /\ ~uncounted THEN Charge(count, <<e, "out">>)
                 ELSE count
           r == Resume(e, IF wakes THEN {i.res} ELSE {}, c1, fake[e], got[e], casest[e])
       IN /\ count' = r.count
          \* what its callback starts, refs or unrefs (bound: only here, not in Release)
          /\ pend' = Act(i, pend \ {i})
          \* setup resumes and returns; `within` and `outside` settle in microtasks
          /\ pc' = IF resumes_setup THEN [pc EXCEPT ![e] = AfterSetup] ELSE pc
          /\ stray' = (stray \/ (is_stray /\ \E c \in Calls \ {e} : pc[c] \in Measuring))
          /\ resolved' = IF settles THEN [resolved EXCEPT ![e] = @ \cup {i.res}] ELSE resolved
          /\ casest' = [casest EXCEPT ![e] = r.st]
          /\ fake' = [fake EXCEPT ![e] = r.fake]
          /\ got' = [got EXCEPT ![e] = r.got]
          /\ UNCHANGED held
          \* the hook marks the callback, and every step until the next event-loop callback; a
          \* measured run fails only when the marked steps are more than zero (foreign_steps > 0),
          \* so a callback that runs no counted code is not flagged, unless it wakes the case: the
          \* case's own steps then run in the same marked turn and count as foreign
          \* (planted stream_needs_work: the old rule, flag only when its own callback works)
          /\ foreign' = IF Seen /\ i.kind = "stream"
                           /\ (i.work \/ (wakes /\ ~Bug("stream_needs_work")))
                        THEN [c \in Calls |-> foreign[c] \/ open[c]]
                        ELSE foreign
    /\ UNCHANGED <<run, busy, poisoned, open, globals, saved, snap, failed, result, falsestuck>>

\* builtins.uninstall, det.close (puts back what this call's open saved), rt.snapshot(), then
\* teardown's synchronous part: `outside('teardown', ...)` calls teardown before its first await.
\* No await between them, so they are one step. Teardown here waits on nothing real, so its
\* `within` settles in microtasks and the next run starts (its fresh import reads the file: the
\* next real turn); a failed run throws after its teardown, so no further run. A measured run
\* fails when the case got stuck or when PR #56's hook saw outside steps (the recording run is
\* exempt). What is still held runs after the close (window_left queues the flush): back to
\* `pend`, where a window opened since holds it again, as `after_window` does.
\* A stuck case is a false stuck when work it awaits is still coming, unless the limit passed on
\* awaited work (`late`: the owner's ruling makes that a real "never finished").
Close(e, stuck, late) ==
    /\ open' = [open EXCEPT ![e] = FALSE]
    /\ globals' = saved[e]
    /\ snap' = [snap EXCEPT ![e][run[e]] = count]
    /\ failed' = [failed EXCEPT ![e] = @ \/ stuck \/ (Seen /\ run[e] > 1 /\ foreign[e])]
    /\ falsestuck' = (falsestuck \/
                      (stuck /\ ~\E l \in late : l.res # 0
                             /\ \E i \in pend \cup held : Leads(i) /\ i.call = e /\ i.run = run[e]))
    /\ casest' = [casest EXCEPT ![e] = "idle"]
    /\ fake' = [fake EXCEPT ![e] = {}]
    /\ got' = [got EXCEPT ![e] = {}]
    /\ pend' = pend \cup held \cup Leaves(e, "teardown")
    /\ held' = {}
    /\ IF run[e] < Runs /\ ~failed'[e]
       THEN /\ run' = [run EXCEPT ![e] = @ + 1]
            /\ pc' = [pc EXCEPT ![e] = "fresh"]
       ELSE /\ pc' = [pc EXCEPT ![e] = "done"]
            /\ UNCHANGED run
    /\ UNCHANGED <<count, busy, poisoned, saved, result, resolved, foreign, stray>>

\* One turn of settle after its real setImmediate: the next fake timer runs. F only sets flag.
SettleTimer(e) ==
    /\ RealTurn
    /\ pc[e] = "settle"
    /\ fake[e] # {}
    /\ LET t == CHOOSE x \in fake[e] : TRUE IN
       /\ fake' = [fake EXCEPT ![e] = @ \ {t}]
       /\ count' = IF t = "F" THEN count ELSE Charge(count, <<e, "b">>)
    /\ UNCHANGED <<pc, run, busy, poisoned, open, globals, saved, snap, failed, result, pend,
                   casest, resolved, got, held, foreign, falsestuck, stray>>

\* The fake loop is idle and the case has not finished.
Idle(e) ==
    /\ RealTurn
    /\ pc[e] = "settle"
    /\ fake[e] = {}
    /\ casest[e] # "finished"

\* pr56_ordered's queue: this run's held kinds from its top level and setup, held or not yet due.
\* Earlier runs' work (a teardown timer) is never released at an idle point: it waits for the close.
Queue(e) == {i \in pend \cup held : i.call = e /\ i.run = run[e] /\ i.kind = "timer"
                                    /\ i.from \in {"top", "setup"}}
First(e) == CHOOSE i \in Queue(e) : \A j \in Queue(e) : i.ord <= j.ord

\* Released held callbacks run through `uncounted` (their own steps put back); the promises they
\* settle resume the case in the microtask drain before settle's next real turn: one step.
Release(e, items) ==
    LET n == {i.res : i \in {j \in items : j.res # 0 /\ j.call = e /\ j.run = run[e]}}
        r == Resume(e, n, count, fake[e], got[e], casest[e])
    IN /\ count' = r.count
       /\ fake' = [fake EXCEPT ![e] = r.fake]
       /\ got' = [got EXCEPT ![e] = r.got]
       /\ casest' = [casest EXCEPT ![e] = r.st]
       /\ resolved' = [resolved EXCEPT ![e] = @ \cup n]
       /\ held' = held \ items
       /\ UNCHANGED <<pc, run, busy, poisoned, open, globals, saved, snap, failed, result, pend,
                      foreign, falsestuck, stray>>

\* pr56_r2 (settle at 9e1208d): `if (this.#open && holding()) this.#release_outside()`: every
\* callback in `deferred`, whatever came due by now on the real clock.
SettleReleaseAll(e) ==
    /\ Idle(e)
    /\ Design = "pr56_r2"
    /\ held # {}
    /\ Release(e, held)

\* pr56_ordered: release exactly the first item of the queue, once it has come due.
SettleReleaseFirst(e) ==
    /\ Idle(e)
    /\ Design = "pr56_ordered"
    /\ Queue(e) # {}
    /\ First(e) \in held
    /\ Release(e, {First(e)})

\* pr56_ordered with Limit: the first item has not come due, and the 5 s limit passes first.
SettleLate(e) ==
    /\ Limit
    /\ Idle(e)
    /\ Design = "pr56_ordered"
    /\ Queue(e) # {}
    /\ First(e) \in pend
    /\ Close(e, TRUE, {First(e)})

\* No fake timer left and done() says the case finished: settle returns, `await work` takes no
\* real turn, and the finally closes.
SettleDone(e) ==
    /\ RealTurn
    /\ pc[e] = "settle"
    /\ fake[e] = {}
    /\ casest[e] = "finished"
    /\ Close(e, FALSE, {})

\* No fake timer and the case not finished, for idle_limit turns: "the case never finished". Bound:
\* real work comes due within idle_limit (1000) turns, so a case is stuck only when no pending
\* real callback can run, and (where settle releases held work) nothing is left to release.
SettleStuck(e) ==
    /\ Idle(e)
    /\ ~\E i \in pend : Fireable(i)
    /\ (Design = "pr56_r2" => held = {})
    /\ (Design = "pr56_ordered" => Queue(e) = {})
    /\ Close(e, TRUE, {})

Stable(e) == \A r1, r2 \in Measured : snap[e][r1] = snap[e][r2]

\* The report, then measuring's finally releases the guard.
Finish(e) ==
    /\ pc[e] = "done"
    /\ result' = [result EXCEPT ![e] =
           IF failed[e] THEN "failed" ELSE IF Stable(e) THEN "ok" ELSE "unstable"]
    /\ busy' = FALSE
    /\ pc' = [pc EXCEPT ![e] = "end"]
    /\ UNCHANGED <<run, poisoned, open, globals, saved, count, snap, failed, pend, fake, casest,
                   resolved, got, held, foreign, falsestuck, stray>>

\* The call throws instead (write_json fails): the finally still releases.
ThrowAtEnd(e) ==
    /\ Throws
    /\ pc[e] = "done"
    /\ result' = [result EXCEPT ![e] = "threw"]
    /\ busy' = IF Bug("release_not_in_finally") THEN busy ELSE FALSE
    /\ pc' = [pc EXCEPT ![e] = "end"]
    /\ UNCHANGED <<run, poisoned, open, globals, saved, count, snap, failed, pend, fake, casest,
                   resolved, got, held, foreign, falsestuck, stray>>

RealCallback == \E i \in pend : Fire(i)

Next ==
    \/ \E e \in Calls :
        \/ Enter(e) \/ EnterSet(e) \/ Fresh(e) \/ Setup(e) \/ TimesOut(e) \/ DrainCheck(e) \/ Drain(e)
        \/ DrainLate(e) \/ Open(e) \/ SettleTimer(e) \/ SettleReleaseAll(e)
        \/ SettleReleaseFirst(e) \/ SettleLate(e) \/ SettleDone(e) \/ SettleStuck(e)
        \/ Finish(e) \/ ThrowAtEnd(e)
    \/ RealCallback

Spec == Init /\ [][Next]_vars

\* ---------------------------------------------------------------- the promises, on this model

Ok(e) == result[e] = "ok"
MeasuringNow == {e \in Calls : pc[e] \in Measuring}

SameOnEveryRun == \A e \in Calls : P!SameOnEveryRun(Ok(e), snap[e][Runs], Own(e))
OwnWorkOnly == \A e \in Calls : \A r \in Measured : P!OwnWorkOnly(Ok(e), snap[e][r], NotOwn(e))
OneAtATime == P!OneAtATime(MeasuringNow)
GuardReleased == P!GuardReleased(\E e \in Calls : pc[e] \in Measuring \cup {"entering"}, busy)
GlobalsComeBack == P!GlobalsComeBack(MeasuringNow # {}, globals = "real")
NoStrayCode == P!NoStrayCode(stray)
NoFalseStuck == P!NoFalseStuck(falsestuck)

\* Type and sanity: what each variable may hold, and counts stay small (a bound, not a promise).
TypeOK ==
    /\ pc \in [Calls -> {"start", "entering", "refused", "end"} \cup Measuring]
    /\ busy \in BOOLEAN
    /\ globals \in {"real"} \cup Calls
    /\ \A t \in Tags : count[t] \in 0..9

\* Not a promise: it must FAIL wherever a case can be reported `ok` with its own count, which shows
\* that SameOnEveryRun and OwnWorkOnly are not passing only because nothing is ever `ok`. Where a
\* design's check also fails SameOnEveryRun, the two traces are two different `ok` counts.
NoOwnOk == \A e \in Calls : ~(Ok(e) /\ snap[e][Runs] = Own(e))

\* Not a docs promise: the owner's check for a case that awaits nothing outside, "ok every run".
\* Where it is expected to fail, its trace is a run that ends failed; with NoOwnOk failing in the
\* same check, the real clock picks between ok and failed.
NeverFails == \A e \in Calls : result[e] # "failed"
====
