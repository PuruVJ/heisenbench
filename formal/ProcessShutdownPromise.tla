---- MODULE ProcessShutdownPromise ----
\* What `run` and `diff` owe a caller about the processes they start, from README.md ("From
\* code"), with no mechanism. Each operator quotes the sentence it checks.
\*
\* `live`: the processes of the call still running (the child and everything below it).
\* `settled`: "no", or how the promise settled: "result" (the child's result: a report, or an
\* error the child reported), "aborted", "limit" (LIMIT_EXCEEDED), "exited" (PROCESS_EXITED).
\* `sent`: the child sent its result (its files written whole) or the error it stopped on.

\* README: "When the promise settles, every process the call started has ended."
SettledMeansGone(settled, live) == settled # "no" => live = {}

\* README: "If `signal` aborts before the promise settles, the call's whole process tree is
\* killed and the promise rejects with a `HeisenbenchError` whose code is `ABORTED`."
AbortRejects(aborted, settled) == aborted /\ settled # "no" => settled = "aborted"

\* README: "Past `limits.run.timeoutMs` (`limits.diff` for `diff`) the tree is killed the same way,
\* and the promise rejects with `LIMIT_EXCEEDED`."
LimitRejects(limited, settled) == limited /\ settled # "no" => settled = "limit"

\* README: "A child that ends before it sends its result (killed from outside, out of memory)
\* rejects with `PROCESS_EXITED`, never with a report."
NoResultUnsent(sent, settled) == settled = "result" => sent

\* README: "If the calling process exits, or is killed, the call's processes go with it."
\* An invariant sees one state: checked as "once the child is gone after the caller went, nothing
\* below it is left".
CallerGoneTreeGone(caller, child_live, live) == caller # "alive" /\ ~child_live => live = {}
====
