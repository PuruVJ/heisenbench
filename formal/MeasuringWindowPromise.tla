---- MODULE MeasuringWindowPromise ----
\* What the measuring window and the measuring guard owe a user, from README.md and
\* docs/how-counting-works.md, with no mechanism. Each operator quotes the sentence it checks.
EXTENDS Naturals, FiniteSets

\* README: "The result is **steps**: an exact number per function and per line, the same on every
\* run of the same code with the same input."
\* An invariant sees one behaviour at a time, so "the same on every run" is checked as "every count
\* reported `ok` is the one count `own`": two behaviours can then never report two `ok` counts.
\* `own` is the count of the case's own work with every outside thing already done when the window
\* opens. Every model order where the real work comes first reaches it, so a failure always means
\* two different `ok` counts, never a wrong choice of `own`.
SameOnEveryRun(ok, counted, own) == ok => counted = own

\* how-counting-works.md, "Outside the window": "A case's own code also runs before and after it:
\* the bench file's top level (each run imports a fresh copy), `setup`, `scale` (growth) and
\* `teardown`." What that code does is not the case's count. AGENTS.md: "A layer that can fail to
\* see something must say so ... reported as unknown or inconclusive, never as a measured zero."
\* So a count reported `ok` holds none of it; a case that could not keep it out is failed or
\* unstable.
OwnWorkOnly(ok, counted, foreign_tags) == ok => \A t \in foreign_tags : counted[t] = 0

\* README: "One process also measures one call at a time: while one of `runBenches`, `runGrowth`,
\* ... measures (with its timing children), a second of them, on any root, is refused at once".
OneAtATime(measuring) == Cardinality(measuring) <= 1

\* README: "once the first ends, the next call runs as it would alone." A call that ended, however
\* it ended (a result, a throw, a timed-out setup), leaves the process free.
GuardReleased(anyone_measuring, held) == ~anyone_measuring => ~held

\* The same sentence: the next call runs as it would alone, so a call that ended leaves the real
\* globals behind it, not a window's patched ones.
GlobalsComeBack(anyone_measuring, globals_real) == ~anyone_measuring => globals_real

\* The same sentence again: no code of a call that ended runs while the next call measures. A
\* setup that `within` gave up on is abandoned, not stopped (issue #59).
NoStrayCode(stray_ran) == ~stray_ran

\* how-counting-works.md, "Outside the window": "Timers, IO and paths stay real there: a setup may
\* wait on a server or read a fixture." And PR #56's test (71674c8): "a case that awaits a promise
\* its setup started counts only its own work, the same in every fresh process". A case is not
\* failed as never finishing while the work it waits on is still coming.
NoFalseStuck(stuck_on_coming_work) == ~stuck_on_coming_work
====
