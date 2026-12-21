---
'heisenbench': patch
---

A price file with a price that is not a multiple of 1/64, or is negative, is now refused with the key named, and a count or recount past 2^41 steps fails instead of rounding.
