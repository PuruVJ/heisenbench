---
'heisenbench': patch
---

A timer, file read or fetch that a case's setup, teardown or top level leaves running is no longer counted inside the measuring window, while a case can still await it, and other outside work counted there fails the case.
