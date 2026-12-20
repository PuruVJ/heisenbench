---
'heisenbench': patch
---

Two measuring calls at once in one process (`runBenches`, `runGrowth`, `runSearch`, `replayRecords`, `runAudit` and the others) no longer mix their cases or crash: the second is refused at once with a clear error.
