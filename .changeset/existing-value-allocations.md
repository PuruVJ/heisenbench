---
'heisenbench': patch
---

A built-in that hands back a value the program already has (`Map#get` of a stored array, `find`, `reduce`) is no longer counted as a new allocation, and its steps stay the same.
