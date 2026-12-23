---
'heisenbench': patch
---

`run`, `diff`, `gate` and `pr` no longer fail with "not a multiple of 1/64 below 2^47" from a time estimate, or from a big `slice` or regex `test` whose unpriced n^2 size passes 2^47.
