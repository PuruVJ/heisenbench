---
'heisenbench': patch
---

A timer, file read or fetch that a case's setup, teardown or top level leaves running now waits until the measuring window closes, and other outside work counted inside the window fails the case instead of changing its count.
