import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BenchCase } from '../src/bench.ts';
import type { TimeMetric, TimeStats } from '../src/measure/time.ts';

/*
 * The time layer's wall-time numbers and verdicts, on a clock this file owns. Wall time on a real
 * clock hangs on how busy the machine is (#100), so these tests never read one.
 *
 * @why tinybench binds `performance.now` when it loads, so the fake clock goes in before
 * src/measure/time.ts (which imports tinybench) is loaded, and nothing above imports it but types.
 */
let fake_ms = 0;
const real_now = performance.now;
performance.now = () => fake_ms;
const { TIME_METRICS, judge_time, time_case } = await import('../src/measure/time.ts');
performance.now = real_now;

function stats(o: Partial<TimeStats> = {}): TimeStats {
	return {
		p50_ns: 1_000,
		p99_ns: 2_000,
		mean_ns: 1_100,
		throughput: 900_000,
		cpu_ns: 1_000,
		samples: 100,
		...o
	};
}

/** Five rounds a side, a little spread, as compare_time judges them. */
function rounds(o: Partial<TimeStats> = {}): TimeStats[] {
	return [0.99, 1, 1.01, 1, 0.995].map((k) => {
		const s = stats(o);
		return { ...s, p50_ns: s.p50_ns * k, p99_ns: s.p99_ns * k, cpu_ns: s.cpu_ns! * k };
	});
}

const SLOWER: Record<TimeMetric, Partial<TimeStats>> = {
	p50_ns: { p50_ns: 2_000 },
	p99_ns: { p99_ns: 4_000 },
	throughput: { throughput: 450_000 },
	cpu_ns: { cpu_ns: 2_000 }
};

const FASTER: Record<TimeMetric, Partial<TimeStats>> = {
	p50_ns: { p50_ns: 500 },
	p99_ns: { p99_ns: 1_000 },
	throughput: { throughput: 1_800_000 },
	cpu_ns: { cpu_ns: 500 }
};

function flags(v: ReturnType<typeof judge_time>): string[] {
	return TIME_METRICS.flatMap((m) =>
		v[m].regressed ? [`${m} regressed`] : v[m].improved ? [`${m} improved`] : []
	);
}

test('time verdicts: a slower p50, p99 or CPU, or a lower throughput, reads regressed', () => {
	for (const m of TIME_METRICS) {
		assert.deepEqual(flags(judge_time(rounds(), rounds(SLOWER[m]))), [`${m} regressed`], m);
	}
});

test('time verdicts: a faster p50, p99 or CPU, or a higher throughput, reads improved', () => {
	for (const m of TIME_METRICS) {
		assert.deepEqual(flags(judge_time(rounds(), rounds(FASTER[m]))), [`${m} improved`], m);
	}
});

test('time verdicts: the same numbers on both sides read unchanged', () => {
	assert.deepEqual(flags(judge_time(rounds(), rounds())), []);
});

test('time layer: p50 is the median call and p99 the slow tail, read from tinybench', async () => {
	// Nine calls in ten take 1 ms by the fake clock, every tenth 100 ms.
	let calls = 0;
	const c: BenchCase = {
		name: 'one slow call in ten',
		file: 'fake.bench.ts',
		fn: () => {
			calls++;
			fake_ms += calls % 10 === 0 ? 100 : 1;
		}
	};
	const s = await time_case(c, {
		// tinybench stops once it has both the time and the calls: 1 ms of fake time is one call
		time_ms: 1,
		warmup_ms: 1,
		iterations: 200,
		warmup_iterations: 20,
		cpu: false
	});
	assert.equal(s.samples, 200, JSON.stringify(s));
	assert.equal(s.p50_ns, 1e6, JSON.stringify(s));
	assert.equal(s.p99_ns, 100e6, JSON.stringify(s));
	// 180 calls of 1 ms and 20 of 100 ms
	assert.ok(Math.abs(s.mean_ns - 10.9e6) < 1, JSON.stringify(s));
	assert.equal(s.cpu_ns, null);
});
