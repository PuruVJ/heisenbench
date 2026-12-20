---
'heisenbench': patch
---

A `--root` given through a symbolic link (macOS `/tmp`) now measures like its real path, and real bytes or leaks held by code outside the root are reported as unknown, never as 0 B elided or no leak.
