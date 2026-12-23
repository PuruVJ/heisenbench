---
'heisenbench': patch
---

`run` without isolate writes its report again when the old `--out` file cannot be read, instead of failing; after a bad fd 3 line it leaves that file alone and warns that it must not be trusted.
