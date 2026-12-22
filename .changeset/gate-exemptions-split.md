---
'heisenbench': minor
---

`heisenbench unmeasured` now tells an exemption that names no function (a typo, or the function is gone) from one whose function is measured now: `stale_exemptions` in its JSON is replaced by `exemptions.unmatched` and `exemptions.measured`.
