import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { write_json } from '../src/json-out.ts';
import { job_end, merge_side } from '../src/pr/merge.ts';
import type { FileStatus, JobEnd, RunEnd } from '../src/pr/merge.ts';
import { complete, file_counted } from '../src/pr/result.ts';
import { HeisenbenchError } from '../src/api/errors.ts';
import { append_cases } from '../src/report-file.ts';
import type { CaseReport, Report } from '../src/report.ts';
import { temp_dir } from './helpers.ts';

/*
 * How each job of `pr` (one bench file on one side) becomes a status, and how a side's reports
 * are merged (src/pr/merge.ts).
 */

function a_case(name: string, file: string, steps = 1): CaseReport {
	return {
		name,
		file,
		stable: true,
		timers: 0,
		runaway_timers: false,
		error: null,
		totals: { steps, allocations: 0, bytes: 0, calls: 0 },
		functions: [],
		edges: []
	};
}

function report(cases: CaseReport[], extra: Partial<Report> = {}): Report {
	return {
		schema: 'heisenbench-report/1',
		prices: { version: 1, hash: 'h' },
		node: 'v26',
		git: { sha: 'abc', prefix: '' },
		cases,
		...extra
	};
}

test('every way a job ends has its status, and its reason', () => {
	const at = { file: 'a.bench.ts', side: 'base' as const, limit_ms: 900 };
	const status = (end: RunEnd) => {
		const e = job_end({ ...at, end });
		return [e.status, e.error];
	};
	assert.deepEqual(status(undefined), ['budget', 'not started: the budget ran out first']);
	assert.deepEqual(status({ code: 'ABORTED', message: 'aborted' }), [
		'stopped',
		'stopped: the budget ran out while it ran'
	]);
	assert.deepEqual(status({ code: 'LIMIT_EXCEEDED', message: 'limit' }), [
		'stopped',
		'stopped at the limit of 900 ms (limits.run.timeoutMs)'
	]);
	for (const code of ['PROCESS_EXITED', 'FAILED', 'INVALID_CONFIG', 'INVALID_OPTIONS'] as const)
		assert.deepEqual(status({ code, message: `the ${code} words` }), [
			'failed',
			`the ${code} words`
		]);
});

test('a job that sent its report is ok, no-cases, or failed by its own load error', () => {
	const at = { file: 'a.bench.ts', side: 'head' as const, limit_ms: 900 };
	const ok = job_end({ ...at, end: { report: report([a_case('x', 'a.bench.ts')]) } });
	assert.equal(ok.status, 'ok');
	assert.equal(ok.report?.cases.length, 1);
	assert.equal(job_end({ ...at, end: { report: report([]) } }).status, 'no-cases');
	const broken = job_end({
		...at,
		end: { report: report([], { load_errors: [{ file: 'a.bench.ts', error: 'SyntaxError' }] }) }
	});
	assert.deepEqual([broken.status, broken.error], ['failed', 'SyntaxError']);
	// another file's load error is not this file's
	const other = job_end({
		...at,
		end: {
			report: report([a_case('x', 'a.bench.ts')], {
				load_errors: [{ file: 'b.bench.ts', error: 'SyntaxError' }]
			})
		}
	});
	assert.equal(other.status, 'ok');
});

test('a side is merged in file order, whatever order its jobs ended in, as appending one file after another', () => {
	const r = (file: string, name: string) => report([a_case(name, file)]);
	const ends: JobEnd[] = [
		{ file: 'c.bench.ts', side: 'base', status: 'ok', report: r('c.bench.ts', 'c') },
		{ file: 'a.bench.ts', side: 'base', status: 'ok', report: r('a.bench.ts', 'a') },
		{ file: 'b.bench.ts', side: 'base', status: 'ok', report: r('b.bench.ts', 'b') }
	];
	const merged = merge_side(ends)!;
	assert.deepEqual(
		merged.cases.map((c) => c.name),
		['a', 'b', 'c']
	);
	const appended = append_cases(
		append_cases(r('a.bench.ts', 'a'), r('b.bench.ts', 'b'))!,
		r('c.bench.ts', 'c')
	);
	assert.equal(JSON.stringify(merged), JSON.stringify(appended));
	assert.equal(
		JSON.stringify(merge_side([...ends].reverse())),
		JSON.stringify(merged),
		'another finish order gave other bytes'
	);
});

test('a file that wrote no report is a load error that says why, never a file with no cases; a missing one is not', () => {
	const merged = merge_side([
		{ file: 'b.bench.ts', side: 'head', status: 'stopped', error: 'stopped at the limit' },
		{ file: 'a.bench.ts', side: 'head', status: 'ok', report: report([a_case('a', 'a.bench.ts')]) },
		{ file: 'c.bench.ts', side: 'head', status: 'budget', error: 'not started' },
		{ file: 'd.bench.ts', side: 'head', status: 'missing' }
	])!;
	assert.deepEqual(merged.load_errors, [
		{ file: 'b.bench.ts', error: 'stopped at the limit' },
		{ file: 'c.bench.ts', error: 'not started' }
	]);
	assert.equal(merge_side([{ file: 'a', side: 'base', status: 'failed', error: 'x' }]), null);
});

test('reports of two commits are not merged as one side', () => {
	assert.throws(
		() =>
			merge_side([
				{ file: 'a', side: 'base', status: 'ok', report: report([a_case('a', 'a')]) },
				{
					file: 'b',
					side: 'base',
					status: 'ok',
					report: report([a_case('b', 'b')], { git: { sha: 'other', prefix: '' } })
				}
			]),
		(e: unknown) =>
			e instanceof HeisenbenchError &&
			e.code === 'FAILED' &&
			/b was counted at another commit or with other prices/.test(e.message)
	);
});

test('a file counted only when it is ok, has no cases, or is not on that side: budget, stopped and failed are not', () => {
	const ends = (...statuses: FileStatus[]) =>
		statuses.map((status, i) => ({ file: `f${i}`, side: 'head' as const, status }));
	for (const s of ['ok', 'no-cases', 'missing'] as const)
		assert.equal(file_counted({ status: s }), true, s);
	for (const s of ['failed', 'stopped', 'budget'] as const)
		assert.equal(file_counted({ status: s }), false, s);
	// budget alone, no stopped file: still not complete
	assert.equal(complete({ files: ends('ok', 'budget', 'budget') }), false);
	assert.equal(complete({ files: ends('ok', 'no-cases', 'missing') }), true);
});

test('the merged side is the file run --append writes, byte for byte', () => {
	const dir = temp_dir('heisenbench-pr-merge-');
	const a = report([a_case('a', 'a.bench.ts')], { unit_terms: ['parts'] });
	const b = report([a_case('b', 'b.bench.ts')]);
	write_json(
		join(dir, 'merged.json'),
		merge_side([
			{ file: 'b.bench.ts', side: 'head', status: 'ok', report: b },
			{ file: 'a.bench.ts', side: 'head', status: 'ok', report: a }
		])
	);
	write_json(join(dir, 'appended.json'), append_cases(a, b));
	assert.equal(
		readFileSync(join(dir, 'merged.json'), 'utf8'),
		readFileSync(join(dir, 'appended.json'), 'utf8')
	);
});
