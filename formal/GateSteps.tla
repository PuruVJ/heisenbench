---- MODULE GateSteps ----
\* How `gate` runs its steps: src/api/gate.ts (`gate_command`, the steps in order, each checking
\* the stop signal first) over src/api/launch.ts (`start_child`, one child at a time).
\*
\* The design:
\*   - the steps run one after another, each one process (a child of the CLI, or the shell that
\*     runs `tests.command`), started detached so it leads a process group of its own;
\*   - before a step starts, the call checks its stop signal (the caller's `signal`, or the
\*     limit's timer, which aborts the same signal), then sends the step's `start` event: the
\*     caller's own code, which may stop the call (`Ready`);
\*   - start_child checks the signal again and spawns the step, with nothing between the two
\*     (`Begin`): once the call has stopped, no step starts;
\*   - a stop kills the running step's whole tree (kill_process_tree on its process), until the
\*     step's `exit` is seen;
\*   - a CLI child kills every process below it when it ends by itself (formal/ProcessShutdown.tla
\*     `Final`); the test command's shell does not;
\*   - when the call sees a step's `exit`, it kills the step's group: the test command's workers
\*     are in it;
\*   - a step is over on `close`, after that group kill, never on `exit`; the next one starts
\*     only then;
\*   - the promise settles once no step runs: rejected if it stopped, else with the report.
\*
\* Processes of the running step: "c" the step's own process; "g" one it starts in its group (a
\* test runner's worker, a bench's child); "d" one it starts detached (a group of its own).
\* ProcessShutdown.tla has the rest of one child's end (exit listeners, a crash, the caller
\* going): not repeated here.
EXTENDS Naturals, Sequences, Planted, GateStepsPromise

CONSTANTS
    \* the steps in order: "cli" (a child of the CLI) or "tests" (the test command's shell)
    Kinds,
    \* the processes a step may start, a subset of {"g", "d"}
    Shape,
    \* the test command may start a detached process too ("d" in a "tests" step)
    TestsDetach

N == Len(Kinds)
\* a process: the step it belongs to, and which one of that step's it is
Procs == (1..N) \X {"c", "g", "d"}

VARIABLES
    step,     \* the step running, or the next one to start (N + 1: every step is over)
    ready,    \* the next step passed the step's own check and sent `start` (not spawned yet)
    running,  \* a step's process was started and the step is not over (`close` not seen)
    live,     \* processes of the call still running (a step's left over ones too)
    started,  \* what the running step started so far
    exitseen, \* the call saw the step's `exit` and killed its group
    stopped,  \* the signal aborted, or the limit passed (before the promise settled)
    late,     \* a step started after the stop
    settled   \* "no", "result" or "aborted"

\* the running step's own process, and one it started
Me == <<step, "c">>
Its(x) == <<step, x>>

vars == <<step, ready, running, live, started, exitseen, stopped, late, settled>>

Init ==
    /\ step = 1
    /\ ready = FALSE
    /\ running = FALSE
    /\ live = {}
    /\ started = {}
    /\ exitseen = FALSE
    /\ stopped = FALSE
    /\ late = FALSE
    /\ settled = "no"

Kind == IF step <= N THEN Kinds[step] ELSE "none"

\* gate.ts `step`: its own check, then the `start` event. A stop may come in the event (the
\* caller's onEvent) or after it, before start_child: `Stop` interleaves here.
Ready ==
    /\ settled = "no"
    /\ ~running
    /\ ~ready
    /\ step <= N
    /\ ~stopped
    /\ ready' = TRUE
    /\ UNCHANGED <<step, running, live, started, exitseen, stopped, late, settled>>

\* launch.ts start_child: its check and the spawn, in one synchronous run (planted: no check)
Begin ==
    /\ settled = "no"
    /\ ready
    /\ ~stopped \/ Bug("no_stop_check")
    /\ ready' = FALSE
    /\ running' = TRUE
    /\ live' = live \cup {Me}
    /\ started' = {}
    /\ exitseen' = FALSE
    /\ late' = (late \/ stopped)
    /\ UNCHANGED <<step, stopped, settled>>

\* the step's process starts another, while it runs
Spawn(p) ==
    /\ running
    /\ Me \in live
    /\ p \in Shape \ started
    /\ p = "d" => (Kind = "cli" \/ TestsDetach)
    /\ live' = live \cup {Its(p)}
    /\ started' = started \cup {p}
    /\ UNCHANGED <<ready, step, running, exitseen, stopped, late, settled>>

\* the step's process ends by itself: a CLI child kills what is below it first; the shell does not
End ==
    /\ running
    /\ Me \in live
    /\ live' = IF Kind = "cli" THEN live \ {Me, Its("g"), Its("d")} ELSE live \ {Me}
    /\ UNCHANGED <<ready, step, running, started, exitseen, stopped, late, settled>>

\* a process the step started ends by itself
GrandEnd(p) ==
    /\ p \in live
    /\ p[2] # "c"
    /\ live' = live \ {p}
    /\ UNCHANGED <<ready, step, running, started, exitseen, stopped, late, settled>>

\* what kill_process_tree on the step's process kills: everything when it still runs (the tree and
\* the groups in it); once it is gone, only its group (proc.ts: `found` starts as {r -> r})
KillTree ==
    IF Me \in live THEN live \ {Me, Its("g"), Its("d")} ELSE live \ {Its("g")}

\* the signal aborts, or the limit passes: the running step's tree is killed until its exit is seen
Stop ==
    /\ settled = "no"
    /\ ~stopped
    /\ stopped' = TRUE
    /\ live' = IF running /\ ~exitseen
                  THEN IF Bug("kill_leader_only") THEN live \ {Me} ELSE KillTree
                  ELSE live
    /\ UNCHANGED <<ready, step, running, started, exitseen, late, settled>>

\* the call sees the step's `exit` and kills its group
ExitSeen ==
    /\ running
    /\ Me \notin live
    /\ ~exitseen
    /\ exitseen' = TRUE
    /\ live' = IF Bug("no_group_kill") THEN live ELSE live \ {Its("g")}
    /\ UNCHANGED <<ready, step, running, started, stopped, late, settled>>

\* `close`: the step is over, after the group kill (planted: on `exit`, before it)
Close ==
    /\ running
    /\ Me \notin live
    /\ exitseen \/ Bug("settle_on_exit")
    /\ running' = FALSE
    /\ step' = step + 1
    /\ UNCHANGED <<ready, live, started, exitseen, stopped, late, settled>>

\* the promise settles once no step runs: rejected after a stop, else with the report
Settle ==
    /\ settled = "no"
    /\ ~running
    /\ stopped \/ step > N
    /\ settled' = IF stopped THEN "aborted" ELSE "result"
    /\ UNCHANGED <<ready, step, running, live, started, exitseen, stopped, late>>

Next ==
    \/ Ready
    \/ Begin
    \/ \E p \in {"g", "d"} : Spawn(p)
    \/ End
    \/ \E p \in live : GrandEnd(p)
    \/ Stop
    \/ ExitSeen
    \/ Close
    \/ Settle

TypeOK ==
    /\ step \in 1..(N + 1)
    /\ ready \in BOOLEAN
    /\ running \in BOOLEAN
    /\ live \subseteq Procs
    /\ started \subseteq {"g", "d"}
    /\ exitseen \in BOOLEAN
    /\ stopped \in BOOLEAN
    /\ late \in BOOLEAN
    /\ settled \in {"no", "result", "aborted"}

Gone == SettledAllGone(settled, live)
NoLateStep == NoStepAfterStop(late)
StopRejectsP == StopRejects(stopped, settled)

\* reached outcomes (each must fail somewhere), so what holds is not vacuous
NeverResult == settled # "result"
NeverAborted == settled # "aborted"
====
