/*
 * The pool `pr` runs bench files in: at most `slots` jobs at once (a job is one bench file on one
 * side), each in a child of its own. How it starts, stops and ends is formal/PrPool.tla, step for
 * step:
 *
 *   - a job starts while fewer than `slots` run: the stop is checked, the job's `start` event is
 *     sent (an onEvent that throws stops the call), the stop is checked again, and `start` is
 *     called with the stop signal, which start_child checks once more before it spawns (`Launch`,
 *     `LaunchThrow`);
 *   - a stop (the signal, an onEvent throw, limits.pr, the budget) aborts that one signal, so every
 *     running job's child is killed in one stretch of code, and no job starts after it;
 *   - a job ends when its `start` resolves, which start_child does only once the child's whole
 *     tree is gone (model 2); only then is its end written and its slot freed (`Record`);
 *   - the pool resolves once no job runs, and every job started or the stop came (`Drain`).
 */

/** What {@link run_pool} runs. */
export interface PoolOptions<J, R> {
	readonly jobs: readonly J[];
	/** How many jobs run at once, 1 or more. */
	readonly slots: number;
	/** Aborted: no job starts any more, and every running job is stopped through it. */
	readonly stop: AbortSignal;
	/** Before a job starts (its `start` event). It must not throw: a caller's throw aborts `stop`. */
	readonly before_start?: (job: J, index: number) => void;
	/**
	 * Runs one job. It must resolve only once every process it started has ended, and must not
	 * reject: a failure is a value of `R`.
	 */
	readonly start: (job: J, stop: AbortSignal) => Promise<R>;
}

/**
 * Run `jobs`, at most `slots` at once. Resolves, once no job runs, with each job's end at the
 * job's own index (never in finish order), and `undefined` for a job that never started because
 * `stop` aborted first.
 */
export function run_pool<J, R>(o: PoolOptions<J, R>): Promise<Array<R | undefined>> {
	if (!(Number.isInteger(o.slots) && o.slots >= 1))
		throw new RangeError(`run_pool: slots must be a whole number above 0, not ${o.slots}`);
	const ends: Array<R | undefined> = Array.from({ length: o.jobs.length }, () => undefined);
	let next = 0;
	let running = 0;
	let failure: { error: unknown } | null = null;
	return new Promise((resolve, reject) => {
		let done = false;
		const pump = (): void => {
			while (running < o.slots && next < o.jobs.length) {
				// formal Launch: the stop is checked before the start event and again after it
				if (o.stop.aborted) break;
				o.before_start?.(o.jobs[next]!, next);
				// @why an onEvent that throws on this start event aborts `stop`; the job must not start then (test: pr-pool.test.ts › a throw from the start event keeps that job and every later one from starting)
				if (o.stop.aborted) break;
				const i = next++;
				running++;
				// formal Record: the end is written and the slot freed together, once start resolves
				const end = (record: () => void): void => {
					record();
					running--;
					pump();
				};
				let started: Promise<R>;
				try {
					started = o.start(o.jobs[i]!, o.stop);
				} catch (error) {
					started = Promise.reject(error);
				}
				started.then(
					(r) => end(() => (ends[i] = r)),
					(error: unknown) => end(() => (failure ??= { error }))
				);
			}
			// formal Drain: no job runs, and every job started or the stop came
			if (done || running > 0 || (next < o.jobs.length && !o.stop.aborted)) return;
			done = true;
			if (failure) reject(failure.error);
			else resolve(ends);
		};
		pump();
	});
}
