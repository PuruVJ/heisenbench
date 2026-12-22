---
'heisenbench': patch
---

With `isolate: 'file'`, a bench file that writes a stray line on fd 3 is now a load error for that file, and the other files' results are kept instead of being dropped.
