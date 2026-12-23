// The paused clock goes in first: tinybench takes `performance.now` when it loads.
import { clock } from './paused-clock.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { time_case } from '../src/measure/time.ts';

/*
 * CPU per call when the calls cannot be read (#132, PR #135 round 1). The wall clock can jump 50 ms
 * on every read, as if the machine took the process off the CPU between any two reads, and
 * `process.cpuUsage` is the test's own: it reads only what the calls add to it, and they add
 * nothing here, as a bench that waits, or a preload that freezes the clock. Such a reading must
 * stay null ("not read"), never a number made of background CPU, and it must end in bounded time.
 * A loop that never ends never yields to the test's timeout either, so each case stops it itself.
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

test('CPU per call is not read, and the reading ends, when the calls never move the CPU clock', async () => {
	clock.pause_ms = 50;
	try {
		// Each call uses 50 µs of real CPU, none of it on the clock the layer reads.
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

for (const pause_ms of [0, 50]) {
	test(`CPU per call of a bench that waits is not read, and the reading ends (wall clock jumps ${pause_ms} ms a read)`, async () => {
		clock.pause_ms = pause_ms;
		try {
			let calls = 0;
			const r = await time_case(
				{
					name: 'waits',
					file: 'paused.bench.ts',
					fn: async () => {
						if (++calls > 10_000) throw new Error('the CPU reading never stopped');
						await new Promise((done) => setTimeout(done, 1));
					}
				},
				{ ...OPTIONS, time_ms: 60 }
			);
			assert.equal(r.cpu_ns, null);
		} finally {
			clock.pause_ms = 0;
		}
	});
}
