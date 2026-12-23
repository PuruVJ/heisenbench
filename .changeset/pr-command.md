---
'heisenbench': minor
---

New `pr()` and `heisenbench pr --base <ref>`: counts a change in one call. It writes and installs the base tree, counts each bench file on both sides at once with limits and a budget, and writes `result.json` and a capped `section.md`.
