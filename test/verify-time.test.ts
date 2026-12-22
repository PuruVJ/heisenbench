import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { time_checks } from '../src/verify/time.ts';
import { temp_dir } from './helpers.ts';

/**
 * A wall clock that runs at a speed that changes every 20 ms, from 1 to 12 times real time: what
 * a loaded machine does to one process's wall time, on demand. tinybench takes
 * `performance.now` when it loads, so this goes in with `--import`, before it.
 */
const STRETCHED_CLOCK = `import { appendFileSync } from 'node:fs';
appendFileSync(process.env.HEISENBENCH_TEST_CLOCK_LOG, process.argv.slice(2).join(' ') + '\\n');
const real = performance.now.bind(performance);
let seed = 1;
let factor = 1;
let last = real();
let shown = last;
let next = last;
performance.now = () => {
	const t = real();
	shown += (t - last) * factor;
	last = t;
	if (t >= next) {
		seed = (seed * 1103515245 + 12345) % 2147483648;
		factor = 1 + (seed % 12);
		next = t + 20;
	}
	return shown;
};
`;

/**
 * Runs `fn` with every process it starts loading the stretched clock first; also returns the
 * command line of each process that loaded it.
 */
async function on_a_stretched_clock<T>(fn: () => Promise<T>): Promise<[T, string[]]> {
	const dir = temp_dir('heisenbench-verify-clock-');
	const preload = join(dir, 'stretched-clock.mjs');
	const log = join(dir, 'loaded.txt');
	writeFileSync(preload, STRETCHED_CLOCK);
	writeFileSync(log, '');
	const before = { opts: process.env.NODE_OPTIONS, log: process.env.HEISENBENCH_TEST_CLOCK_LOG };
	process.env.NODE_OPTIONS = `${before.opts ?? ''} --import=${preload}`.trim();
	process.env.HEISENBENCH_TEST_CLOCK_LOG = log;
	try {
		const r = await fn();
		return [r, readFileSync(log, 'utf8').split('\n').filter(Boolean)];
	} finally {
		if (before.opts === undefined) delete process.env.NODE_OPTIONS;
		else process.env.NODE_OPTIONS = before.opts;
		if (before.log === undefined) delete process.env.HEISENBENCH_TEST_CLOCK_LOG;
		else process.env.HEISENBENCH_TEST_CLOCK_LOG = before.log;
	}
}

for (const check of time_checks()) {
	test(`verify ${check.layer}/${check.name}: its verdicts hold when the wall clock's speed changes under it, as on a loaded machine`, async () => {
		const [r, loaded] = await on_a_stretched_clock(() => check.run());
		// The clock reached the measure child that times the cases (started as `child.ts job.json`),
		// not only the CLI that starts it.
		assert.ok(
			loaded.some((l) => /^\S*\/job\.json$/.test(l)),
			`the stretched clock loaded in: ${loaded.join(' | ')}`
		);
		assert.ok(r.pass, `${check.name}: ${r.got} (want ${check.expect})`);
	});
}
