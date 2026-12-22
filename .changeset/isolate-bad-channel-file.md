---
'heisenbench': patch
---

A bench that writes a stray line on fd 3 no longer leaves a report that looks clean: with `isolate: 'file'` that file is a load error and the rest are kept; without it, `out` stays as before.
