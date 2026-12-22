---
'heisenbench': patch
---

`heisenbench unmeasured` no longer lets an exemption that names only a file exempt that file's functions; it is listed as naming no function. Two exemptions with the same id now stop the gate with an error naming the id.
