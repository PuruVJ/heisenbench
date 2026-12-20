import { getEnvironmentData, setEnvironmentData } from 'node:worker_threads';
import { canonical_path } from '../canonical.ts';

/*
 * One process measures one root. Every entry that loads code in the calling process claims its
 * root here, before it registers anything: runBenches (runner.ts), runGrowth and runSearch
 * (growth/measure.ts register_loader), replayRecords and `heisenbench record`
 * (coverage/replay-run.ts register_record_hooks), registerHeisenbench (loader/register.ts) and
 * the virtual paths it installs (runtime/paths.ts), and heisenbench/hooks (loader/hooks.ts). A
 * loader builds every module it loads with its own root's settings and instruments any file,
 * whatever root it sits under, so a second root's code would be built with the first root's
 * config. The second root is refused instead, with one message.
 *
 * heisenbench/hooks runs in the hooks thread, which has its own globals. The claim reaches it
 * two ways:
 *   - main thread to hooks thread: the claimed root is also environment data
 *     (`worker_threads.setEnvironmentData`), which a thread gets a copy of when it starts. The
 *     hooks thread starts at the first `module.register` call, so it sees a root claimed before
 *     that call. An error thrown in its `initialize` is thrown by `register()`.
 *   - hooks thread to main thread: every counter module the hooks serve claims the root on the
 *     main thread when it runs (loader/hooks.ts), before the counted module that imports it.
 * Bounds: a hooks thread started before the main thread's claim (an earlier `module.register` of
 * any loader) does not see that claim; and code loaded through the hooks claims the main thread
 * only through an ES module it counts (counted CommonJS imports no counter module).
 */

const KEY = 'heisenbench.root';
const HELD = Symbol.for(KEY);

/** The refusal of a second root, the same from every entry. */
export const ONE_ROOT = 'heisenbench: one process measures one root';

/**
 * Claim `root` for this process (its real path, canonical.ts): the first claim holds, the same
 * root again is fine, and another root throws {@link ONE_ROOT}. `o.thread: 'hooks'` is for the
 * hooks thread of `module.register`, which also checks the root the main thread had claimed when
 * the thread started. Returns the canonical root.
 */
export function claim_root(root: string, o: { thread?: 'hooks' } = {}): string {
	const real = canonical_path(root);
	const g = globalThis as unknown as Record<symbol, string | undefined>;
	const held =
		g[HELD] ?? (o.thread === 'hooks' ? (getEnvironmentData(KEY) as string | undefined) : undefined);
	if (held !== undefined && held !== real) throw new Error(ONE_ROOT);
	if (g[HELD] === undefined) {
		g[HELD] = real;
		// @why the hooks thread has its own globals and gets a copy of this when it starts (test:
		// config-root.test.ts › every in-process loader entry shares one root guard ...)
		if (o.thread !== 'hooks') setEnvironmentData(KEY, real);
	}
	return real;
}
