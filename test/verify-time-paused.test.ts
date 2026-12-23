// The paused clock goes in first: tinybench takes `performance.now` when it loads.
import { clock } from './paused-clock.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cases, set_current_file } from '../src/bench.ts';
import { time_case } from '../src/measure/time.ts';
import { KEYS, key_files, temp_dir, write_all } from '../src/verify/fixture.ts';

/*
 * The planted time cases of `heisenbench verify` (test/time-key) on a loaded machine (#132). The
 * wall clock jumps 1 s on every read, as if the machine took the process off the CPU between any
 * two reads, for longer than the time layer's whole CPU budget (100 ms): its CPU reading then gets
 * one batch of one call (tinybench's mean of over 1 s a call asks for one), and no more. It
 * rightly reads that as "not read" when the calls used too little CPU, so every planted call must
 * use enough of its own clock (lib.bench.ts) for one call to be read.
 * The keys' bench files replace `process.cpuUsage`, so this file loads nothing else that reads it.
 */

const OPTIONS = { time_ms: 300, warmup_ms: 20, iterations: 2, warmup_iterations: 2 };

const VARIANTS = readdirSync(join(KEYS, 'time-key')).sort();

for (const variant of VARIANTS) {
	test(`verify time/${variant}: every planted case reads its CPU per call though the machine pauses the process`, async () => {
		const dir = temp_dir(`heisenbench-verify-paused-${variant}-`);
		write_all(dir, key_files('time-key', variant));
		const file = join(dir, 'lib.bench.ts');
		set_current_file(file);
		await import(pathToFileURL(file).href);
		const mine = cases().filter((c) => c.file === file);
		assert.deepEqual(
			mine.map((c) => c.name),
			['work', 'steady']
		);
		clock.pause_ms = 1_000;
		try {
			const read: Record<string, number | null> = {};
			for (const c of mine) read[c.name] = (await time_case(c, OPTIONS)).cpu_ns;
			for (const [name, cpu_ns] of Object.entries(read))
				assert.ok(cpu_ns !== null, `${name} not read: ${JSON.stringify(read)}`);
		} finally {
			clock.pause_ms = 0;
		}
	});
}
