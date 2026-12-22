---
'heisenbench': minor
---

New `gate()` and `heisenbench gate`: one call counts benches, takes stock of `unmeasured.sources` outside submodules, records during `tests.command`, replays, and compares with the base commit; `--strict` also fails on old gaps, stale exemptions and bad cases.
