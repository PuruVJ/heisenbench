import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { analyze_audit } from '../src/audit/fit.ts';
import type { AuditInput } from '../src/audit/fit.ts';
import { render_audit } from '../src/audit/markdown.ts';
import { load_prices, PRICES_ENV } from '../src/prices.ts';
import type { Report } from '../src/report.ts';
import { temp_dir } from './helpers.ts';

/*
 * The price audit's answer key, run by the CLI like CI runs it: a page built with `+=` in a loop,
 * and a control that sums the same rows. With today's prices the audit is quiet. With the join
 * pricing from before cons strings (every join charged per character of its whole result, a
 * price file with `cons_min: null`) the steps of the page grow quadratic while its time grows
 * linear, and the audit must name `dyn.string_char` on the page and nothing on the control.
 *
 * The steps are exact, so the run checks them exactly. Which price the audit names also rests on
 * real timing rounds, and on a busy 3 to 4 core runner two of three rounds can bend, so no voting
 * rule can promise the finding there (#69, #74). The run may then name nothing, but never the
 * control and never another kind. The finding itself is checked by judging the run's own counted
 * units again with fixed linear times, which no runner's load can move.
 */

const run = promisify(execFile);
const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const BENCH_API = fileURLToPath(new URL('../src/bench.ts', import.meta.url));
const KEY = fileURLToPath(new URL('./audit-key/', import.meta.url));
const PRICES = fileURLToPath(new URL('../prices.json', import.meta.url));

const tmp = temp_dir('heisenbench-audit-key-');

function project(name: string): string {
	const dir = join(tmp, name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'lib.ts'), readFileSync(join(KEY, 'lib.ts.txt'), 'utf8'));
	writeFileSync(
		join(dir, 'lib.bench.ts'),
		readFileSync(join(KEY, 'lib.bench.ts.txt'), 'utf8').replace('HEISENBENCH_BENCH', BENCH_API)
	);
	return dir;
}

async function audit(dir: string, prices?: string): Promise<Report> {
	const env = { ...process.env };
	if (prices) env[PRICES_ENV] = prices;
	else delete env[PRICES_ENV];
	await run(
		process.execPath,
		[
			'--no-warnings',
			CLI,
			'audit',
			'lib.bench.ts',
			'--root',
			dir,
			'--repeats',
			'3',
			'--time-ms',
			'100',
			'--md',
			'audit.md'
		],
		{ cwd: dir, env }
	);
	return JSON.parse(readFileSync(join(dir, 'heisenbench-report.json'), 'utf8')) as Report;
}

test("audit key: today's join prices are quiet", async () => {
	const r = await audit(project('today'));
	const a = r.audit!;
	assert.equal(a.cases.length, 2);
	assert.deepEqual(
		a.findings.map((f) => f.text),
		[]
	);
	// The decision, not the time class: on a busy runner time at 100x can read a little faster
	// than linear ('n log n'), which is the engine, and no price is blamed for it.
	const page = a.cases.find((c) => c.name.startsWith('render_page'))!;
	assert.equal(page.steps_class, 'linear');
	assert.equal(page.suspect, null);
	assert.equal(a.cases.find((c) => c.name.startsWith('total_length'))!.suspect, null);
});

/** Fixed linear times: `per` ns per size unit, the same in every round. */
function linear_rounds(sizes: number[], rounds: number, per = 1000): number[][] {
	return Array.from({ length: rounds }, () => sizes.map((k) => per * k));
}

test('audit key: joins charged for their whole result are found on the page, not the control', async () => {
	const prices = JSON.parse(readFileSync(PRICES, 'utf8')) as Record<string, unknown>;
	const file = join(tmp, 'old-join-prices.json');
	writeFileSync(file, JSON.stringify({ ...prices, cons_min: null }));
	const dir = project('old-joins');
	const r = await audit(dir, file);
	const a = r.audit!;
	const page = a.cases.find((c) => c.name.startsWith('render_page'))!;
	const control = a.cases.find((c) => c.name.startsWith('total_length'))!;
	assert.equal(page.steps_class, 'quadratic');
	// Time grows about one power of the size slower than the steps (linear against quadratic): a
	// gap no busy machine closes, where an exact time class can flip.
	assert.ok(
		page.steps_exponent - page.time_exponent > 0.5,
		`steps ${page.steps_exponent}, time ${page.time_exponent}`
	);
	// Real timing may leave the page with no suspect on a busy runner. It never blames the
	// control, and never a kind other than the joins.
	assert.equal(control.suspect, null);
	assert.ok(
		page.suspect === null || page.suspect.kind === 'dyn.string_char',
		`page blamed ${page.suspect?.kind}`
	);
	assert.ok(a.findings.length <= 1, a.findings.map((f) => f.text).join('; '));
	for (const f of a.findings) {
		assert.equal(f.kind, 'dyn.string_char');
		assert.equal(f.direction, 'over');
		assert.match(f.text, /^price suspect: dyn\.string_char: steps grow quadratic in render_page/);
		assert.match(readFileSync(join(dir, 'audit.md'), 'utf8'), /price suspect: `dyn\.string_char`/);
	}

	// The finding, from the run's own counted units and fixed linear times: the same judgement,
	// with the runner's load taken out.
	const old = load_prices(file);
	assert.equal(old.hash, a.prices.hash);
	assert.equal(a.inputs.length, 2);
	const inputs: AuditInput[] = a.inputs.map((i) => ({
		...i,
		rounds: linear_rounds(i.sizes, a.rounds)
	}));
	const replay = analyze_audit(inputs, {
		sizes: a.sizes,
		rounds: a.rounds,
		prices: old,
		ranges: null
	});
	const page2 = replay.cases.find((c) => c.name.startsWith('render_page'))!;
	const control2 = replay.cases.find((c) => c.name.startsWith('total_length'))!;
	assert.deepEqual(page2.steps, page.steps);
	assert.equal(page2.time_class, 'linear');
	assert.equal(page2.suspect?.kind, 'dyn.string_char');
	assert.equal(control2.suspect, null);
	assert.equal(replay.findings.length, 1);
	const f = replay.findings[0];
	assert.equal(f.kind, 'dyn.string_char');
	assert.equal(f.direction, 'over');
	assert.match(f.text, /^price suspect: dyn\.string_char: steps grow quadratic in render_page/);
	assert.match(render_audit(replay), /price suspect: `dyn\.string_char`/);
});
