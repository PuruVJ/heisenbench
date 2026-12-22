---
'heisenbench': minor
---

`heisenbench gate` leaves files inside a git submodule out of both trees, so they no longer read as new, and the report's new `skipped_submodules` names each one.
