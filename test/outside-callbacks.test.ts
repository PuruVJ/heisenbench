import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { CaseReport, Report } from '../src/report.ts';
import { BENCH_API, CLI } from '../src/verify/fixture.ts';
import { temp_dir, write_files } from './helpers.ts';

/*
 * Code that runs outside the measuring window (a module's top level, setup, teardown) runs with
 * real timers and IO. What it leaves pending must not run inside the window: there it would be
 * counted at a point the real clock picks. Each case here makes that point certain on the old
 * code: the outside code leaves the callback and then blocks the thread (`block`) until the
 * callback is due, and the case waits on 50 fake timers, so the real event loop turns at least 50
 * times inside the window. The case's own work is the 'own work only' case.
 */

const run = promisify(execFile);

async function heisenbench(root: string, args: string[]): Promise<Report> {
	const out = join(root, 'heisenbench-report.json');
	await run(process.execPath, ['--no-warnings', CLI, ...args, '--root', root, '--out', out], {
		cwd: root,
		maxBuffer: 1 << 26
	}).catch(() => {});
	return JSON.parse(readFileSync(out, 'utf8')) as Report;
}

const LIB = `export function work(n: number): number {
	let s = 0;
	for (let i = 0; i < n; i++) s += i & 3;
	return s;
}
/** Hold the thread for ms on the real clock, so a real timer or a finished read is due when it ends. */
export function block(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
export async function own(): Promise<void> {
	for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 1));
	work(10);
}
`;

const SETUP = `import { bench } from '${BENCH_API}';
import { readFile } from 'node:fs';
import { readFile as read_file } from 'node:fs/promises';
import { setTimeout as sleep, setImmediate as next_turn } from 'node:timers/promises';
import { work, block, own } from './lib.ts';

bench('own work only', own);
bench('setup leaves a real timer that is due', own, {
	setup() {
		setTimeout(() => work(5000), 1);
		block(30);
	}
});
bench('setup leaves a real immediate', own, {
	setup() {
		setImmediate(() => work(5000));
	}
});
bench('setup leaves a real interval', own, {
	setup() {
		const t = setInterval(() => work(5000), 1);
		block(30);
		return t;
	},
	teardown: (t) => clearInterval(t)
});
bench('setup leaves an unawaited fs.readFile', own, {
	setup() {
		readFile(new URL(import.meta.url), () => work(5000));
		block(30);
	}
});
bench('setup leaves an unawaited fs.promises.readFile', own, {
	setup() {
		void read_file(new URL(import.meta.url)).then(() => work(5000));
		block(30);
	}
});
bench('setup leaves an unawaited timers/promises sleep', own, {
	setup() {
		void sleep(1).then(() => work(5000));
		block(30);
	}
});
bench('setup leaves an unawaited timers/promises setImmediate', own, {
	setup() {
		void next_turn().then(() => work(5000));
	}
});
`;

function project(files: Record<string, string>): string {
	const root = temp_dir('hb-outside-');
	write_files(root, {
		'package.json': JSON.stringify({
			name: 'outside',
			private: true,
			type: 'module'
		}),
		'lib.ts': LIB,
		...files
	});
	return root;
}

const by_name = (r: Report): Map<string, CaseReport> => new Map(r.cases.map((c) => [c.name, c]));

/** The case counted exactly its own work, the same in both measured runs, and did not fail. */
function counts_own_work(c: CaseReport | undefined, own: number): void {
	assert.ok(c, 'the case is in the report');
	assert.equal(c.error, null, `${c.name}: ${c.error}`);
	assert.equal(c.totals.steps, own, `${c.name} counted ${c.totals.steps}, its own work is ${own}`);
	assert.equal(c.stable, true, `${c.name} is stable`);
}

test('a real timer, immediate, interval or read that setup leaves never runs inside the measuring window', async () => {
	const root = project({ 'setup.bench.ts': SETUP });
	const cases = by_name(await heisenbench(root, ['run', 'setup.bench.ts']));
	const own = cases.get('own work only')!.totals.steps;
	assert.ok(own > 0);
	for (const [name, c] of cases) if (name !== 'own work only') counts_own_work(c, own);
});

test("a real timer that a module's top level leaves never runs inside the measuring window", async () => {
	const root = project({
		'top.bench.ts': `import { bench } from '${BENCH_API}';
import { work, block, own } from './lib.ts';
setTimeout(() => work(5000), 1);
block(30);
bench('own work, after a top level that left a timer', own);
`,
		'own.bench.ts': `import { bench } from '${BENCH_API}';
import { own } from './lib.ts';
bench('own work only', own);
`
	});
	const own = by_name(await heisenbench(root, ['run', 'own.bench.ts'])).get('own work only')!;
	const top = by_name(await heisenbench(root, ['run', 'top.bench.ts']));
	counts_own_work(top.get('own work, after a top level that left a timer'), own.totals.steps);
});

test('a real timer that teardown leaves never runs inside the next measuring window', async () => {
	const root = project({
		'teardown.bench.ts': `import { bench } from '${BENCH_API}';
import { work, block, own } from './lib.ts';
bench('own work only', own);
bench('teardown leaves a real timer that is due', own, {
	teardown() {
		setTimeout(() => work(5000), 1);
		block(30);
	}
});
`
	});
	// one shared copy of the bench file: nothing turns the event loop between teardown and the next window
	const cases = by_name(await heisenbench(root, ['run', 'teardown.bench.ts', '--state', 'shared']));
	counts_own_work(
		cases.get('teardown leaves a real timer that is due'),
		cases.get('own work only')!.totals.steps
	);
});

test('a real timer the case schedules through a setTimeout it kept from its top level runs on the fake clock', async () => {
	const root = project({
		'kept.bench.ts': `import { bench } from '${BENCH_API}';
import { work } from './lib.ts';
const later = setTimeout;
bench('schedules on the window clock', async () => {
	setTimeout(() => work(500), 200);
});
bench('schedules through a kept setTimeout', async () => {
	later(() => work(500), 200);
});
`
	});
	const cases = by_name(await heisenbench(root, ['run', 'kept.bench.ts']));
	counts_own_work(
		cases.get('schedules through a kept setTimeout'),
		cases.get('schedules on the window clock')!.totals.steps
	);
});

test('real work that setup leaves and Heisenbench cannot hold back fails the case when it is counted, never a silent count', async () => {
	const root = project({
		'zlib.bench.ts': `import { bench } from '${BENCH_API}';
import { gzip } from 'node:zlib';
import { work, block, own } from './lib.ts';
bench('own work only', own);
bench('setup leaves an unawaited gzip', own, {
	setup() {
		gzip(Buffer.from('heisenbench'), () => work(5000));
		block(30);
	}
});
`
	});
	const cases = by_name(await heisenbench(root, ['run', 'zlib.bench.ts']));
	assert.equal(cases.get('own work only')!.error, null);
	const c = cases.get('setup leaves an unawaited gzip')!;
	assert.match(
		c.error ?? '',
		/outside the measuring window.*ran inside it/,
		`got ${c.error} with ${c.totals.steps} steps`
	);
});

const AWAITS = `import { bench } from '${BENCH_API}';
import { readFile } from 'node:fs';
import { readFile as read_file } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { work, block } from './lib.ts';

const after = async (ctx: { p: Promise<unknown> }) => {
	await ctx.p;
	work(500);
};
bench('awaits a settled promise', after, { setup: () => ({ p: Promise.resolve() }) });
bench('awaits an fs.promises.readFile setup started', after, {
	setup: () => ({ p: read_file(new URL(import.meta.url)) })
});
bench('awaits a timers/promises sleep setup started', after, {
	setup: () => ({ p: sleep(5) })
});
bench('awaits a promise a real setTimeout of setup resolves', after, {
	setup: () => ({ p: new Promise((r) => setTimeout(r, 5)) })
});
// the window waits for it before it opens, far longer than the never-finished rule's idle turns
bench('awaits a setup timer that ends 200 ms after setup returns', after, {
	setup: () => ({ p: new Promise((r) => setTimeout(r, 200)) })
});
bench('awaits a promise an fs.readFile callback of setup resolves', after, {
	setup: () => ({ p: new Promise((r) => readFile(new URL(import.meta.url), () => r(0))) })
});
bench('awaits work setup chained on a read, which is not counted', after, {
	setup: () => ({ p: read_file(new URL(import.meta.url)).then(() => work(5000)) })
});
bench('awaits a timer while a setup timer nobody awaits comes due', after, {
	setup() {
		setTimeout(() => work(5000), 1);
		block(2);
		return { p: new Promise((r) => setTimeout(r, 6)) };
	}
});
bench('awaits a timer while a setup timer nobody awaits starts another', after, {
	setup() {
		setTimeout(() => setTimeout(() => work(5000), 0), 1);
		block(2);
		return { p: new Promise((r) => setTimeout(r, 6)) };
	}
});
`;

test('a case that awaits a promise its setup started counts only its own work, the same in every fresh process', async () => {
	const root = project({ 'awaits.bench.ts': AWAITS });
	const first = by_name(await heisenbench(root, ['run', 'awaits.bench.ts']));
	const second = by_name(await heisenbench(root, ['run', 'awaits.bench.ts']));
	const own = first.get('awaits a settled promise')!;
	assert.equal(own.error, null, String(own.error));
	assert.ok(own.totals.steps > 0);
	const counts = (c: CaseReport) => ({ totals: c.totals, functions: c.functions, edges: c.edges });
	for (const [name, c] of first) {
		counts_own_work(c, own.totals.steps);
		// every counter, not only steps: what ran uncounted left no call, edge or allocation behind
		assert.deepEqual(counts(c), counts(own), `${name}: the same counts as its own work`);
		assert.deepEqual(counts(second.get(name)!), counts(c), `${name}: a second fresh process`);
	}
});

test('outside work that a setup timer starts, which Heisenbench cannot hold back, fails the case when it is counted', async () => {
	const root = project({
		'released.bench.ts': `import { bench } from '${BENCH_API}';
import { gzip } from 'node:zlib';
import { work } from './lib.ts';
const after_long = async (ctx: { p: Promise<unknown> }) => {
	await ctx.p;
	// many turns of the real event loop inside the window: the gzip ends long before them
	for (let i = 0; i < 20000; i++) await new Promise((r) => setTimeout(r, 1));
	work(10);
};
bench('own work only', after_long, { setup: () => ({ p: Promise.resolve() }) });
bench('a held setup timer starts a gzip', after_long, {
	setup: () => ({
		p: new Promise((r) =>
			setTimeout(() => {
				gzip(Buffer.from('heisenbench'), () => work(5000));
				r(0);
			}, 1)
		)
	})
});
`
	});
	const cases = by_name(await heisenbench(root, ['run', 'released.bench.ts']));
	assert.equal(cases.get('own work only')!.error, null);
	const c = cases.get('a held setup timer starts a gzip')!;
	assert.match(
		c.error ?? '',
		/outside the measuring window.*ran inside it/,
		`got ${c.error} with ${c.totals.steps} steps`
	);
});

test('a real timer that setup leaves due inside the window runs after it closes and before teardown', async () => {
	const root = project({
		'flush.bench.ts': `import { bench } from '${BENCH_API}';
import { work, block, own } from './lib.ts';
bench('own work only', own);
bench('setup leaves a timer that teardown checks', own, {
	setup() {
		const seen = { fired: false };
		setTimeout(() => {
			work(5000);
			seen.fired = true;
		}, 1);
		block(30);
		return seen;
	},
	teardown(seen) {
		if (!seen.fired) throw new Error('teardown ran before the setup timer');
	}
});
`
	});
	const cases = by_name(await heisenbench(root, ['run', 'flush.bench.ts']));
	counts_own_work(
		cases.get('setup leaves a timer that teardown checks'),
		cases.get('own work only')!.totals.steps
	);
});

test('a fetch that setup leaves never runs its callback inside the measuring window', async () => {
	const server = createServer((_req, res) => res.end('heisenbench'));
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
	try {
		const root = project({
			'fetch.bench.ts': `import { bench } from '${BENCH_API}';
import { work } from './lib.ts';
// many turns of the real event loop inside the window: a local fetch ends long before them
async function own_long() {
	for (let i = 0; i < 20000; i++) await new Promise((r) => setTimeout(r, 1));
	work(10);
}
bench('own work only', own_long);
bench('setup leaves an unawaited fetch', own_long, {
	setup() {
		void fetch('${url}').then(() => work(5000));
	}
});
`
		});
		const cases = by_name(await heisenbench(root, ['run', 'fetch.bench.ts']));
		counts_own_work(
			cases.get('setup leaves an unawaited fetch'),
			cases.get('own work only')!.totals.steps
		);
	} finally {
		server.close();
	}
});

test('a real interval that the first bench file of a process leaves at its top level never runs inside a measuring window', async () => {
	// the guards go in before the first bench file loads: a timeout left before them would only
	// reach the recording run, whose count is not reported, but an interval reaches every run
	const root = project({
		'first.bench.ts': `import { bench } from '${BENCH_API}';
import { work, block, own } from './lib.ts';
setInterval(() => work(500), 1).unref();
block(5);
bench('own work, after a top level that left an interval', own);
`,
		'own.bench.ts': `import { bench } from '${BENCH_API}';
import { own } from './lib.ts';
bench('own work only', own);
`
	});
	const own = by_name(await heisenbench(root, ['run', 'own.bench.ts'])).get('own work only')!;
	const first = by_name(await heisenbench(root, ['run', 'first.bench.ts']));
	counts_own_work(first.get('own work, after a top level that left an interval'), own.totals.steps);
});

test('outside work counted only by the recording run does not fail the case: its count only sets the cap', async () => {
	const root = project({
		'record.bench.ts': `import { bench } from '${BENCH_API}';
import { createServer, connect } from 'node:net';
import type { Server, Socket } from 'node:net';
import { writeFileSync } from 'node:fs';
import { work } from './lib.ts';

interface Ctx { server: Server; client: Socket; got: { data: boolean }; file: string }

bench(
	'a socket setup opened answers the recording run only',
	async (ctx: Ctx) => {
		// writes are real only while recording: a measured run never sends, so nothing answers it
		let recording = true;
		try {
			writeFileSync(ctx.file, 'x');
		} catch {
			recording = false;
		}
		if (recording) {
			ctx.client.write('x');
			while (!ctx.got.data) await new Promise((r) => setTimeout(r, 1));
		}
		work(10);
	},
	{
		async setup(): Promise<Ctx> {
			const got = { data: false };
			const server = createServer();
			const accepted = new Promise<void>((resolve) =>
				server.once('connection', (s) => {
					s.on('data', () => {
						work(5000);
						got.data = true;
					});
					resolve();
				})
			);
			await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
			const port = (server.address() as { port: number }).port;
			const client = connect(port, '127.0.0.1');
			await new Promise<void>((resolve) => client.once('connect', resolve));
			await accepted;
			return { server, client, got, file: new URL('./written.txt', import.meta.url).pathname };
		},
		teardown(ctx: Ctx) {
			ctx.client.destroy();
			ctx.server.close();
		}
	}
);
`
	});
	const c = by_name(await heisenbench(root, ['run', 'record.bench.ts'])).get(
		'a socket setup opened answers the recording run only'
	)!;
	assert.equal(c.error, null, String(c.error));
	assert.equal(c.stable, true);
});

test('growth fails a case whose setup leaves outside work that is counted, never a silent count', async () => {
	const root = project({
		'grow.bench.ts': `import { bench } from '${BENCH_API}';
import { gzip } from 'node:zlib';
import { work, block } from './lib.ts';
const grows = async ({ xs }: { xs: number[] }) => {
	for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 1));
	work(xs.length);
};
bench('own work only', grows, { setup: () => ({ xs: [1, 2, 3] }) });
bench('setup leaves an unawaited gzip', grows, {
	setup() {
		gzip(Buffer.from('heisenbench'), () => work(5000));
		block(30);
		return { xs: [1, 2, 3] };
	}
});
`
	});
	await run(
		process.execPath,
		['--no-warnings', CLI, 'growth', 'grow.bench.ts', '--root', root, '--sizes', '1,2,4'],
		{ cwd: root, maxBuffer: 1 << 26 }
	).catch(() => {});
	const report = JSON.parse(readFileSync(join(root, 'heisenbench-report.json'), 'utf8')) as Report;
	const by = new Map(report.growth!.cases.map((c) => [c.name, c]));
	assert.equal(by.get('own work only')!.error, null);
	assert.match(
		by.get('setup leaves an unawaited gzip')!.error ?? '',
		/outside the measuring window.*ran inside it/,
		JSON.stringify(by.get('setup leaves an unawaited gzip'))
	);
});

const RACE = `import { bench } from '${BENCH_API}';
import { readFile as read_file } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { work, block } from './lib.ts';

// the case runs 50 fake timers of its own while it awaits outside work, and its count depends on
// how many have run when it goes on: that must never be a point the real clock picks
const races = async (ctx: { p: Promise<unknown> }) => {
	let ticks = 0;
	const own = (async () => {
		for (let i = 0; i < 50; i++) {
			await new Promise((r) => setTimeout(r, 1));
			ticks++;
		}
	})();
	await ctx.p;
	work(ticks * 10);
	await own;
};
bench('awaits a sleep that is due when the window opens', races, {
	setup() {
		const p = sleep(1);
		block(30);
		return { p };
	}
});
bench('awaits a sleep that comes due inside the window', races, { setup: () => ({ p: sleep(2) }) });
bench('awaits a read that ended before the window opened', races, {
	setup() {
		const p = read_file(new URL(import.meta.url));
		block(30);
		return { p };
	}
});
bench('awaits a promise a due setup timer resolves', races, {
	setup() {
		const p = new Promise((r) => setTimeout(r, 1));
		block(30);
		return { p };
	}
});
`;

test('a case awaiting outside work goes on at the same point among its own fake timers in every run and process', async () => {
	const root = project({ 'race.bench.ts': RACE });
	const runs = [
		by_name(await heisenbench(root, ['run', 'race.bench.ts'])),
		by_name(await heisenbench(root, ['run', 'race.bench.ts'])),
		by_name(await heisenbench(root, ['run', 'race.bench.ts']))
	];
	const first = runs[0].get('awaits a sleep that is due when the window opens')!;
	for (const r of runs) for (const c of r.values()) counts_own_work(c, first.totals.steps);
});

// ------------------------------------------------- the wait for outside work before the window

/*
 * After setup returns, the window opens only once no ref'd one-shot outside work (a real timeout
 * or immediate, an fs callback, an fs.promises result, a fetch, a timers/promises sleep) is
 * pending, or the run fails as "never finished" once 5 s have passed. Inside the window every held
 * callback waits for the close. A timer that is unref'd at the check is not waited on.
 */

const WAITS = (cases: string) => `import { bench } from '${BENCH_API}';
import { readFile } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { work, block, own } from './lib.ts';

const after = async (ctx: { p: Promise<unknown> }) => {
	await ctx.p;
	work(500);
};
bench('awaits a settled promise', after, { setup: () => ({ p: Promise.resolve() }) });
${cases}
`;

test('a case awaiting two setup timers counts the same in every fresh process, whichever the real clock ends first', async () => {
	const steps = new Set<string>();
	for (const d of [7, 8, 9]) {
		const root = project({
			'two.bench.ts': `import { bench } from '${BENCH_API}';
import { work, block } from './lib.ts';
bench(
	'awaits two held items',
	async (ctx: { p1: Promise<unknown>; p2: Promise<unknown> }) => {
		let flag = false;
		const a = ctx.p1.then(
			() =>
				new Promise((r) =>
					setTimeout(() => {
						flag = true;
						r(0);
					}, 1)
				)
		);
		const b = ctx.p2.then(() => work(flag ? 1000 : 1));
		await Promise.all([a, b]);
	},
	{
		setup() {
			const p1 = new Promise((r) => setTimeout(r, 1));
			const p2 = new Promise((r) => setTimeout(r, ${d}));
			block(5);
			return { p1, p2 };
		}
	}
);
`
		});
		for (let i = 0; i < 4; i++) {
			const c = by_name(await heisenbench(root, ['run', 'two.bench.ts'])).get(
				'awaits two held items'
			)!;
			assert.equal(c.error, null, `d=${d}: ${c.error}`);
			assert.equal(c.stable, true, `d=${d}: stable`);
			steps.add(String(c.totals.steps));
		}
	}
	assert.equal(steps.size, 1, `one count in 12 fresh processes, got ${[...steps].join(', ')}`);
});

test(
	"a ref'd setup timer that never ends fails the case as never finished after 5 s, and its window never opens",
	{ timeout: 300_000 },
	async () => {
		const root = project({
			'forever.bench.ts': `import { bench } from '${BENCH_API}';
import { writeFileSync } from 'node:fs';
import { own } from './lib.ts';
interface Ctx { t: ReturnType<typeof setTimeout>; ran: boolean }
bench(
	"setup leaves a ref'd timer that never ends",
	(ctx: Ctx) => {
		ctx.ran = true;
	},
	{
		setup: (): Ctx => ({ t: setTimeout(() => {}, 1e9), ran: false }),
		teardown(ctx: Ctx) {
			clearTimeout(ctx.t);
			writeFileSync(new URL('./ran.txt', import.meta.url), String(ctx.ran));
		}
	}
);
bench('own work only', own);
`
		});
		const start = performance.now();
		const cases = by_name(await heisenbench(root, ['run', 'forever.bench.ts']));
		const took = performance.now() - start;
		const c = cases.get("setup leaves a ref'd timer that never ends")!;
		assert.match(c.error ?? '', /never finished/, `got ${c.error}`);
		assert.ok(took >= 5000, `it waited 5 s before failing, took ${Math.round(took)} ms`);
		assert.equal(readFileSync(join(root, 'ran.txt'), 'utf8'), 'false', 'the case never ran');
		// teardown ran and cleared the timer, so the next case does not wait for it
		assert.equal(cases.get('own work only')!.error, null);
	}
);

test("an unref'd timer or a { ref: false } sleep that setup leaves and the case does not await is not waited on", async () => {
	const root = project({
		'unref.bench.ts': WAITS(`bench("setup leaves an unref'd timer that never ends", own, {
	setup: () => setTimeout(() => work(5000), 1e9).unref(),
	teardown: (t) => clearTimeout(t)
});
bench('setup leaves a { ref: false } sleep that never ends', own, {
	setup() {
		void sleep(1e9, undefined, { ref: false }).then(() => work(5000));
	}
});
bench('setup leaves an unref\\'d immediate', own, {
	setup() {
		setImmediate(() => work(5000)).unref();
	}
});
bench('own work only', own);`)
	});
	for (let i = 0; i < 2; i++) {
		const cases = by_name(await heisenbench(root, ['run', 'unref.bench.ts']));
		const own = cases.get('own work only')!.totals.steps;
		counts_own_work(cases.get("setup leaves an unref'd timer that never ends"), own);
		counts_own_work(cases.get('setup leaves a { ref: false } sleep that never ends'), own);
		counts_own_work(cases.get("setup leaves an unref'd immediate"), own);
	}
});

test("a case that awaits an unref'd timer or { ref: false } sleep its setup started, due when setup returns, never finishes on any run", async () => {
	const root = project({
		'awaits-unref.bench.ts': WAITS(`bench("awaits an unref'd timer", after, {
	setup() {
		const p = new Promise((r) => setTimeout(r, 1).unref());
		block(5);
		return { p };
	}
});
bench('awaits a { ref: false } sleep', after, {
	setup() {
		const p = sleep(1, undefined, { ref: false });
		block(5);
		return { p };
	}
});`)
	});
	for (let i = 0; i < 2; i++) {
		const cases = by_name(await heisenbench(root, ['run', 'awaits-unref.bench.ts']));
		assert.equal(cases.get('awaits a settled promise')!.error, null);
		for (const name of ["awaits an unref'd timer", 'awaits a { ref: false } sleep']) {
			const c = cases.get(name)!;
			assert.match(c.error ?? '', /never finished/, `${name}: got ${c.error}`);
		}
	}
});

test('setup work the window waits for: a timer marked ref again by a callback, a timer a callback starts, an fs callback', async () => {
	const root = project({
		'waited.bench.ts':
			WAITS(`bench('awaits an unref\\'d timer that a setup callback marks ref again', after, {
	setup() {
		let t: ReturnType<typeof setTimeout> | undefined;
		const p = new Promise((r) => {
			t = setTimeout(r, 30);
			t.unref();
		});
		setTimeout(() => t!.ref(), 1);
		return { p };
	}
});
bench('awaits a timer that a setup timer starts', after, {
	setup: () => ({ p: new Promise((r) => setTimeout(() => setTimeout(r, 20), 1)) })
});
bench('awaits a promise an fs.readFile callback of setup resolves', after, {
	setup: () => ({ p: new Promise((r) => readFile(new URL(import.meta.url), () => r(0))) })
});`)
	});
	const cases = by_name(await heisenbench(root, ['run', 'waited.bench.ts']));
	const own = cases.get('awaits a settled promise')!.totals.steps;
	for (const c of cases.values()) counts_own_work(c, own);
});

test('growth waits for a setup timer the case awaits before it opens the window', async () => {
	const root = project({
		'grow-await.bench.ts': `import { bench } from '${BENCH_API}';
import { work } from './lib.ts';
const grows = async ({ xs, p }: { xs: number[]; p: Promise<unknown> }) => {
	await p;
	work(xs.length);
};
bench('awaits a settled promise', grows, { setup: () => ({ xs: [1, 2, 3], p: Promise.resolve() }) });
bench('awaits a setup timer', grows, {
	setup: () => ({ xs: [1, 2, 3], p: new Promise((r) => setTimeout(r, 5)) })
});
`
	});
	await run(
		process.execPath,
		['--no-warnings', CLI, 'growth', 'grow-await.bench.ts', '--root', root, '--sizes', '1,2,4'],
		{ cwd: root, maxBuffer: 1 << 26 }
	).catch(() => {});
	const report = JSON.parse(readFileSync(join(root, 'heisenbench-report.json'), 'utf8')) as Report;
	const by = new Map(report.growth!.cases.map((c) => [c.name, c]));
	const own = by.get('awaits a settled promise')!;
	const c = by.get('awaits a setup timer')!;
	assert.equal(own.error, null, String(own.error));
	assert.equal(c.error, null, String(c.error));
	assert.deepEqual(c.steps, own.steps, 'the same counts as its own work');
	assert.equal(c.stable, true);
});

test('an fs call that throws at once, or an fs.promises call that fails, leaves no pending work for its case or the cases after it', async () => {
	const root = project({
		'fails.bench.ts': `import { bench } from '${BENCH_API}';
import { readFile } from 'node:fs';
import { readFile as read_file } from 'node:fs/promises';
import { work, own } from './lib.ts';

bench('setup calls fs.readFile with a bad encoding, which throws at once', own, {
	setup() {
		try {
			readFile(new URL(import.meta.url), { encoding: 'bogus' as BufferEncoding }, () => work(5000));
		} catch {}
	}
});
bench('setup lets an fs.promises.readFile fail', own, {
	setup() {
		void read_file('/heisenbench-no-such-file').catch(() => work(5000));
	}
});
bench('own work only', own);
`
	});
	const start = performance.now();
	const cases = by_name(await heisenbench(root, ['run', 'fails.bench.ts']));
	const took = performance.now() - start;
	const own = cases.get('own work only')!;
	assert.equal(own.error, null, String(own.error));
	for (const c of cases.values()) counts_own_work(c, own.totals.steps);
	// nothing waited on a token that never ends: each 5 s wait would fail its case
	assert.ok(took < 5000, `no 5 s wait, took ${Math.round(took)} ms`);
});

test("rule 3: once nothing ref'd is pending, the window opens with no real turn after the last check, so an unref'd immediate that a setup timer starts is held and the case that awaits it never finishes", async () => {
	const root = project({
		'no-turn.bench.ts':
			WAITS(`bench("awaits an unref'd immediate that a setup timer starts", after, {
	setup: () => ({ p: new Promise((r) => setTimeout(() => setImmediate(r).unref(), 1)) })
});`)
	});
	for (let i = 0; i < 2; i++) {
		const cases = by_name(await heisenbench(root, ['run', 'no-turn.bench.ts']));
		assert.equal(cases.get('awaits a settled promise')!.error, null);
		const c = cases.get("awaits an unref'd immediate that a setup timer starts")!;
		// a real turn before the window opens would run the immediate first and give a count
		assert.match(c.error ?? '', /never finished/, `got ${c.error} with ${c.totals.steps} steps`);
	}
});
