---
'heisenbench': patch
---

`heisenbench affected` now marks a bench `unknown` when a file it imports exports a require function, `process` or `node:module` as a declaration (`export const req = createRequire(...)`, `export = req`), as it already did for `export { req }`.
