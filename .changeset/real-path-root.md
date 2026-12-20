---
'heisenbench': patch
---

A `--root` given through a symbolic link now measures like its real path, and real bytes or leaks held by code outside the root are unknown, with a note in `measure.notes`, never 0 B elided or no leak.
