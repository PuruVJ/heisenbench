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
\*                   outside code started has run.
EXTENDS Naturals, FiniteSets, Planted

CONSTANTS
    Design,
    \* What the case does in its window: "timers" (work a, then a fake timer doing work b),
    \* "kept" (work a, then work b through a setTimeout the bench file kept by reference), or
    \* "awaits" (arms a fake timer T doing work b, awaits a promise its setup started, then does
    \* work a and clears T).
    Shape,
    \* What each run's outside code leaves running, a set of
    \* [kind |-> "timer" (setTimeout, setImmediate, fs, fetch: what PR #56 holds; each item fires
    \*           once, so no setInterval) or
    \*           "stream" (a socket, a worker message, zlib: what PR #56 can only see),
    \*  from |-> "top" (the fresh copy's top level), "setup" or "teardown",
    \*  res  |-> it resolves the promise the "awaits" case waits on,
    \*  work |-> its callback runs counted code]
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
    AfterTimeout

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
    resolved,   \* each call's promise from setup has settled
    foreign,    \* PR #56's async hook saw a callback from outside the window counted inside it
    falsestuck, \* a case was failed as never finishing while the work it waits on was coming
    stray       \* code of a call that ended ran while another call measured

vars == <<pc, run, busy, poisoned, open, globals, saved, count, snap, failed, result, pend, fake,
          casest, resolved, foreign, falsestuck, stray>>

P == INSTANCE MeasuringWindowPromise

Tags == Calls \X {"a", "b", "out"}
Zero == [t \in Tags |-> 0]
Charge(c, t) == [c EXCEPT ![t] = @ + 1]

\* Between taking the guard and releasing it.
Measuring == {"fresh", "setup", "setup_wait", "drain", "open", "settle", "done"}
\* The runs the self-check compares: the two measured runs (or the only run).
Measured == IF Runs >= 3 THEN {Runs - 1, Runs} ELSE {Runs}

Pr56 == Design \in {"pr56", "pr56_release", "pr56_drain"}
\* PR #56's held layer: a real timer, fs or fetch callback started outside waits for the close.
Holds == Design \in {"pr56", "pr56_drain"}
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
RealTurn == ~\E c \in Calls : pc[c] = "open"
\* Where setup's code ends: pr56_drain waits for this call's outside work first.
AfterSetup == IF Design = "pr56_drain" THEN "drain" ELSE "open"

Item(e, w) == [kind |-> w.kind, from |-> w.from, res |-> w.res, work |-> w.work, call |-> e,
               run |-> run[e]]
Leaves(e, from) == {Item(e, w) : w \in {x \in Work : x.from = from}}
SetupAwaitItem(e) == [kind |-> "timer", from |-> "setup_await", res |-> FALSE, work |-> TRUE,
                      call |-> e, run |-> run[e]]
KeptItem(e) == [kind |-> "kept", from |-> "case", res |-> FALSE, work |-> TRUE, call |-> e,
                run |-> run[e]]

\* A pending real callback can run at this real turn (PR #56 holds a timer-kind one while any
\* window is open: its guarded wrapper defers it, and it runs after the close).
Fireable(i) == i.kind = "timer" => ~(Holds /\ AnyOpen)

\* The work each case owns, with everything outside done before its window opens.
Own(e) == [t \in Tags |->
    IF t[1] # e THEN 0
    ELSE IF t[2] = "a" THEN 1
    ELSE IF t[2] = "b" THEN (IF Shape = "awaits" THEN 0 ELSE 1)
    ELSE 0]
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
    /\ resolved = [e \in Calls |-> TRUE]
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
                   resolved, foreign, falsestuck, stray>>

EnterSet(e) ==
    /\ pc[e] = "entering"
    /\ pc' = [pc EXCEPT ![e] = "fresh"]
    /\ busy' = TRUE
    /\ UNCHANGED <<run, poisoned, open, globals, saved, count, snap, failed, result, pend, fake,
                   casest, resolved, foreign, falsestuck, stray>>

\* fresh_copy: the import reads the file (real IO, so real turns come before it), then runs the
\* bench file's top level again, which may leave real work. Bound: the model lets a real turn
\* come between the top level and setup's synchronous part, which the code may not have; nothing
\* counted depends on it, since both run outside every window.
Fresh(e) ==
    /\ RealTurn
    /\ pc[e] = "fresh"
    /\ pend' = pend \cup Leaves(e, "top")
    /\ pc' = [pc EXCEPT ![e] = "setup"]
    /\ UNCHANGED <<run, busy, poisoned, open, globals, saved, count, snap, failed, result, fake,
                   casest, resolved, foreign, falsestuck, stray>>

\* setup's synchronous part: it leaves its work, starts the promise the case may await, and may
\* await a real event of its own (then `within` races it against the time limit).
Setup(e) ==
    /\ pc[e] = "setup"
    /\ pend' = pend \cup Leaves(e, "setup")
                    \cup (IF SetupAwaits THEN {SetupAwaitItem(e)} ELSE {})
    /\ resolved' = [resolved EXCEPT ![e] = ~\E w \in Work : w.res]
    /\ pc' = [pc EXCEPT ![e] = IF SetupAwaits THEN "setup_wait" ELSE AfterSetup]
    /\ UNCHANGED <<run, busy, poisoned, open, globals, saved, count, snap, failed, result, fake,
                   casest, foreign, falsestuck, stray>>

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
                   resolved, foreign, stray, falsestuck>>

\* pr56_drain: wait (real turns come) until every piece of work this call's outside code started
\* has run. The wait's promise settles in the last such callback's microtasks, so from here to
\* det.open no real turn comes ("open").
Drain(e) ==
    /\ pc[e] = "drain"
    /\ ~\E i \in pend : i.call = e /\ i.from \in {"top", "setup", "teardown"}
    /\ pc' = [pc EXCEPT ![e] = "open"]
    /\ UNCHANGED <<run, busy, poisoned, open, globals, saved, count, snap, failed, result, pend, fake,
                   casest, resolved, foreign, falsestuck, stray>>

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
              /\ UNCHANGED pend
         [] Shape = "kept" ->
              /\ count' = a
              /\ casest' = [casest EXCEPT ![e] = "finished"]
              /\ IF KeptToFake
                 THEN /\ fake' = [fake EXCEPT ![e] = {"K"}]
                      /\ UNCHANGED pend
                 ELSE /\ pend' = pend \cup {KeptItem(e)}
                      /\ fake' = [fake EXCEPT ![e] = {}]
         [] Shape = "awaits" ->
              /\ UNCHANGED pend
              /\ IF resolved[e]
                 THEN /\ count' = a
                      /\ fake' = [fake EXCEPT ![e] = {}]
                      /\ casest' = [casest EXCEPT ![e] = "finished"]
                 ELSE /\ count' = Zero
                      /\ fake' = [fake EXCEPT ![e] = {"T"}]
                      /\ casest' = [casest EXCEPT ![e] = "waiting"]
    /\ pc' = [pc EXCEPT ![e] = "settle"]
    /\ UNCHANGED <<run, busy, poisoned, snap, failed, result, resolved, falsestuck, stray>>

\* A real callback runs, at any real turn: one of settle's setImmediate turns, or any await of any
\* call outside its window. Its code counts into the process-wide counters (a window's open resets
\* them, so what runs outside every window is dropped there). A promise it resolves resumes its
\* waiters in the same microtask drain.
Fire(i) ==
    /\ RealTurn
    /\ i \in pend
    /\ Fireable(i)
    /\ pend' = pend \ {i}
    /\ LET e == i.call
           \* pr56_release: a held callback runs inside the window, its own steps not counted
           uncounted == Design = "pr56_release" /\ i.kind = "timer" /\ AnyOpen
           resumes_setup == i.from = "setup_await" /\ pc[e] = "setup_wait" /\ run[e] = i.run
           is_stray == i.from = "setup_await" /\ ~resumes_setup
           wakes == i.res /\ i.run = run[e] /\ casest[e] = "waiting"
           c1 == IF i.from = "case" THEN Charge(count, <<e, "b">>)
                 ELSE IF i.work /\ ~uncounted THEN Charge(count, <<e, "out">>)
                 ELSE count
       IN /\ count' = IF wakes THEN Charge(c1, <<e, "a">>) ELSE c1
          \* setup resumes and returns; `within` and `outside` settle in microtasks
          /\ pc' = IF resumes_setup THEN [pc EXCEPT ![e] = AfterSetup] ELSE pc
          /\ stray' = (stray \/ (is_stray /\ \E c \in Calls \ {e} : pc[c] \in Measuring))
          /\ resolved' = IF i.res /\ i.run = run[e] THEN [resolved EXCEPT ![e] = TRUE]
                         ELSE resolved
          /\ casest' = IF wakes THEN [casest EXCEPT ![e] = "finished"] ELSE casest
          /\ fake' = IF wakes THEN [fake EXCEPT ![e] = @ \ {"T"}] ELSE fake
          \* the hook marks the callback, and every step until the next event-loop callback; a
          \* measured run fails only when the marked steps are more than zero (foreign_steps > 0),
          \* so a callback that runs no counted code is not flagged, unless it wakes the case: the
          \* case's own steps then run in the same marked turn and count as foreign
          /\ foreign' = IF Seen /\ i.kind = "stream" /\ (i.work \/ wakes)
                        THEN [c \in Calls |-> foreign[c] \/ open[c]]
                        ELSE foreign
    /\ UNCHANGED <<run, busy, poisoned, open, globals, saved, snap, failed, result, falsestuck>>

\* builtins.uninstall, det.close (puts back what this call's open saved), rt.snapshot(), then
\* teardown's synchronous part: `outside('teardown', ...)` calls teardown before its first await.
\* No await between them, so they are one step. Teardown here waits on nothing real, so its
\* `within` settles in microtasks and the next run starts (its fresh import reads the file: the
\* next real turn); a failed run throws after its teardown, so no further run. A measured run
\* fails when the case got stuck or when PR #56's hook saw outside steps (the recording run is
\* exempt).
Close(e, stuck) ==
    /\ open' = [open EXCEPT ![e] = FALSE]
    /\ globals' = saved[e]
    /\ snap' = [snap EXCEPT ![e][run[e]] = count]
    /\ failed' = [failed EXCEPT ![e] = @ \/ stuck \/ (Seen /\ run[e] > 1 /\ foreign[e])]
    /\ falsestuck' = (falsestuck \/
                      (stuck /\ \E i \in pend : i.res /\ i.call = e /\ i.run = run[e]))
    /\ casest' = [casest EXCEPT ![e] = "idle"]
    /\ fake' = [fake EXCEPT ![e] = {}]
    /\ pend' = pend \cup Leaves(e, "teardown")
    /\ IF run[e] < Runs /\ ~failed'[e]
       THEN /\ run' = [run EXCEPT ![e] = @ + 1]
            /\ pc' = [pc EXCEPT ![e] = "fresh"]
       ELSE /\ pc' = [pc EXCEPT ![e] = "done"]
            /\ UNCHANGED run
    /\ UNCHANGED <<count, busy, poisoned, saved, result, resolved, foreign, stray>>

\* One turn of settle after its real setImmediate: the next fake timer runs.
SettleTimer(e) ==
    /\ RealTurn
    /\ pc[e] = "settle"
    /\ fake[e] # {}
    /\ LET t == CHOOSE x \in fake[e] : TRUE IN
       /\ fake' = [fake EXCEPT ![e] = @ \ {t}]
       /\ count' = Charge(count, <<e, "b">>)
    /\ UNCHANGED <<pc, run, busy, poisoned, open, globals, saved, snap, failed, result, pend,
                   casest, resolved, foreign, falsestuck, stray>>

\* No fake timer left and done() says the case finished: settle returns, `await work` takes no
\* real turn, and the finally closes.
SettleDone(e) ==
    /\ RealTurn
    /\ pc[e] = "settle"
    /\ fake[e] = {}
    /\ casest[e] = "finished"
    /\ Close(e, FALSE)

\* No fake timer and the case not finished, for idle_limit turns: "the case never finished". Bound:
\* real work comes due within idle_limit (1000) turns, so a case is stuck only when no pending
\* real callback can run.
SettleStuck(e) ==
    /\ RealTurn
    /\ pc[e] = "settle"
    /\ fake[e] = {}
    /\ casest[e] # "finished"
    /\ ~\E i \in pend : Fireable(i)
    /\ Close(e, TRUE)

Stable(e) == \A r1, r2 \in Measured : snap[e][r1] = snap[e][r2]

\* The report, then measuring's finally releases the guard.
Finish(e) ==
    /\ pc[e] = "done"
    /\ result' = [result EXCEPT ![e] =
           IF failed[e] THEN "failed" ELSE IF Stable(e) THEN "ok" ELSE "unstable"]
    /\ busy' = FALSE
    /\ pc' = [pc EXCEPT ![e] = "end"]
    /\ UNCHANGED <<run, poisoned, open, globals, saved, count, snap, failed, pend, fake, casest,
                   resolved, foreign, falsestuck, stray>>

\* The call throws instead (write_json fails): the finally still releases.
ThrowAtEnd(e) ==
    /\ Throws
    /\ pc[e] = "done"
    /\ result' = [result EXCEPT ![e] = "threw"]
    /\ busy' = IF Bug("release_not_in_finally") THEN busy ELSE FALSE
    /\ pc' = [pc EXCEPT ![e] = "end"]
    /\ UNCHANGED <<run, poisoned, open, globals, saved, count, snap, failed, pend, fake, casest,
                   resolved, foreign, falsestuck, stray>>

RealCallback == \E i \in pend : Fire(i)

Next ==
    \/ \E e \in Calls :
        \/ Enter(e) \/ EnterSet(e) \/ Fresh(e) \/ Setup(e) \/ TimesOut(e) \/ Drain(e) \/ Open(e)
        \/ SettleTimer(e) \/ SettleDone(e) \/ SettleStuck(e) \/ Finish(e)
        \/ ThrowAtEnd(e)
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
====
