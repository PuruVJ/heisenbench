---
'heisenbench': patch
---

A timer, read or fetch that setup, teardown or a top level leaves running is never counted: the window waits up to 5 s for it, or the case fails as never finished. Other outside work counted fails the case.
