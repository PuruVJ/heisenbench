import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * A path as Node's module loader names it: absolute, with every symbolic link resolved (macOS
 * `/tmp` is `/private/tmp`). Node loads each module by its real path, so a root that is compared
 * with module paths, or that module ids are made relative to, must be resolved the same way, or
 * nothing under it matches. A path that does not exist comes back absolute, as it is.
 */
export function canonical_path(p: string): string {
	const abs = resolve(p);
	try {
		// @why Node's resolver names each module by `realpathSync` (the JS one, not `.native`); a
		// root resolved the same way is a prefix of those names (test: linked-root.test.ts › a root
		// given through a symbolic link is measured as its real path: ids, real bytes, leaks,
		// private bindings)
		return realpathSync(abs);
	} catch {
		return abs;
	}
}
