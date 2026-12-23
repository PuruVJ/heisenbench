/**
 * A wall clock the test owns, for time-cpu-paused.test.ts. Imported before tinybench, which takes
 * `performance.now` when it loads. While `pause_ms` is set, every read of the clock is `pause_ms`
 * later than the last: a process the machine takes off the CPU between any two reads, as a loaded
 * machine does.
 */
const real = performance.now.bind(performance);
let offset = 0;

export const clock = { pause_ms: 0 };

performance.now = () => {
	offset += clock.pause_ms;
	return real() + offset;
};
