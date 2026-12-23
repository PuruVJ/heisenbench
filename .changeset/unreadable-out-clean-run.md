---
'heisenbench': patch
---

`run` without isolate writes its report again when the old `--out` file cannot be read, instead of failing; after a bad fd 3 line it leaves `out` as it is and warns that it may hold that run's report, which must not be trusted.
