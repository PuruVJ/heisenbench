---- MODULE GateStepsPromise ----
\* What `gate` owes a caller about the steps it runs one after another (counting the benches,
\* taking stock, the test command, replaying, taking stock of the base), from README.md ("From
\* code"), with no mechanism. Each operator quotes the sentence it checks.
\*
\* `late`: a step started after the signal aborted (or the limit passed).
\* `live`: the processes of the call still running.
\* `settled`: "no", or how the promise settled: "result" or "aborted" (an abort or the limit).

\* README: "If `signal` aborts (or `limits.gate.timeoutMs` passes) between two steps, no later
\* step starts."
NoStepAfterStop(late) == ~late

\* README: "When the promise settles, every process the call started has ended, the test
\* command's whole tree among them."
SettledAllGone(settled, live) == settled # "no" => live = {}

\* README: "If `signal` aborts before the promise settles ... the promise rejects with
\* `ABORTED`" (`LIMIT_EXCEEDED` for the limit).
StopRejects(stopped, settled) == stopped /\ settled # "no" => settled = "aborted"
====
