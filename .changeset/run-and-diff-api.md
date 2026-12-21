---
'heisenbench': minor
---

`run` and `diff` from the package root count and compare from code in a child process, with typed events, `HeisenbenchError` codes and aborts that kill the whole tree; `heisenbench run` now kills processes a bench leaves running when it ends.
