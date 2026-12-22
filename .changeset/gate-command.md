---
'heisenbench': minor
---

New `gate()` and `heisenbench gate`: the measurement-source gate in one call. It counts benches, takes stock of `unmeasured.sources`, records during `tests.command`, replays, and compares with the base commit; `--strict` also fails on old gaps, stale exemptions and bad cases.
