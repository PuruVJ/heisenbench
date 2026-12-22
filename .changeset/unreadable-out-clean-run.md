---
'heisenbench': patch
---

`run` without isolate writes its report again when the old `--out` file cannot be read, instead of failing; after a bad fd 3 line it removes the report it wrote there and says the old file could not be kept.
