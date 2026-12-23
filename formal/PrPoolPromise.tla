---- MODULE PrPoolPromise ----
\* What `pr` owes a caller about the bench files it runs at once, from README.md ("`pr`"), with
\* no mechanism. Each operator quotes the sentence it checks.
\*
\* `st`: each job's status (a job is one bench file on one side): "wait" (not started), "run",
\* or how it ended: "ok", "failed", "stopped", "budget".
\* `alive`: each job's process (its child, and everything below it) still runs.
\* `settled`: "no", or how the promise settled: "result", "aborted", "limit".

EXTENDS Naturals, FiniteSets

Final == {"ok", "failed", "stopped", "budget"}

\* README: "When the promise settles, every process the call started has ended, and the base tree
\* it wrote is gone."
SettledMeansGoneAndRemoved(settled, alive, removed, Jobs) ==
    settled # "no" => (\A j \in Jobs : ~alive[j]) /\ removed

\* README: "The base tree is removed only after every process that could read it has ended."
RemovedAfterGone(removed, alive, Jobs) == removed => \A j \in Jobs : ~alive[j]

\* README: "No bench file starts after `signal` aborts, after `limits.pr.timeoutMs` passes, or
\* after the budget runs out." `late` is set when one does.
NoStartAfterStop(late) == ~late

\* README: "At most `jobs` bench files run at once."
AtMostJobs(alive, Jobs, Slots) == Cardinality({j \in Jobs : alive[j]}) <= Slots

\* README: "Every picked bench file is in `files` once for each side, with one status: `ok`,
\* `no-cases`, `failed`, `stopped` (past its own limit, or running when the budget ran out) or
\* `budget` (not started before the budget ran out)." (`no-cases` is an `ok` run with no case.)
EveryJobEnded(settled, st, Jobs) == settled = "result" => \A j \in Jobs : st[j] \in Final

\* README: "A file is `ok` only when its own run sent its report before its limit passed and
\* before anything stopped it."
OkMeansSentInTime(st, sent, cut, Jobs) == \A j \in Jobs : st[j] = "ok" => sent[j] /\ ~cut[j]

\* README: "The result is merged only after every file has ended." `mergedbad` is set when the
\* merge reads a file that has not.
MergeAfterEnd(mergedbad) == ~mergedbad

\* README: "If `signal` aborts before the promise settles, every process is killed and the promise
\* rejects with `ABORTED`, even when the budget ran out first."
AbortRejects(aborted, settled) == aborted /\ settled # "no" => settled = "aborted"

\* README: "Past `limits.pr.timeoutMs` the same happens, and the promise rejects with
\* `LIMIT_EXCEEDED`."
LimitRejects(limited, settled) == limited /\ settled # "no" => settled = "limit"
====
