---
'heisenbench': patch
---

`heisenbench affected` now marks a bench `unknown` when a file it imports exports a require function, `process` or `node:module` as a declaration, or reaches one through TypeScript (`export = <any>req`, `import cr = M.createRequire`).
