import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AFFECTED_SCHEMA } from '../src/affected/types.ts';
import type { AffectedBench, AffectedResult } from '../src/affected/types.ts';
import { UNAFFECTED_REASON, affected_files, select_benches } from '../src/pr/select.ts';

/*
 * Which bench files `pr` runs (README "`pr`"): only what `affected` says the change reaches, when
 * it saw the whole change; every one otherwise, with why.
 */

const changed = {
	kind: 'changed',
	chain: ['x'],
	file: 'x',
	status: 'modified',
	side: 'head'
} as const;

function result(benches: AffectedBench[], more: Partial<AffectedResult> = {}): AffectedResult {
	return {
		schema: AFFECTED_SCHEMA,
		base: { ref: 'b', sha: 'b' },
		head: { ref: 'h', sha: 'h' },
		mergeBase: 'b',
		root: '',
		changes: [],
		benches,
		packages: [],
		unreached: [],
		complete: true,
		...more
	};
}

const files = ['a.bench.ts', 'b.bench.ts', 'c.bench.ts'];
const base = { files, all: false, dirty: false, prefix: '' };

test('pr select: only the bench files affected says the change reaches run; the unaffected ones are listed with why', () => {
	const s = select_benches({
		...base,
		affected: {
			result: result([
				{ file: 'a.bench.ts', state: 'affected', reasons: [changed] },
				{ file: 'b.bench.ts', state: 'unaffected', reasons: [] },
				{ file: 'c.bench.ts', state: 'removed', reasons: [] }
			])
		}
	});
	assert.deepEqual(s, {
		mode: 'affected',
		why: `the others are unaffected: ${UNAFFECTED_REASON}`,
		complete: true,
		run: ['a.bench.ts', 'c.bench.ts'],
		skipped: [{ file: 'b.bench.ts', state: 'unaffected', reason: UNAFFECTED_REASON }]
	});
});

test('pr select: a bench file affected did not judge runs', () => {
	const s = select_benches({
		...base,
		affected: { result: result([{ file: 'b.bench.ts', state: 'unaffected', reasons: [] }]) }
	});
	assert.deepEqual(s.run, ['a.bench.ts', 'c.bench.ts']);
	assert.deepEqual(
		s.skipped.map((f) => f.file),
		['b.bench.ts']
	);
});

test('pr select: when affected could not see the whole change, every bench file runs, and why counts what it missed', () => {
	const s = select_benches({
		...base,
		affected: {
			result: result(
				[
					{ file: 'a.bench.ts', state: 'unknown', reasons: [] },
					{ file: 'b.bench.ts', state: 'unaffected', reasons: [] }
				],
				{ complete: false, unreached: [{ path: 'r.json', why: 'w' }] }
			)
		}
	});
	assert.deepEqual(s, {
		mode: 'all',
		why: 'affected could not see the whole change (1 bench file unknown, 1 changed file no bench was seen to reach)',
		complete: false,
		run: files,
		skipped: []
	});
});

test('pr select: --all, a dirty head, a failed affected and no affected each run every bench file, with why', () => {
	const ok = { result: result([{ file: 'a.bench.ts', state: 'unaffected', reasons: [] }]) };
	const why = (i: Partial<Parameters<typeof select_benches>[0]>) => {
		const s = select_benches({ ...base, affected: ok, ...i });
		assert.deepEqual([s.mode, s.run, s.skipped], ['all', files, []]);
		return s.why;
	};
	assert.equal(why({ all: true }), 'asked for every one (--all)');
	assert.equal(
		why({ dirty: true }),
		'the working tree has changes not committed, and affected reads only commits'
	);
	assert.equal(why({ affected: { error: 'boom' } }), 'affected failed: boom');
	assert.equal(why({ affected: null }), 'affected did not run');
});

test('pr select: affected names files from the repository top; pr from its root', () => {
	const a = result([
		{ file: 'pkg/a.bench.ts', state: 'affected', reasons: [changed] },
		{ file: 'pkg/b.bench.ts', state: 'unaffected', reasons: [] },
		{ file: 'other/b.bench.ts', state: 'affected', reasons: [changed] }
	]);
	const s = select_benches({
		files: ['a.bench.ts', 'b.bench.ts'],
		all: false,
		dirty: false,
		prefix: 'pkg',
		affected: { result: a }
	});
	assert.deepEqual([s.run, s.skipped.map((f) => f.file)], [['a.bench.ts'], ['b.bench.ts']]);
	assert.deepEqual(affected_files(a, 'pkg'), ['a.bench.ts', 'b.bench.ts']);
	assert.deepEqual(affected_files(a, ''), ['other/b.bench.ts', 'pkg/a.bench.ts', 'pkg/b.bench.ts']);
});
