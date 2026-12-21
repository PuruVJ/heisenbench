---
'heisenbench': patch
---

When a supervised command outlives its supervisor and kills its own tree, it no longer sends signals to the finished `ps` calls it used to read the process table.
