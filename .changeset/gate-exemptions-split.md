---
'heisenbench': minor
---

`heisenbench unmeasured` splits the exemptions it did not use: `stale_exemptions` in its JSON becomes `exemptions.measured` (no longer needed), `exemptions.unmatched` (names no function) and `exemptions.unknown` (its file could not be read).
