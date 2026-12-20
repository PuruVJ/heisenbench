import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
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
import { setTimeout as sleep } from 'node:timers/promises';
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
`;

test('a case that awaits a promise its setup started counts only its own work, the same in every fresh process', async () => {
	const root = project({ 'awaits.bench.ts': AWAITS });
	const first = by_name(await heisenbench(root, ['run', 'awaits.bench.ts']));
	const second = by_name(await heisenbench(root, ['run', 'awaits.bench.ts']));
	const own = first.get('awaits a settled promise')!;
	assert.equal(own.error, null, String(own.error));
	assert.ok(own.totals.steps > 0);
	for (const [name, c] of first) {
		counts_own_work(c, own.totals.steps);
		assert.equal(second.get(name)!.totals.steps, c.totals.steps, `${name}: a second fresh process`);
	}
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
