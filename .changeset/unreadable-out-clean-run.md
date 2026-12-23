---
'heisenbench': patch
---

`run` without isolate now writes its report when the old `--out` file cannot be read; after a bad fd 3 line it leaves `out` as it is and warns it may hold an untrusted report.
