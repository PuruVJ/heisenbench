---
'heisenbench': patch
---

A built-in given an odd size, such as `randomBytes(2.5)`, a negative array-like length or a NaN regex `lastIndex`, is now charged for what the engine really does, so a count never goes below zero.
