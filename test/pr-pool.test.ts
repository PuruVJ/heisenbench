import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run_pool } from '../src/pr/pool.ts';

/*
 * The pool `pr` runs bench files in (src/pr/pool.ts), with jobs that are promises the test
 * settles by hand: what formal/PrPool.tla checks in every order, here in the orders that matter.
 */

interface Held {
	readonly job: string;
	readonly signal: AbortSignal;
	readonly finish: (end: string) => void;
	readonly fail: (e: unknown) => void;
}

/** A pool whose jobs wait until the test finishes them. */
function held_pool(jobs: string[], slots: number, stop = new AbortController()) {
	const held: Held[] = [];
	const events: string[] = [];
	let running = 0;
	let most = 0;
	const done = run_pool({
		jobs,
		slots,
		stop: stop.signal,
		before_start: (job) => events.push(`start ${job}`),
		start: (job, signal) =>
			new Promise<string>((resolve, reject) => {
				running++;
				most = Math.max(most, running);
				held.push({
					job,
					signal,
					finish: (end) => {
						running--;
						resolve(end);
					},
					fail: (e) => {
						running--;
						reject(e);
					}
				});
			})
	});
	return { held, events, done, stop, most: () => most };
}

const turn = (): Promise<void> => new Promise((r) => setImmediate(r));

test('at most `slots` jobs run at once, and the next starts only once one has ended', async () => {
	const p = held_pool(['a', 'b', 'c', 'd'], 2);
	assert.deepEqual(
		p.held.map((h) => h.job),
		['a', 'b']
	);
	p.held[1]!.finish('b done');
	await turn();
	assert.deepEqual(
		p.held.map((h) => h.job),
		['a', 'b', 'c']
	);
	p.held[0]!.finish('a done');
	p.held[2]!.finish('c done');
	await turn();
	p.held[3]!.finish('d done');
	assert.deepEqual(await p.done, ['a done', 'b done', 'c done', 'd done']);
	assert.equal(p.most(), 2);
});

test('each end is at its job’s place, whatever order the jobs finish in', async () => {
	const p = held_pool(['a', 'b', 'c'], 3);
	p.held[2]!.finish('c');
	await turn();
	p.held[0]!.finish('a');
	await turn();
	p.held[1]!.finish('b');
	assert.deepEqual(await p.done, ['a', 'b', 'c']);
});

test('after a stop no job starts, every running job sees it, and the pool waits for them to end', async () => {
	const p = held_pool(['a', 'b', 'c', 'd'], 2);
	p.stop.abort('budget');
	assert.ok(p.held.every((h) => h.signal.aborted));
	p.held[0]!.finish('a stopped');
	await turn();
	// no start event either: the stop is checked before the event is sent
	assert.deepEqual(p.events, ['start a', 'start b']);
	assert.equal(p.held.length, 2);
	let settled = false;
	void p.done.then(() => (settled = true));
	await turn();
	assert.equal(settled, false, 'the pool resolved while job b still ran');
	p.held[1]!.finish('b stopped');
	assert.deepEqual(await p.done, ['a stopped', 'b stopped', undefined, undefined]);
});

test('a throw from the start event keeps that job and every later one from starting', async () => {
	const stop = new AbortController();
	const started: string[] = [];
	const ends = await run_pool({
		jobs: ['a', 'b', 'c'],
		slots: 1,
		stop: stop.signal,
		// as pr's event(): onEvent threw on b's start, so the call stops
		before_start: (job) => {
			if (job === 'b') stop.abort(new Error('onEvent threw'));
		},
		start: async (job) => {
			started.push(job);
			return job;
		}
	});
	assert.deepEqual(started, ['a']);
	assert.deepEqual(ends, ['a', undefined, undefined]);
});

test('a job that rejects does not end the pool early: it waits for the rest, then rejects', async () => {
	const p = held_pool(['a', 'b'], 2);
	p.held[0]!.fail(new Error('boom'));
	let settled = false;
	void p.done.then(
		() => (settled = true),
		() => (settled = true)
	);
	await turn();
	assert.equal(settled, false, 'the pool settled while job b still ran');
	p.held[1]!.finish('b');
	await assert.rejects(p.done, /boom/);
});

test('no jobs resolve at once; slots below 1 are refused', async () => {
	const stop = new AbortController();
	assert.deepEqual(
		await run_pool({ jobs: [], slots: 2, stop: stop.signal, start: async () => 1 }),
		[]
	);
	assert.throws(
		() => run_pool({ jobs: ['a'], slots: 0, stop: stop.signal, start: async () => 1 }),
		/slots must be a whole number above 0/
	);
});
