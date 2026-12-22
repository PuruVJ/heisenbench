// The paused clock goes in first: tinybench takes `performance.now` when it loads.
import { clock } from './paused-clock.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { time_case } from '../src/measure/time.ts';

/*
 * CPU per call on a loaded machine (#132). The wall clock here jumps 50 ms on every read, as if the
 * machine took the process off the CPU between any two reads, and `process.cpuUsage` is the test's
 * own: it reads only what the calls add to it. A whole wall budget then passes after one or two
 * calls, though the process has had almost no CPU.
 */

const real_cpu = process.cpuUsage.bind(process);
const own = { used_us: 0 };
process.cpuUsage = () => ({ user: own.used_us, system: 0 });

/** Uses `us` of the process's real CPU: as much on a loaded machine as on a quiet one. */
function burn(us: number): void {
	const t0 = real_cpu();
	while (real_cpu(t0).user + real_cpu(t0).system < us);
}

const OPTIONS = { time_ms: 300, warmup_ms: 20, iterations: 2, warmup_iterations: 2 };

test('CPU per call is read in full when the machine pauses the process between batches', async () => {
	clock.pause_ms = 50;
	try {
		// 1 ms of CPU a call by the test's clock: 20 calls reach what the clock can read. Each call
		// also uses 50 µs of real CPU, so 20 calls take 1 ms of the process's CPU, well inside its
		// budget (100 ms) and well past a budget read in the wrong unit (100 µs).
		let calls = 0;
		const r = await time_case(
			{
				name: 'one ms',
				file: 'paused.bench.ts',
				fn: () => {
					calls++;
					own.used_us += 1_000;
					burn(50);
				}
			},
			OPTIONS
		);
		assert.equal(r.cpu_ns, 1e6, `read as ${r.cpu_ns} ns a call`);
		// Once readable it stops: a reading that ran out the CPU budget too would make 2000 calls.
		assert.ok(calls < 1000, `${calls} calls`);
	} finally {
		clock.pause_ms = 0;
	}
});

test('CPU per call is still not read when the calls use too little CPU, once the process had its budget', async () => {
	clock.pause_ms = 50;
	try {
		// The calls add nothing to the test's clock: never readable, however long it runs. Each
		// uses 50 µs of real CPU, so the budget (20 ms) is spent in some 400 calls. A loop that
		// never ends never yields to the test's timeout either, so the case stops it itself.
		let calls = 0;
		const r = await time_case(
			{
				name: 'free',
				file: 'paused.bench.ts',
				fn: () => {
					if (++calls > 100_000) throw new Error('the CPU reading never stopped');
					burn(50);
				}
			},
			{ ...OPTIONS, time_ms: 60 }
		);
		assert.equal(r.cpu_ns, null);
	} finally {
		clock.pause_ms = 0;
	}
});
