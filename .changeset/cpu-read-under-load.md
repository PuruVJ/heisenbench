---
'heisenbench': patch
---

`heisenbench time` reads CPU per call on a loaded machine too: the reading runs until the process has had its CPU budget, so a busy machine no longer turns a readable CPU per call into "not read".
