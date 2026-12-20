import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { temp_dir, write_files } from './helpers.ts';

/*
 * One process measures one call at a time. The case list, the current bench file, the generation
 * counter, the runtime counters and the patched globals belong to the whole process, so every
 * entry that measures in the calling process shares one guard: while one call measures, a second
 * call, from any entry, is refused at once with one message. After it finishes, the next call
 * runs as it would alone.
 */

const SRC = (p: string) =>
	JSON.stringify(pathToFileURL(fileURLToPath(new URL(`../src/${p}`, import.meta.url))).href);

const ONE_AT_A_TIME = 'heisenbench: one process measures one call at a time';

const LIB = `export function sum(xs: number[]): number {
	let s = 0;
	for (const x of xs) s += x;
	return s;
}
`;

/** Two bench files with cases of their own, so a mix of the two shows in a report. */
const BENCH = (name: string, n: number) => `import { bench } from ${SRC('bench.ts')};
import { sum } from './src/lib.ts';

bench(${JSON.stringify(name)}, ({ xs }) => sum(xs), {
	setup: () => ({ xs: Array.from({ length: ${n} }, (_, i) => i) }),
	scale: (input, k) => ({ xs: Array.from({ length: input.xs.length * k }, (_, i) => i) })
});
`;

let made: string | null = null;
function project(): string {
	if (made) return made;
	const root = temp_dir('hb-one-at-a-time-');
	write_files(root, {
		'package.json': JSON.stringify({
			name: 'one-at-a-time',
			private: true,
			type: 'module'
		}),
		'src/lib.ts': LIB,
		'a.bench.ts': BENCH('a: sum 10', 10),
		'b.bench.ts': BENCH('b: sum 1000', 1000)
	});
	made = root;
	return root;
}

/** Run `body` (an async function body with `root` in scope) in a process of its own. */
async function in_process(name: string, imports: string, body: string): Promise<unknown> {
	const root = project();
	const script = join(root, `${name}.ts`);
	writeFileSync(
		script,
		`${imports}
const root = ${JSON.stringify(root)};
const s = (p) => p.then(() => 'ok', (e) => ['refused', String(e.message)]);
const out = await (async () => {
${body}
})();
console.log(JSON.stringify(out));
process.exit(0);
`
	);
	const r = await new Promise<{
		status: number | null;
		stdout: string;
		stderr: string;
	}>((done) => {
		const p = spawn(process.execPath, ['--no-warnings', script], { cwd: root });
		let stdout = '';
		let stderr = '';
		p.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
		p.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
		p.on('close', (status) => done({ status, stdout, stderr }));
	});
	assert.equal(r.status, 0, `${name} exited ${r.status}\n${r.stdout}\n${r.stderr}`);
	return JSON.parse(r.stdout.trim().split('\n').at(-1)!);
}

test('one at a time: two runBenches at once on one root refuse the second at once, and the first counts only its own cases as it does alone', async () => {
	const out = await in_process(
		'two-run-benches',
		`import { run_benches } from ${SRC('runner.ts')};`,
		`const steps = (r) => r.cases.map((c) => [c.name, c.totals.steps, c.error]);
	const alone = steps(await run_benches({ files: [root + '/a.bench.ts'], root, sha: null }));
	const p1 = run_benches({ files: [root + '/a.bench.ts'], root, sha: null });
	const p2 = run_benches({ files: [root + '/b.bench.ts'], root, sha: null });
	const [one, two] = await Promise.all([p1.then(steps, (e) => ['failed', String(e.message)]), s(p2)]);
	const after = steps(await run_benches({ files: [root + '/b.bench.ts'], root, sha: null }));
	return { same_as_alone: JSON.stringify(one) === JSON.stringify(alone), one, two, after };`
	);
	const o = out as {
		same_as_alone: boolean;
		one: unknown;
		two: unknown;
		after: unknown[][];
	};
	assert.deepEqual(o.two, ['refused', ONE_AT_A_TIME], JSON.stringify(out));
	assert.equal(o.same_as_alone, true, JSON.stringify(out));
	assert.deepEqual(
		o.after.map((c) => [c[0], c[2]]),
		[['b: sum 1000', null]],
		JSON.stringify(out)
	);
});

const RECORDS = `[{ id: 'src/lib.ts > sum', calls: 2, uncloneable: 0, inconsistent: 0, samples: [
	{ args: [[1, 2, 3]], this_value: undefined, out: 6 },
	{ args: [[1, 2, 3, 4]], this_value: undefined, out: 10 }
] }]`;

/**
 * Each entry that measures in the calling process: what it imports, and a call on `root` that
 * returns a promise. runAudit and calibrateWeights measure through runGrowth and runBenches;
 * calibratePrices measures the corpus through runBenches (on the corpus root, so it has a test of
 * its own below).
 */
const ENTRIES: Record<string, { imports: string; call: string }> = {
	runBenches: {
		imports: `import { run_benches } from ${SRC('runner.ts')};`,
		call: `run_benches({ files: [root + '/a.bench.ts'], root, sha: null })`
	},
	runGrowth: {
		imports: `import { run_growth } from ${SRC('growth/index.ts')};`,
		call: `run_growth({ files: [root + '/a.bench.ts'], root, sizes: [1, 2] })`
	},
	runSearch: {
		imports: `import { run_search } from ${SRC('search/index.ts')};`,
		call: `run_search({ files: [root + '/a.bench.ts'], root, evals: 2, ms: 2_000 })`
	},
	replayRecords: {
		imports: `import { replay_records } from ${SRC('coverage/replay-run.ts')};`,
		call: `replay_records(root, ${RECORDS})`
	},
	runRecordedGrowth: {
		imports: `import { run_recorded_growth } from ${SRC('growth/recorded.ts')};`,
		call: `run_recorded_growth({ root, records: ${RECORDS}, budget_steps: 100_000 })`
	},
	runAudit: {
		imports: `import { run_audit } from ${SRC('audit/index.ts')};`,
		call: `run_audit({ files: [root + '/a.bench.ts'], root, sizes: [1, 2], repeats: 1 })`
	},
	calibrateWeights: {
		imports: `import { calibrate_weights } from ${SRC('calibrate/index.ts')};`,
		call: `calibrate_weights({ root, files: [root + '/a.bench.ts'], time_ms: 5, repeats: 1 })`
	},
	measurePoints: {
		imports: `import { measure_points } from ${SRC('calibrate/points.ts')};`,
		call: `measure_points({ root, files: [root + '/a.bench.ts'], time_ms: 5, warmup_ms: 1, repeats: 1 })`
	},
	// \`heisenbench record\` and \`heisenbench prove\` (their children, or the CLI process)
	record: {
		imports: `import { record_benches } from ${SRC('coverage/record-benches.ts')};`,
		call: `record_benches({ files: [root + '/a.bench.ts'], root, targets: { 'src/lib.ts': ['sum'] }, out: root + '/samples-' + Math.random().toString(36).slice(2) + '.json' })`
	},
	prove: {
		imports: `import { run_prove } from ${SRC('prove/run.ts')};`,
		call: `run_prove({ kind: 'prove', root, deps: true, module: 'src/lib.ts', path: 'sum', candidate: null, samples: ${RECORDS}[0].samples, sizes: [1, 2], cap: 1e7, variants: 0, edge: 'shapes', seed: 1, shrink: 0, out: '' })`
	}
};

test('one at a time: every entry that measures in the calling process shares one guard: while any one measures, any other started at once is refused with one message, and each runs again once the first is done', async () => {
	project();
	const names = Object.keys(ENTRIES);
	const imports = [...new Set(names.flatMap((n) => ENTRIES[n].imports.split('\n')))].join('\n');
	const got = new Map<string, unknown>();
	let next = 0;
	await Promise.all(
		Array.from({ length: 4 }, async () => {
			while (next < names.length) {
				const first = names[next++];
				// `first` with each other entry at once, one pair after another; then every entry
				// alone, after the last pair
				got.set(
					first,
					await in_process(
						`at-once-${first}`,
						imports,
						`const out = {};
	${names
		.filter((n) => n !== first)
		.map(
			(second) =>
				`out[${JSON.stringify(second)}] = await Promise.all([s(${ENTRIES[first].call}), s(${ENTRIES[second].call})]);`
		)
		.join('\n\t')}
	out.after = {};
	${names.map((n) => `out.after[${JSON.stringify(n)}] = await s(${ENTRIES[n].call});`).join('\n\t')}
	return out;`
					)
				);
			}
		})
	);
	const wrong: string[] = [];
	for (const first of names) {
		const out = got.get(first) as Record<string, unknown>;
		for (const second of names) {
			if (second === first) continue;
			const want = ['ok', ['refused', ONE_AT_A_TIME]];
			if (JSON.stringify(out[second]) !== JSON.stringify(want))
				wrong.push(`${first} with ${second} at once: ${JSON.stringify(out[second])}`);
		}
		for (const n of names) {
			const alone = (out.after as Record<string, unknown>)[n];
			if (alone !== 'ok') wrong.push(`${n} after the pairs of ${first}: ${JSON.stringify(alone)}`);
		}
	}
	assert.deepEqual(wrong, []);
});

test('one at a time: a call after a failed call runs, whether the failed call threw before its first await or rejected after it', async () => {
	const out = await in_process(
		'after-failed',
		`${ENTRIES.runBenches.imports}\n${ENTRIES.prove.imports}`,
		`const steps = (r) => r.cases.map((c) => [c.name, c.error]);
	// throws before its first await: no such commit to count
	const threw = await s(run_benches({ files: [root + '/a.bench.ts'], root, sha: null, source_from: 'no-such-ref' }));
	const after_threw = await run_benches({ files: [root + '/a.bench.ts'], root, sha: null }).then(steps, (e) => String(e.message));
	// rejects after an await: the module loads, and has no function of that name
	const rejected = await s(${ENTRIES.prove.call.replace("path: 'sum'", "path: 'nope'")});
	const after_rejected = await s(${ENTRIES.prove.call});
	return { threw, after_threw, rejected, after_rejected };`
	);
	const o = out as Record<string, unknown>;
	assert.equal((o.threw as unknown[])[0], 'refused', JSON.stringify(out));
	assert.notEqual((o.threw as unknown[])[1], ONE_AT_A_TIME, JSON.stringify(out));
	assert.deepEqual(o.after_threw, [['a: sum 10', null]], JSON.stringify(out));
	assert.deepEqual(
		o.rejected,
		['refused', 'heisenbench: src/lib.ts has no top-level function nope'],
		JSON.stringify(out)
	);
	assert.equal(o.after_rejected, 'ok', JSON.stringify(out));
});

test('one at a time: runAudit and calibrateWeights hold the process while their timing children run, after their counting is done, so a call started then is refused', async () => {
	const out = await in_process(
		'timing-phase',
		`${ENTRIES.runBenches.imports}\n${ENTRIES.runAudit.imports}\n${ENTRIES.calibrateWeights.imports}`,
		`const seen = { audit: [], weights: [] };
	const during = (k) => (line) => {
		// each line below is logged after the counting is done, before or after a timing child
		if (seen[k].length === 0 && /^audit {3}timing round|steps, \\d+ ns$/.test(line))
			seen[k].push(s(${ENTRIES.runBenches.call}));
	};
	await run_audit({ files: [root + '/a.bench.ts'], root, sizes: [1, 2], repeats: 1, log: during('audit') });
	await calibrate_weights({ root, files: [root + '/a.bench.ts'], time_ms: 5, repeats: 1, log: during('weights') });
	return { audit: await Promise.all(seen.audit), weights: await Promise.all(seen.weights) };`
	);
	assert.deepEqual(
		out,
		{ audit: [['refused', ONE_AT_A_TIME]], weights: [['refused', ONE_AT_A_TIME]] },
		JSON.stringify(out)
	);
});

test('one at a time: calibratePrices without step_ns holds the process until it ends, so a runBenches started while it writes its fits is refused, and one started after it runs', async () => {
	const out = await in_process(
		'calibrate-prices',
		`import { run_benches } from ${SRC('runner.ts')};
import { calibrate_prices, CORPUS_ROOT, CORPUS_FILES } from ${SRC('calibrate/index.ts')};`,
		`const corpus = () => run_benches({ files: CORPUS_FILES, root: CORPUS_ROOT, filter: 'reference @64', sha: null });
	const during = [];
	// each fit is logged after step_ns and the timing child are done, while the call still runs
	await calibrate_prices({
		keys: ['Map.prototype.get'],
		sizes: [64, 512, 4096],
		time_ms: 5,
		out: root + '/prices-' + Math.random().toString(36).slice(2) + '.json',
		log: () => { if (during.length === 0) during.push(s(corpus())); }
	});
	return { during: await Promise.all(during), after: await s(corpus()) };`
	);
	assert.deepEqual(out, { during: [['refused', ONE_AT_A_TIME]], after: 'ok' }, JSON.stringify(out));
});
