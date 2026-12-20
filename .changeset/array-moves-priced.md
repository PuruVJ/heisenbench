---
'heisenbench': patch
---

`splice`, `shift`, `unshift` and `copyWithin` now cost by the elements they move and `fill` by the elements it fills, so an insert at the front of a long array costs more than one at the end.
