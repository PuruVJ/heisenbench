---- MODULE ProcessShutdown ----
\* How `run` and `diff` end the processes they start: src/api/launch.ts (start_child, in the
\* caller), the child side in src/cli.ts (`channel_exit`, the last thing the child does), and
\* src/proc.ts (kill_process_tree, watch_supervisor).
\*
\* The design:
\*   - the child is started detached: it leads its own process group, "c";
\*   - when the child ends by itself (its `exit` event, the one way out a handler sees), it kills
\*     every process below it (kill_process_tree, sparing itself) and writes `done` with its exit
\*     code on its channel, all synchronously, then exits;
\*   - abort, or the limit, kills the child's whole tree from the caller (kill_process_tree on the
\*     child, while it runs);
\*   - when the caller sees the child exit, it kills the child's group (a process left in it whose
\*     parent is gone is reached only that way);
\*   - the promise settles on `close` (the child exited and every pipe to it closed), after that
\*     group kill: never on `exit`;
\*   - the caller's own `exit` event kills the tree of every child still running; a caller killed
\*     with no handler is seen by the child's watch thread, which kills the child's whole tree.
\*
\* One step is one stretch of synchronous code. kill_process_tree is one step: it stops each
\* process it finds (SIGSTOP) and reads the table again until nothing new turns up, so nothing it
\* found starts another process in between (its own bound, TREE_ROUNDS, is not modelled). The
\* child's exit handler is synchronous, so its kill, its `done` and its exit are one step.
\*
\* Processes: "c" the child; "g" one it starts in its own group; "d" one it starts detached (a
\* group of its own, "d"); "o" a process whose parent and group leader ("l") exited before any
\* kill reads the table (issue #43's orphan: its parent is init and no process of the tree leads
\* its group).
EXTENDS FiniteSets, Planted, ProcessShutdownPromise

CONSTANTS
    \* the processes the child starts, a subset of {"g", "d", "o"}
    Shape,
    \* what can happen from outside, a subset of {"abort", "limit", "crash", "exit", "sigkill"}:
    \* the signal aborts; the limit passes; the child dies with no handler run (out of memory,
    \* SIGKILL from outside); the caller exits (its `exit` handlers run); the caller is killed
    \* with no handler run
    Events,
    \* the processes the child starts hold the child's stdout and stderr pipes (they inherit them)
    PipeHeld

Grand == {"g", "d", "o"}
Procs == {"c"} \cup Grand
\* each process's group, by its leader's id ("l": a leader that exited)
Grp == [p \in Procs |-> IF p \in {"c", "g"} THEN "c" ELSE IF p = "d" THEN "d" ELSE "l"]
FirstParent(p) == IF p = "c" THEN "caller" ELSE IF p = "o" THEN "init" ELSE "c"

VARIABLES
    live,     \* processes running
    parent,   \* each one's parent (init once its parent is gone)
    started,  \* grandchildren started so far
    sent,     \* the child wrote `done` on its channel
    aborted,  \* the signal aborted (before the promise settled)
    limited,  \* the limit passed (before the child sent `done`)
    exitseen, \* the caller saw the child's `exit` and killed its group
    killed,   \* the caller killed the child's tree (abort or limit)
    closed,   \* `close`: the child exited and no live process holds its pipes
    settled,  \* "no", or how the promise settled
    caller    \* "alive", "exited" (its exit handlers ran) or "killed" (none ran)

vars == <<live, parent, started, sent, aborted, limited, exitseen, killed, closed, settled, caller>>

Init ==
    /\ live = {"c"}
    /\ parent = [p \in Procs |-> FirstParent(p)]
    /\ started = {}
    /\ sent = FALSE
    /\ aborted = FALSE
    /\ limited = FALSE
    /\ exitseen = FALSE
    /\ killed = FALSE
    /\ closed = FALSE
    /\ settled = "no"
    /\ caller = "alive"

\* live processes below r, through parent links (the tree is at most two deep)
Below(r) ==
    LET k1 == {p \in live : parent[p] = r}
    IN k1 \cup {p \in live : parent[p] \in k1}

\* what kill_process_tree(r) kills: r and every live process below it, and every live process in
\* a group one of them leads. When r is gone already, only r's group (proc.ts: `found` starts as
\* {r -> r}, and the table has no row for r).
KillTree(r) ==
    LET found == IF r \in live THEN Below(r) \cup {r} ELSE {r}
        grps == {Grp[p] : p \in found} \cap found
    IN live \cap (found \cup {p \in live : Grp[p] \in grps})

\* kill_process_tree(process.pid, { spare_self }) in the child's exit handler: everything below
\* it and the groups they lead; its own group only through the processes found (it is in it)
KillBelow(r) ==
    LET found == Below(r)
        grps == ({Grp[p] : p \in found} \cap found) \ {r}
    IN live \cap (found \cup {p \in live : Grp[p] \in grps})

\* the processes in `dead` end; their children's parent becomes init
Die(dead) ==
    /\ live' = live \ dead
    /\ parent' = [p \in Procs |-> IF parent[p] \in dead THEN "init" ELSE parent[p]]

ChildLive == "c" \in live

\* the child (or, for "o", a process it started that has since exited) starts a grandchild
Start(p) ==
    /\ p \in Shape \ started
    /\ ChildLive
    /\ ~sent
    /\ started' = started \cup {p}
    /\ live' = live \cup {p}
    /\ UNCHANGED <<parent, sent, aborted, limited, exitseen, killed, closed, settled, caller>>

\* a grandchild ends by itself
GrandEnds(p) ==
    /\ p \in live \cap Grand
    /\ Die({p})
    /\ UNCHANGED <<started, sent, aborted, limited, exitseen, killed, closed, settled, caller>>

\* the child's work is done and it exits: its `exit` handler kills what is below it, writes
\* `done`, and the process ends (one synchronous step). Bug no_self_kill: it only exits.
Finish ==
    /\ ChildLive
    /\ ~sent
    /\ sent' = TRUE
    /\ Die((IF Bug("no_self_kill") THEN {} ELSE KillBelow("c")) \cup {"c"})
    /\ UNCHANGED <<started, aborted, limited, exitseen, killed, closed, settled, caller>>

\* the child dies with no handler run
Crash ==
    /\ "crash" \in Events
    /\ ChildLive
    /\ Die({"c"})
    /\ UNCHANGED <<started, sent, aborted, limited, exitseen, killed, closed, settled, caller>>

\* the signal aborts while the promise is pending; the abort listener kills the child's tree.
\* Bug kill_child_only: child.kill(). Bug kill_group_only: process.kill(-child.pid).
AbortKill ==
    IF Bug("kill_child_only") THEN live \cap {"c"}
    ELSE IF Bug("kill_group_only") THEN {p \in live : Grp[p] = "c"}
    ELSE KillTree("c")

Abort ==
    /\ "abort" \in Events
    /\ caller = "alive"
    /\ settled = "no"
    /\ ~aborted /\ ~limited
    /\ aborted' = TRUE
    /\ killed' = TRUE
    /\ Die(IF ChildLive THEN AbortKill ELSE {})
    /\ UNCHANGED <<started, sent, limited, exitseen, closed, settled, caller>>

\* the limit passes before the child is done (the timer is cleared on `done` and on `exit`)
Limit ==
    /\ "limit" \in Events
    /\ caller = "alive"
    /\ ChildLive
    /\ ~aborted /\ ~limited
    /\ limited' = TRUE
    /\ killed' = TRUE
    /\ Die(AbortKill)
    /\ UNCHANGED <<started, sent, aborted, exitseen, closed, settled, caller>>

\* the caller sees the child's `exit` and kills its group (process.kill(-pid)).
\* Bug no_exit_group_kill: it does not.
ExitSeen ==
    /\ caller = "alive"
    /\ ~ChildLive
    /\ ~exitseen
    /\ exitseen' = TRUE
    /\ Die(IF Bug("no_exit_group_kill") THEN {} ELSE {p \in live : Grp[p] = "c"})
    /\ UNCHANGED <<started, sent, aborted, limited, killed, closed, settled, caller>>

\* `close`: the child exited and every pipe to it is closed. Node emits it after `exit`, and the
\* caller's `exit` listener (ExitSeen) runs synchronously when `exit` is emitted.
Close ==
    /\ exitseen
    /\ ~closed
    /\ PipeHeld => live \cap Grand = {}
    /\ closed' = TRUE
    /\ UNCHANGED <<live, parent, started, sent, aborted, limited, exitseen, killed, settled, caller>>

\* how the promise settles: an abort or a limit first, then the child's `done`.
\* Bug first_cause_wins: a `done` written before the abort wins. Bug crash_resolves: an exit
\* with no `done` is read as done.
Outcome ==
    IF aborted /\ ~(Bug("first_cause_wins") /\ sent) THEN "aborted"
    ELSE IF limited THEN "limit"
    ELSE IF sent \/ Bug("crash_resolves") THEN "result"
    ELSE "exited"

\* the promise settles on `close`, after the group kill of ExitSeen.
\* Bug settle_on_exit: it settles on `exit`.
Settle ==
    /\ caller = "alive"
    /\ settled = "no"
    /\ IF Bug("settle_on_exit") THEN ~ChildLive ELSE closed /\ exitseen
    /\ settled' = Outcome
    /\ UNCHANGED <<live, parent, started, sent, aborted, limited, exitseen, killed, closed, caller>>

\* the caller exits: its `exit` handler kills the tree of the child, unless the child's own `exit`
\* was handled already (ExitSeen, which kills its group)
CallerExit ==
    /\ "exit" \in Events
    /\ caller = "alive"
    /\ caller' = "exited"
    /\ Die(IF exitseen THEN {} ELSE KillTree("c"))
    /\ UNCHANGED <<started, sent, aborted, limited, exitseen, killed, closed, settled>>

\* the caller is killed with no handler run
CallerKilled ==
    /\ "sigkill" \in Events
    /\ caller = "alive"
    /\ caller' = "killed"
    /\ UNCHANGED <<live, parent, started, sent, aborted, limited, exitseen, killed, closed, settled>>

\* the child's watch thread sees its parent gone: kill_process_tree(process.pid).
\* Bug watch_kills_self_only: process.kill(process.pid, 'SIGKILL').
Watch ==
    /\ caller # "alive"
    /\ ChildLive
    /\ Die(IF Bug("watch_kills_self_only") THEN {"c"} ELSE KillTree("c"))
    /\ UNCHANGED <<started, sent, aborted, limited, exitseen, killed, closed, settled, caller>>

Next ==
    \/ \E p \in Grand : Start(p) \/ GrandEnds(p)
    \/ Finish
    \/ Crash
    \/ Abort
    \/ Limit
    \/ ExitSeen
    \/ Close
    \/ Settle
    \/ CallerExit
    \/ CallerKilled
    \/ Watch

TypeOK ==
    /\ live \subseteq Procs
    /\ started \subseteq Grand
    /\ \A p \in Procs : parent[p] \in Procs \cup {"caller", "init"}
    /\ settled \in {"no", "result", "aborted", "limit", "exited"}
    /\ caller \in {"alive", "exited", "killed"}
    /\ {sent, aborted, limited, exitseen, killed, closed} \subseteq BOOLEAN

\* ---------------------------------------------------------------- the promises

Gone == SettledMeansGone(settled, live)
AbortRejectsP == AbortRejects(aborted, settled)
LimitRejectsP == LimitRejects(limited, settled)
NoResultWithoutDoneP == NoResultWithoutDone(sent, settled)
CallerGone == CallerGoneTreeGone(caller, ChildLive, live)

\* ---------------------------------------------------------------- reachability
\* Each must fail in the checks that name it: the outcome is reached, so what holds there does
\* not hold only because the promise never settles that way.
NeverResult == settled # "result"
NeverAborted == settled # "aborted"
NeverLimit == settled # "limit"
NeverExited == settled # "exited"
\* the caller went and the child's tree is gone with it
NeverCallerGone == ~(caller # "alive" /\ ~ChildLive)
====
