---- MODULE PrPool ----
\* How `pr` runs bench files at once and ends: src/pr/pool.ts (`run_pool`, in the caller),
\* src/api/pr.ts (the stop, the budget, the merge and the base tree's removal), and each job's
\* child through src/api/launch.ts (`start_child`, model 2).
\*
\* A job is one bench file on one side. The design:
\*   - the pool starts jobs while fewer than `jobs` run: before each, it checks the stop, sends
\*     the file's `start` event (onEvent may throw: that stops the call), checks the stop again,
\*     and calls start_child, which checks its own signal before it spawns;
\*   - each job has its own limit (limits.run.timeoutMs, start_child's timer) and its own signal;
\*   - a stop (the signal aborts, onEvent throws, limits.pr passes, or the budget runs out) aborts
\*     every running job's signal at once, in one stretch of code; no job starts after it;
\*   - a job ends when start_child settles (on `close`, its whole tree gone: model 2), and only
\*     then is its status written and its slot freed;
\*   - the pool resolves when no job runs, and every job has started or the call is stopped;
\*   - then, unless aborted or past the limit, the merge: jobs never started (the budget ran out)
\*     become `budget`, and every report is read;
\*   - the base tree and scratch files are removed in `finally`, after the pool and the merge;
\*     then the promise settles: an abort first, then the limit, then the result.
\*
\* One step is one stretch of synchronous code. A job's process is one unit here: model 2 checks
\* that start_child settles only when the child's whole tree is gone, so `alive` is the job's
\* tree. A kill (its limit, or the stop) marks the job `cut`; the process ends in a later step
\* (`End`), and it may still send its report in between (the message was in the pipe).
EXTENDS Naturals, FiniteSets, Planted, PrPoolPromise

CONSTANTS
    \* the jobs (bench file and side), a set of model values or numbers
    Jobs,
    \* `jobs`: how many run at once
    Slots,
    \* what can happen from outside, a subset of {"abort", "limit", "budget", "throw", "filelimit"}:
    \* the signal aborts; limits.pr passes; the budget runs out; onEvent throws on a job's `start`
    \* event; a job passes its own limit
    Events

VARIABLES
    st,        \* each job: "wait", "run", "ok", "failed", "stopped", "budget"
    alive,     \* each job's process tree still runs
    sent,      \* each job's child sent its report
    cut,       \* each job was killed: its own limit, or the stop
    aborted,   \* the signal aborted, or onEvent threw
    limited,   \* limits.pr passed
    budget,    \* the budget ran out
    late,      \* a job started after a stop (ghost)
    mergedbad, \* the merge read a job that had not ended (ghost)
    pc,        \* "pool", "drained" (the pool resolved), "merged", "removed"
    removed,   \* the base tree is removed
    settled    \* "no", "result", "aborted", "limit"

vars == <<st, alive, sent, cut, aborted, limited, budget, late, mergedbad, pc, removed, settled>>

Init ==
    /\ st = [j \in Jobs |-> "wait"]
    /\ alive = [j \in Jobs |-> FALSE]
    /\ sent = [j \in Jobs |-> FALSE]
    /\ cut = [j \in Jobs |-> FALSE]
    /\ aborted = FALSE
    /\ limited = FALSE
    /\ budget = FALSE
    /\ late = FALSE
    /\ mergedbad = FALSE
    /\ pc = "pool"
    /\ removed = FALSE
    /\ settled = "no"

Stopped == aborted \/ limited \/ budget
Running == {j \in Jobs : st[j] = "run"}

\* every running job whose process is still there gets its signal aborted: start_child kills its
\* tree (once its `exit` is seen it kills nothing more: the process is gone)
CutRunning == [j \in Jobs |-> cut[j] \/ (st[j] = "run" /\ alive[j])]

\* the pool starts job j (pool.ts pump): its stop check, the `start` event, the stop check again,
\* start_child's own check, and the spawn: one stretch of code.
\* Bug no_stop_check: none of the checks (the pool's and start_child's).
Launch(j) ==
    /\ pc = "pool"
    /\ st[j] = "wait"
    /\ Cardinality(Running) < Slots
    /\ (~Stopped \/ Bug("no_stop_check"))
    /\ st' = [st EXCEPT ![j] = "run"]
    /\ alive' = [alive EXCEPT ![j] = TRUE]
    /\ late' = (late \/ Stopped)
    /\ UNCHANGED <<sent, cut, aborted, limited, budget, mergedbad, pc, removed, settled>>

\* the same, but onEvent throws on the `start` event: the call stops (every running job is cut),
\* and the check after the event keeps j from starting.
\* Bug no_stop_check: it starts anyway.
LaunchThrow(j) ==
    /\ "throw" \in Events
    /\ pc = "pool"
    /\ st[j] = "wait"
    /\ Cardinality(Running) < Slots
    /\ ~Stopped
    /\ aborted' = TRUE
    /\ IF Bug("no_stop_check")
       THEN /\ st' = [st EXCEPT ![j] = "run"]
            /\ alive' = [alive EXCEPT ![j] = TRUE]
            /\ late' = TRUE
            /\ cut' = CutRunning
       ELSE /\ cut' = CutRunning
            /\ UNCHANGED <<st, alive, late>>
    /\ UNCHANGED <<sent, limited, budget, mergedbad, pc, removed, settled>>

\* a job's child sends its report (its files are written)
Send(j) ==
    /\ alive[j]
    /\ ~sent[j]
    /\ sent' = [sent EXCEPT ![j] = TRUE]
    /\ UNCHANGED <<st, alive, cut, aborted, limited, budget, late, mergedbad, pc, removed, settled>>

\* a job's process tree ends (by itself, or after a kill)
End(j) ==
    /\ alive[j]
    /\ alive' = [alive EXCEPT ![j] = FALSE]
    /\ UNCHANGED <<st, sent, cut, aborted, limited, budget, late, mergedbad, pc, removed, settled>>

\* how start_child's end becomes a status: killed (its limit, or the stop) is `stopped`, a report
\* sent is `ok` (or `failed` when the report holds a load error: the same here), else `failed`.
\* Bug timeout_reads_sent: a report sent is `ok` even when the job was killed.
Status(j) ==
    IF Bug("timeout_reads_sent") /\ sent[j] THEN "ok"
    ELSE IF cut[j] THEN "stopped"
    ELSE IF sent[j] THEN "ok"
    ELSE "failed"

\* start_child settles (`close`: the job's tree is gone): its status is written, its slot freed
Record(j) ==
    /\ st[j] = "run"
    /\ ~alive[j]
    /\ st' = [st EXCEPT ![j] = Status(j)]
    /\ UNCHANGED <<alive, sent, cut, aborted, limited, budget, late, mergedbad, pc, removed, settled>>

\* a job passes its own limit (start_child's timer, cleared once its `exit` is seen).
\* Bug record_on_timer: the timer writes `stopped` and frees the slot at once, before the tree is
\* gone.
FileLimit(j) ==
    /\ "filelimit" \in Events
    /\ st[j] = "run"
    /\ alive[j]
    /\ ~cut[j]
    /\ cut' = [cut EXCEPT ![j] = TRUE]
    /\ st' = IF Bug("record_on_timer") THEN [st EXCEPT ![j] = "stopped"] ELSE st
    /\ UNCHANGED <<alive, sent, aborted, limited, budget, late, mergedbad, pc, removed, settled>>

\* the signal aborts, before the promise settles
Abort ==
    /\ "abort" \in Events
    /\ settled = "no"
    /\ ~aborted /\ ~limited
    /\ aborted' = TRUE
    /\ cut' = CutRunning
    /\ UNCHANGED <<st, alive, sent, limited, budget, late, mergedbad, pc, removed, settled>>

\* limits.pr passes, before the promise settles
Limit ==
    /\ "limit" \in Events
    /\ settled = "no"
    /\ ~aborted /\ ~limited
    /\ limited' = TRUE
    /\ cut' = CutRunning
    /\ UNCHANGED <<st, alive, sent, aborted, budget, late, mergedbad, pc, removed, settled>>

\* the budget runs out while the pool runs (its timer is cleared when the pool resolves)
Budget ==
    /\ "budget" \in Events
    /\ pc = "pool"
    /\ ~Stopped
    /\ budget' = TRUE
    /\ cut' = CutRunning
    /\ UNCHANGED <<st, alive, sent, aborted, limited, late, mergedbad, pc, removed, settled>>

\* the pool resolves: no job runs, and every job started or the call is stopped.
\* Bug settle_on_stop: it resolves at once on a stop, with jobs still running.
\* Bug merge_early: it resolves once every job has started.
Drain ==
    /\ pc = "pool"
    /\ \/ Running = {} /\ (Stopped \/ \A j \in Jobs : st[j] # "wait")
       \/ Bug("settle_on_stop") /\ Stopped
       \/ Bug("merge_early") /\ \A j \in Jobs : st[j] # "wait"
    /\ pc' = "drained"
    /\ UNCHANGED <<st, alive, sent, cut, aborted, limited, budget, late, mergedbad, removed, settled>>

\* the merge (not when aborted or past the limit): jobs never started are `budget`, every
\* report is read.
\* Bug drop_unstarted: jobs never started are left out.
Merge ==
    /\ pc = "drained"
    /\ ~aborted /\ ~limited
    /\ st' = [j \in Jobs |-> IF st[j] = "wait" /\ ~Bug("drop_unstarted") THEN "budget" ELSE st[j]]
    /\ mergedbad' = (mergedbad \/ Running # {})
    /\ pc' = "merged"
    /\ UNCHANGED <<alive, sent, cut, aborted, limited, budget, late, removed, settled>>

\* `finally`: the base tree and scratch files are removed, on every way out.
\* Bug no_finally: only after a merge.
Remove ==
    /\ \/ pc = "merged"
       \/ pc = "drained" /\ (aborted \/ limited) /\ ~Bug("no_finally")
    /\ removed' = TRUE
    /\ pc' = "removed"
    /\ UNCHANGED <<st, alive, sent, cut, aborted, limited, budget, late, mergedbad, settled>>

\* how the promise settles: an abort first, then the limit, then the result.
\* Bug budget_wins: a call whose budget ran out resolves with its result, even if it was
\* aborted after.
\* Bug budget_beats_limit: a call whose budget ran out resolves with its result, even if
\* limits.pr passed after.
Outcome ==
    IF aborted /\ ~(Bug("budget_wins") /\ budget) THEN "aborted"
    ELSE IF limited /\ ~(Bug("budget_beats_limit") /\ budget) THEN "limit"
    ELSE "result"

Settle ==
    /\ settled = "no"
    /\ \/ pc = "removed"
       \/ Bug("no_finally") /\ pc = "drained" /\ (aborted \/ limited)
    /\ settled' = Outcome
    /\ UNCHANGED <<st, alive, sent, cut, aborted, limited, budget, late, mergedbad, pc, removed>>

Next ==
    \/ \E j \in Jobs : Launch(j) \/ LaunchThrow(j) \/ Send(j) \/ End(j) \/ Record(j) \/ FileLimit(j)
    \/ Abort
    \/ Limit
    \/ Budget
    \/ Drain
    \/ Merge
    \/ Remove
    \/ Settle

TypeOK ==
    /\ st \in [Jobs -> {"wait", "run", "ok", "failed", "stopped", "budget"}]
    /\ alive \in [Jobs -> BOOLEAN]
    /\ sent \in [Jobs -> BOOLEAN]
    /\ cut \in [Jobs -> BOOLEAN]
    /\ {aborted, limited, budget, late, mergedbad, removed} \subseteq BOOLEAN
    /\ pc \in {"pool", "drained", "merged", "removed"}
    /\ settled \in {"no", "result", "aborted", "limit"}

\* ---------------------------------------------------------------- the promises

Gone == SettledMeansGoneAndRemoved(settled, alive, removed, Jobs)
RemovedAfterGoneP == RemovedAfterGone(removed, alive, Jobs)
NoLateStart == NoStartAfterStop(late)
AtMostJobsP == AtMostJobs(alive, Jobs, Slots)
EveryJobEndedP == EveryJobEnded(settled, st, Jobs)
OkInTime == OkMeansSentInTime(st, sent, cut, Jobs)
MergeAfterEndP == MergeAfterEnd(mergedbad)
AbortRejectsP == AbortRejects(aborted, settled)
LimitRejectsP == LimitRejects(limited, settled)

\* ---------------------------------------------------------------- reachability
\* Each must fail in the checks that name it: the outcome is reached.
NeverResult == settled # "result"
NeverAborted == settled # "aborted"
NeverLimit == settled # "limit"
\* a result with a job of each kind the check is about
NeverOk == ~(settled = "result" /\ \E j \in Jobs : st[j] = "ok")
NeverFailed == ~(settled = "result" /\ \E j \in Jobs : st[j] = "failed")
NeverStopped == ~(settled = "result" /\ \E j \in Jobs : st[j] = "stopped")
NeverBudget == ~(settled = "result" /\ \E j \in Jobs : st[j] = "budget")
\* every slot in use at once
NeverFull == Cardinality({j \in Jobs : alive[j]}) < Slots
====
