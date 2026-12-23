import { execFile } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { diff_reports } from '../diff/index.ts';
import { case_key } from '../cases.ts';
import { context_path } from '../identity.ts';
import type { Finding } from '../diff/index.ts';
import { git_diff } from '../diff/git.ts';
import { render_markdown } from '../diff/markdown.ts';
import { diff_engine } from '../engine/diff.ts';
import type { EngineFinding } from '../engine/diff.ts';
import type { EngineReport } from '../engine/types.ts';
import { diff_growth } from '../growth/index.ts';
import type { GrowthReport } from '../growth/index.ts';
import { diff_search } from '../search/index.ts';
import type { SearchReport } from '../search/index.ts';
import { BENCH_API, CLI, KEYS, cli, key_files, make_pair, temp_dir, write_all } from './fixture.ts';
import type { Check } from './types.ts';
import type { Report } from '../report.ts';

const exec = promisify(execFile);

/*
 * The answer keys that live as fixture directories under test/ (each `base/` plus one directory
 * per planted change with an expect.json), one check per planted change:
 *
 *   answer-key   steps: extra loop, extra allocation, quadratic helper; no-ops: rename, comments,
 *                reorder, formatting. With `--measure bytes`: an allocation the engine elides.
 *                With `--measure leaks`: a leak and its no-leak twin.
 *   bytes-key    steps: an array a Map hands back, copied on every read; no-op: the stored array
 *                is bigger (a built-in that hands back a value makes nothing new).
 *   size-key     no-ops: a fractional randomBytes size, a negative array-like length, an empty u
 *                regex from inside an emoji (it steps back), a search position whose valueOf changes.
 *                The engine reads each as a whole size of 0 or more, so the count equals the base's.
 *   engine-key   V8: shape order, int -> double, delete (deopts), megamorphic access, each with a
 *                twin that changes the same line without changing a shape; no-ops.
 *   growth-key   a linear -> quadratic class change; a constant-factor change that is not one.
 *   contract-key a function declared linear that is quadratic (broken, with its class and line);
 *                one declared linear that is (holds).
 *   search-key   slow inputs found for quadratic code; none for linear code.
 *
 * And two answer-key changes measured through a root given as a symbolic link (macOS `/tmp`): the
 * leak must still be found, and an allocation the engine keeps must still read as real bytes, not
 * as 0 B elided. And a pnpm workspace whose bench reaches a sibling package outside `--root`: its
 * real bytes are unknown, with a note, never 0 B elided. And real work that a case's setup or teardown
 * leaves pending, due inside the window: held back until it closes, or the case fails. And two
 * bench files that each have a case called `small`, merged with `--append`: both are kept, and
 * only the one that changed is flagged. And the same two files where both cases change by different
 * amounts: each row, finding and odds names its own file.
 */

const variants = (key: string): string[] =>
	readdirSync(join(KEYS, key))
		.filter((d) => d !== 'base' && d !== 'pr')
		.sort();

const read_expect = <T>(key: string, name: string): T =>
	JSON.parse(readFileSync(join(KEYS, key, name, 'expect.json'), 'utf8')) as T;

const lines = (f: { line: number }[]): string =>
	[...new Set(f.map((x) => x.line))].sort((a, b) => a - b).join(',');

// ---- steps, elision, leaks

interface StepsExpect {
	what: string;
	planted: Array<[number, number]>;
	flags?: string[];
	elided?: Array<[number, number]>;
	/** With `--measure bytes`: the planted allocation is real, flagged and never called elided. */
	kept?: boolean;
	leak?: { module: string; function: string; variable: string; line: number } | null;
	/**
	 * A no-op the engine cannot tell from the base: the PR's step count must equal the base's to
	 * the bit, and neither is below 0.
	 */
	same_count?: boolean;
}

/** A planted change measured another way than its expect.json says (see `linked_checks`). */
interface Variation {
	/** The check's name. */
	name: string;
	what: string;
	/** Measure both sides through a symbolic link to their directory, given as `--root`. */
	linked?: boolean;
	flags?: string[];
	kept?: boolean;
}

/** A planted change of a steps key (`answer-key`, `bytes-key`, `size-key`): what the diff must flag. */
function steps_check(key: string, name: string, v?: Variation): Check {
	const e = { ...read_expect<StepsExpect>(key, name), ...v };
	const layer = e.leak !== undefined ? 'leak' : e.elided || e.kept ? 'elision' : 'steps';
	const planted = e.leak === null ? false : e.planted.length > 0;
	const expect =
		layer === 'leak'
			? e.leak
				? `leak of \`${e.leak.variable}\` at ${e.leak.module}:${e.leak.line}`
				: 'no leak'
			: e.kept
				? `lines ${e.planted.map((r) => r.join('-'))} flagged, real bytes, not elided`
				: layer === 'elision'
					? `lines ${e.planted.map((r) => r.join('-'))} elided, not a regression`
					: planted
						? `flag lines ${e.planted.map((r) => r.join('-')).join(' and ')}`
						: e.same_count
							? 'nothing flagged, the same count as the base'
							: 'nothing flagged';
	return {
		layer,
		name: v?.name ?? name,
		what: e.what,
		planted,
		expect,
		// real bytes and leaks are timing sensitive: one side at a time, nothing else running
		exclusive: layer !== 'steps',
		run: async () => {
			const p = make_pair(
				temp_dir('heisenbench-verify-'),
				key_files(key, 'base'),
				key_files(key, name)
			);
			const flags = e.flags ?? [];
			// each side through a link to its directory, as `--root` (and the working directory)
			const side = (dir: string): string => {
				if (!e.linked) return dir;
				const link = `${dir}-link`;
				symlinkSync(dir, link, 'dir');
				return link;
			};
			const base = await cli(side(p.base_dir), ['run', ...flags]);
			const pr = await cli(side(p.pr_dir), ['run', ...flags]);
			if (!base.cases[0]?.stable || !pr.cases[0]?.stable)
				return { pass: false, got: 'unstable counts' };
			const d = diff_reports(base, pr, { files: git_diff(p.repo, p.base_sha, p.pr_sha) });
			const f: Finding[] = d.findings;
			const in_planted = (x: Finding) => e.planted.some(([a, b]) => x.line >= a && x.line <= b);
			const steps = f.reduce((s, x) => s + x.delta.steps, 0);
			const got_flags =
				f.length === 0
					? 'nothing flagged'
					: `flagged lines ${lines(f)} (${steps > 0 ? '+' : ''}${Math.round(steps)} steps)`;
			if (layer === 'leak') {
				const leak = pr.cases[0].measure?.leak;
				const base_leak = base.cases[0].measure?.leak;
				if (!leak || !base_leak) return { pass: false, got: 'leak check did not run' };
				if (base_leak.leaked) return { pass: false, got: 'the base leaks' };
				if (e.leak === null)
					return {
						pass: !leak.leaked,
						got: leak.leaked ? `leak reported: ${JSON.stringify(leak.source)}` : 'no leak'
					};
				const s = leak.source;
				const pass =
					leak.leaked &&
					s !== null &&
					s !== undefined &&
					s.module === e.leak!.module &&
					context_path(s.function) === e.leak!.function &&
					s.variable === e.leak!.variable &&
					s.line === e.leak!.line;
				return {
					pass,
					got: leak.leaked ? `leak of \`${s?.variable}\` at ${s?.module}:${s?.line}` : 'no leak'
				};
			}
			if (e.kept) {
				const bytes = pr.cases[0].measure?.bytes;
				if (!bytes) return { pass: false, got: 'no real bytes' };
				const real = (id: string) => bytes.functions.find((x) => x.id === id);
				const shown = f
					.map((x) => real(`${x.module} > ${x.function}`))
					.map((x) => (x ? `${x.id}: est ${x.estimated} B, real ${x.real} B` : 'not measured'));
				const pass =
					f.length > 0 &&
					f.every((x) => x.module === 'lib.ts' && in_planted(x) && !x.elided) &&
					e.planted.every(([a, b]) => f.some((x) => x.line >= a && x.line <= b)) &&
					f.every((x) => {
						const r = real(`${x.module} > ${x.function}`);
						return r !== undefined && !r.elided && r.real > 0;
					});
				return {
					pass,
					got: `${got_flags}${f.some((x) => x.elided) ? ', elided' : ''}; ${[...new Set(shown)].join(', ')}`
				};
			}
			if (layer === 'elision') {
				const fn = pr.cases[0].measure?.bytes?.functions.find((x) => x.elided);
				// Elision qualifies the bytes: the steps the allocation costs must still show.
				const steps_shown = steps === 0 || !render_markdown(d).includes('No function changed');
				const pass =
					fn !== undefined &&
					fn.estimated > 4 * fn.real &&
					e.elided!.every(([a, b]) => fn.lines.some((l) => l >= a && l <= b)) &&
					f.every((x) => x.elided) &&
					steps_shown;
				return {
					pass,
					got: fn
						? `elided at lines ${fn.lines.join(',')} (est ${fn.estimated} B, real ${fn.real} B)${f.every((x) => x.elided) ? '' : ', but flagged'}${steps_shown ? '' : ', steps hidden'}`
						: 'no elided function'
				};
			}
			if (!planted && e.same_count) {
				const b = base.cases[0].totals.steps;
				const s = pr.cases[0].totals.steps;
				return {
					pass: f.length === 0 && s === b && b >= 0,
					got: `${got_flags}; base ${b} steps, pr ${s} steps`
				};
			}
			if (!planted) return { pass: f.length === 0, got: got_flags };
			const pass =
				f.length > 0 &&
				f.every((x) => x.module === 'lib.ts' && in_planted(x)) &&
				e.planted.every(([a, b]) => f.some((x) => x.line >= a && x.line <= b)) &&
				steps > 0;
			return { pass, got: got_flags };
		}
	};
}

// ---- engine health

interface Rule {
	kind?: string;
	function: string;
	lines?: [number, number];
}

function matches(f: EngineFinding, r: Rule): boolean {
	if (r.function !== context_path(f.function)) return false;
	if (r.kind && r.kind !== f.kind) return false;
	if (r.lines && (f.line < r.lines[0] || f.line > r.lines[1])) return false;
	return true;
}

function engine_checks(): Check[] {
	let base: Promise<EngineReport> | null = null;
	const base_report = (dir: string) => (base ??= cli(dir, ['health']).then((r) => r.engine!));
	return variants('engine-key').map((name) => {
		const e = read_expect<{ what: string; flags: Rule[]; allow?: Rule[] }>('engine-key', name);
		const planted = e.flags.length > 0;
		return {
			layer: 'engine',
			name,
			what: e.what,
			planted,
			expect: planted
				? e.flags
						.map((r) => `${r.kind ?? 'flag'} in ${r.function}${r.lines ? `:${r.lines[0]}` : ''}`)
						.join(', ')
				: 'nothing flagged',
			exclusive: false,
			run: async () => {
				const p = make_pair(
					temp_dir('heisenbench-verify-'),
					key_files('engine-key', 'base'),
					key_files('engine-key', name)
				);
				const [b, pr] = await Promise.all([
					base_report(p.base_dir),
					cli(p.pr_dir, ['health']).then((r) => r.engine!)
				]);
				if (pr.cases[0]?.error) return { pass: false, got: `error: ${pr.cases[0].error}` };
				const d = diff_engine(b, pr, { files: git_diff(p.repo, p.base_sha, p.pr_sha) });
				const got =
					d.findings.length === 0
						? 'nothing flagged'
						: [...new Set(d.findings.map((f) => `${f.kind} in ${f.function}:${f.line}`))].join(
								', '
							);
				if (d.unstable.length > 0)
					return { pass: false, got: `unstable: ${d.unstable.join(', ')}` };
				if (!planted) return { pass: d.findings.length === 0, got };
				const rules = [...e.flags, ...(e.allow ?? [])];
				const pass =
					d.findings.every((f) => rules.some((r) => matches(f, r))) &&
					e.flags.every((r) => d.findings.some((f) => matches(f, r)));
				return { pass, got };
			}
		};
	});
}

// ---- growth class

function growth_checks(): Check[] {
	let base: Promise<GrowthReport> | null = null;
	const growth = (dir: string) => cli(dir, ['growth']).then((r) => r.growth!);
	return variants('growth-key').map((name) => {
		const e = read_expect<{
			what: string;
			flags: Array<{ case: string; base: string; pr: string }>;
		}>('growth-key', name);
		const planted = e.flags.length > 0;
		return {
			layer: 'growth',
			name,
			what: e.what,
			planted,
			expect: planted
				? e.flags.map((f) => `${f.case}: ${f.base} -> ${f.pr}`).join(', ')
				: 'no class change',
			exclusive: false,
			run: async () => {
				const p = make_pair(
					temp_dir('heisenbench-verify-'),
					key_files('growth-key', 'base'),
					key_files('growth-key', name)
				);
				const [b, pr] = await Promise.all([(base ??= growth(p.base_dir)), growth(p.pr_dir)]);
				const found = diff_growth(b, pr).findings.map((f) => ({
					case: f.case,
					base: f.base,
					pr: f.pr
				}));
				const got =
					found.length === 0
						? 'no class change'
						: found.map((f) => `${f.case}: ${f.base} -> ${f.pr}`).join(', ');
				return { pass: JSON.stringify(found) === JSON.stringify(e.flags), got };
			}
		};
	});
}

// ---- complexity contracts

function contract_checks(): Check[] {
	return variants('contract-key').map((name) => {
		const e = read_expect<{ what: string; verdict: string; class?: string; line?: number }>(
			'contract-key',
			name
		);
		const planted = e.verdict !== 'holds';
		return {
			layer: 'contract',
			name,
			what: e.what,
			planted,
			expect: planted
				? `${e.verdict}: measured ${e.class}, most steps on lib.ts:${e.line}`
				: 'holds',
			exclusive: false,
			run: async () => {
				const dir = join(temp_dir('heisenbench-verify-'), name);
				write_all(dir, key_files('contract-key', name));
				await cli(dir, ['growth']);
				const out = join(dir, 'heisenbench-report.json');
				// exit 1 is the check failing a contract: the report says which
				await exec(
					process.execPath,
					[
						'--no-warnings',
						CLI,
						'contracts',
						'lib.ts',
						'--reports',
						out,
						'--root',
						dir,
						'--out',
						out
					],
					{ cwd: dir }
				).catch((err: { code?: number }) => {
					if (err.code !== 1) throw err;
				});
				const c = (JSON.parse(readFileSync(out, 'utf8')) as Report).contracts?.contracts[0];
				if (!c) return { pass: false, got: 'no contract read' };
				const s = c.sources.find((x) => x.verdict === c.verdict);
				const at = s?.lines[0]?.at;
				const got = planted
					? `${c.verdict}: measured ${s?.class ?? 'nothing'}, most steps on ${at ?? 'no line'}`
					: c.verdict;
				const pass = planted
					? c.verdict === e.verdict && s?.class === e.class && at === `lib.ts:${e.line}`
					: c.verdict === 'holds';
				return { pass, got };
			}
		};
	});
}

// ---- slow-input search

function search_checks(): Check[] {
	let reports: Promise<[SearchReport, SearchReport]> | null = null;
	const both = () =>
		(reports ??= (async () => {
			const tmp = temp_dir('heisenbench-verify-');
			const p = make_pair(tmp, key_files('search-key', 'base'), key_files('search-key', 'pr'));
			return Promise.all([
				cli(p.base_dir, ['search']).then((r) => r.search!),
				cli(p.pr_dir, ['search']).then((r) => r.search!)
			]);
		})());
	const cases: Array<{ name: string; what: string; planted: boolean; min?: number; max?: number }> =
		[
			{
				name: 'order',
				what: 'insertion sort: quadratic on the input the search finds',
				planted: true,
				min: 5
			},
			{
				name: 'count',
				what: 'naive substring count: slow on runs of one character',
				planted: true,
				min: 3
			},
			{
				name: 'total',
				what: 'linear: the worst input costs what a typical one does',
				planted: false,
				max: 1.05
			}
		];
	return cases.map((c) => ({
		layer: 'search',
		name: c.name,
		what: c.what,
		planted: c.planted,
		expect: c.planted
			? `worst/typical >= ${c.min}, flagged`
			: `worst/typical <= ${c.max}, not flagged`,
		exclusive: false,
		run: async () => {
			const [b, p] = await both();
			const r = p.cases.find((x) => x.name === c.name);
			if (!r || r.error) return { pass: false, got: r?.error ?? 'case missing' };
			const flagged = diff_search(b, p).some((f) => f.case === c.name);
			const pass = c.planted ? r.ratio >= c.min! && flagged : r.ratio <= c.max! && !flagged;
			return {
				pass,
				got: `worst/typical ${r.ratio.toFixed(2)}${flagged ? ', flagged' : ', not flagged'}`
			};
		}
	}));
}

/** Answer-key changes measured through a root given as a symbolic link. */
function linked_checks(): Check[] {
	return [
		steps_check('answer-key', 'leak', {
			name: 'leak-linked-root',
			what: 'leak, measured through a root given as a symbolic link (macOS /tmp): still found',
			linked: true
		}),
		steps_check('answer-key', 'extra-allocation', {
			name: 'kept-linked-root',
			what: 'an allocation the engine keeps, through a root given as a symbolic link: real bytes, not 0 B elided',
			linked: true,
			flags: ['--measure', 'bytes'],
			kept: true
		})
	];
}

/** A function in a sibling workspace package: 1000 small objects a call, which the engine keeps. */
const SIBLING_TS = `export function make(n: number): number {
	const out: Array<{ a: number }> = [];
	for (let i = 0; i < n; i++) out.push({ a: i });
	return out.length;
}
`;
const SIBLING_JS = SIBLING_TS.replace('n: number): number', 'n)').replace(
	': Array<{ a: number }>',
	''
);

/**
 * A pnpm workspace: `packages/app` (the root) depends on `@ws/shared`, a symbolic link in its
 * `node_modules` to the sibling `packages/shared`, by its TS source and by its built JS. Node loads
 * the sibling by its real path, outside the root and outside `node_modules`: the count counts it,
 * but the bytes layer cannot charge its allocations to its functions.
 */
function workspace_check(): Check {
	return {
		layer: 'elision',
		name: 'unknown-workspace-sibling',
		what: 'a bench reaching a sibling workspace package (a symlinked dependency, outside --root): real bytes unknown, not 0 B elided',
		planted: true,
		expect: 'source, built: real bytes unknown, noted, exit 0',
		exclusive: false,
		run: async () => {
			const ws = temp_dir('heisenbench-verify-ws-');
			write_all(ws, {
				'packages/shared/package.json': JSON.stringify({
					name: '@ws/shared',
					type: 'module',
					exports: { '.': './src/index.ts', './dist': './dist/index.js' }
				}),
				'packages/shared/src/index.ts': SIBLING_TS,
				'packages/shared/dist/index.js': SIBLING_JS,
				'packages/app/package.json': JSON.stringify({ name: 'app', type: 'module' }),
				'packages/app/lib.bench.ts': `import { bench } from ${JSON.stringify(BENCH_API)};
import { make as source } from '@ws/shared';
import { make as built } from '@ws/shared/dist';
bench('source', () => source(1000));
bench('built', () => built(1000));
`
			});
			const app = join(ws, 'packages/app');
			mkdirSync(join(app, 'node_modules/@ws'), { recursive: true });
			symlinkSync('../../../shared', join(app, 'node_modules/@ws/shared'), 'dir');
			// cli() rejects on any exit but 0: a note is not a failure
			const r = await cli(app, ['run', '--measure', 'bytes']);
			const module = (name: string) =>
				name === 'source' ? '../shared/src/index.ts' : '../shared/dist/index.js';
			const got = r.cases.map((c) => {
				const b = c.measure?.bytes;
				const note = c.measure?.notes?.bytes;
				if (c.measure?.errors) return `${c.name}: failed (${Object.keys(c.measure.errors)})`;
				if (note) return `${c.name}: ${note.includes(module(c.name)) ? 'unknown, noted' : note}`;
				if (!b) return `${c.name}: no real bytes, no note`;
				const elided = b.functions.some((f) => f.elided);
				return `${c.name}: real ${b.real} B${elided ? ', elided' : ''}`;
			});
			const pass =
				r.cases.length === 2 &&
				r.cases.every(
					(c) =>
						!c.measure?.bytes &&
						!c.measure?.errors &&
						c.functions.some((f) => f.module === module(c.name)) &&
						(c.measure?.notes?.bytes ?? '').includes(module(c.name))
				);
			return { pass, got: got.join('; ') };
		}
	};
}

/**
 * Real work that code outside the measuring window leaves pending (issue #41). Each piece is
 * made due inside the window: the outside code blocks the thread until it is, and the case waits
 * on 50 fake timers, so the real event loop turns at least 50 times inside it. A timer, a read and
 * a sleep that setup or teardown leaves must wait until the window closes (the case
 * counts its own work); zlib work, which cannot be held back, must fail the case, never count.
 * A case that awaits a promise its setup's timer resolves goes on and counts only its own work,
 * while a setup timer nobody awaits, due at the same time, is still not counted. A case that
 * awaits two setup timers, whose count depends on which comes back first, counts as if both had
 * ended before the window opened: the window waits for them, so the real clock never picks.
 */
function outside_check(): Check {
	return {
		layer: 'steps',
		name: 'outside-callbacks',
		what: 'a real timer, read or sleep that setup or teardown leaves, due inside the window: not counted; zlib work: the case fails; a case awaiting a setup timer: its own work; awaiting two setup timers: as if both had ended',
		planted: true,
		expect:
			'each held-back case = own work, stable; the zlib case fails, naming the window; awaits setup timer = awaits settled; awaits two setup timers = awaits two settled, stable',
		exclusive: false,
		run: async () => {
			const dir = temp_dir('heisenbench-verify-outside-');
			write_all(dir, {
				'package.json': JSON.stringify({ name: 'outside', private: true, type: 'module' }),
				'lib.ts': `export function work(n: number): number {
	let s = 0;
	for (let i = 0; i < n; i++) s += i & 3;
	return s;
}
export function block(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
export async function own(): Promise<void> {
	for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 1));
	work(10);
}
`,
				'lib.bench.ts': `import { bench } from ${JSON.stringify(BENCH_API)};
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { gzip } from 'node:zlib';
import { work, block, own } from './lib.ts';
bench('own', own);
bench('setup timer', own, { setup() { setTimeout(() => work(5000), 1); block(30); } });
bench('setup read', own, { setup() { void readFile(new URL(import.meta.url)).then(() => work(5000)); block(30); } });
bench('setup sleep', own, { setup() { void sleep(1).then(() => work(5000)); block(30); } });
bench('teardown timer', own, { teardown() { setTimeout(() => work(5000), 1); block(30); } });
bench('setup gzip', own, { setup() { gzip(Buffer.from('x'), () => work(5000)); block(30); } });
const after = async (ctx: { p: Promise<unknown> }) => { await ctx.p; work(10); };
bench('awaits settled', after, { setup: () => ({ p: Promise.resolve() }) });
bench('awaits setup timer', after, { setup() { setTimeout(() => work(5000), 1); block(2); return { p: new Promise((r) => setTimeout(r, 6)) }; } });
const two = async (ctx: { p1: Promise<unknown>; p2: Promise<unknown> }) => {
	let flag = false;
	const a = ctx.p1.then(() => new Promise((r) => setTimeout(() => { flag = true; r(0); }, 1)));
	const b = ctx.p2.then(() => work(flag ? 1000 : 1));
	await Promise.all([a, b]);
};
bench('awaits two settled', two, { setup: () => ({ p1: Promise.resolve(), p2: Promise.resolve() }) });
bench('awaits two setup timers', two, { setup() { const p1 = new Promise((r) => setTimeout(r, 1)); const p2 = new Promise((r) => setTimeout(r, 8)); block(5); return { p1, p2 }; } });
`
			});
			const out = join(dir, 'heisenbench-report.json');
			// the gzip case fails the run (exit 1): the report is still written
			await exec(
				process.execPath,
				['--no-warnings', CLI, 'run', 'lib.bench.ts', '--root', dir, '--out', out],
				{
					cwd: dir,
					maxBuffer: 1 << 26
				}
			).catch(() => {});
			const r = JSON.parse(readFileSync(out, 'utf8')) as Report;
			// @why one bench file (lib.bench.ts): its names are its cases
			const by = new Map(r.cases.map((c) => [c.name, c]));
			const own = by.get('own');
			const held = ['setup timer', 'setup read', 'setup sleep', 'teardown timer'];
			const gzip = by.get('setup gzip');
			const settled = by.get('awaits settled');
			const awaits = by.get('awaits setup timer');
			const two_settled = by.get('awaits two settled');
			const two = by.get('awaits two setup timers');
			const got = r.cases.map((c) =>
				c.error
					? `${c.name}: failed${/ran inside it/.test(c.error) ? ' (window)' : ''}`
					: `${c.name}: ${c.totals.steps}${c.stable ? '' : ' unstable'}`
			);
			const pass =
				own !== undefined &&
				own.error === null &&
				held.every((n) => {
					const c = by.get(n);
					return (
						c !== undefined && c.error === null && c.stable && c.totals.steps === own.totals.steps
					);
				}) &&
				gzip !== undefined &&
				/outside the measuring window.*ran inside it/.test(gzip.error ?? '') &&
				settled !== undefined &&
				settled.error === null &&
				awaits !== undefined &&
				awaits.error === null &&
				awaits.stable &&
				awaits.totals.steps === settled.totals.steps &&
				two_settled !== undefined &&
				two_settled.error === null &&
				two !== undefined &&
				two.error === null &&
				two.stable &&
				two.totals.steps === two_settled.totals.steps;
			return { pass, got: got.join('; ') };
		}
	};
}

/**
 * Two bench files that each have a case called `small`, counted as two runs and merged with
 * `--append` (as `isolate: 'file'` merges them), on the base and the PR. Only a's `small` gets
 * slower. A case is its file plus its name (src/cases.ts): the merge keeps both, and the diff
 * pairs each with its own file, so a's slowdown is found and b's case reads unchanged (#126).
 */
function same_name_check(): Check {
	return {
		layer: 'steps',
		name: 'same-case-name-two-files',
		what: 'two bench files each with a case called small, merged with --append; only a.bench.ts > small gets slower',
		planted: true,
		expect: 'both cases kept on each side; a > small steps up, in a.ts; b > small unchanged',
		exclusive: false,
		run: async () => {
			const side = (n: number): Promise<Report> => {
				const dir = temp_dir('heisenbench-verify-same-name-');
				write_all(dir, {
					'package.json': JSON.stringify({ name: 'same-name', private: true, type: 'module' }),
					'a.ts': `export function work(xs: number[]): number {\n\tlet s = 0;\n\tfor (let r = 0; r < ${n}; r++) for (const x of xs) s += x;\n\treturn s;\n}\n`,
					'b.ts': `export function work(xs: number[]): number {\n\tlet s = 0;\n\tfor (const x of xs) s += x * 2;\n\treturn s;\n}\n`,
					'a.bench.ts': `import { bench } from ${JSON.stringify(BENCH_API)};\nimport { work } from './a.ts';\nbench('small', () => work([1, 2, 3, 4, 5, 6, 7, 8]));\n`,
					'b.bench.ts': `import { bench } from ${JSON.stringify(BENCH_API)};\nimport { work } from './b.ts';\nbench('small', () => work([1, 2, 3, 4, 5, 6, 7, 8]));\n`
				});
				return cli(dir, ['run'], 'a.bench.ts').then(() =>
					cli(dir, ['run', '--append'], 'b.bench.ts')
				);
			};
			const [base, pr] = await Promise.all([side(1), side(3)]);
			const d = diff_reports(base, pr);
			const kept = (r: Report) => r.cases.map((c) => `${c.file} > ${c.name}`).join(', ');
			const moved = d.cases.filter((c) => c.base_steps !== c.pr_steps);
			const got = [
				`base: ${kept(base)}`,
				`pr: ${kept(pr)}`,
				`changed: ${moved.map((c) => `${c.name} ${c.base_steps} -> ${c.pr_steps}`).join(', ') || 'none'}`,
				`findings in: ${[...new Set(d.findings.map((f) => f.module))].join(', ') || 'none'}`
			].join('; ');
			const both = (r: Report) =>
				r.cases.length === 2 &&
				r.cases.some((c) => c.file === 'a.bench.ts' && c.name === 'small' && c.error === null) &&
				r.cases.some((c) => c.file === 'b.bench.ts' && c.name === 'small' && c.error === null);
			const pass =
				both(base) &&
				both(pr) &&
				d.cases.length === 2 &&
				moved.length === 1 &&
				moved[0].pr_steps > moved[0].base_steps &&
				d.findings.length > 0 &&
				d.findings.every((f) => f.module === 'a.ts');
			return { pass, got };
		}
	};
}

/**
 * Two bench files that each have a case called `small`, and the PR makes both slower by different
 * amounts (a's 3x, b's 2x). The diff result names each case by its file and name, so each row,
 * finding and odds is its own file's, and the PR comment tells the two rows apart (#130).
 */
function same_name_both_check(): Check {
	return {
		layer: 'steps',
		name: 'same-case-name-both-changed',
		what: 'two bench files each with a case called small; the PR makes a > small 3x and b > small 2x slower',
		planted: true,
		expect:
			'two case rows, each with its own file and step change; findings of a in a.ts, of b in b.ts; odds per file; both rows told apart in the comment',
		exclusive: false,
		run: async () => {
			const side = (a: number, b: number): Promise<Report> => {
				const dir = temp_dir('heisenbench-verify-same-name-both-');
				const work = (n: number) =>
					`export function work(xs: number[]): number {\n\tlet s = 0;\n\tfor (let r = 0; r < ${n}; r++) for (const x of xs) s += x;\n\treturn s;\n}\n`;
				const bench = (from: string) =>
					`import { bench } from ${JSON.stringify(BENCH_API)};\nimport { work } from './${from}.ts';\nbench('small', () => work([1, 2, 3, 4, 5, 6, 7, 8]));\n`;
				write_all(dir, {
					'package.json': JSON.stringify({ name: 'same-name', private: true, type: 'module' }),
					'a.ts': work(a),
					'b.ts': work(b),
					'a.bench.ts': bench('a'),
					'b.bench.ts': bench('b')
				});
				return cli(dir, ['run'], 'a.bench.ts').then(() =>
					cli(dir, ['run', '--append'], 'b.bench.ts')
				);
			};
			const [base, pr] = await Promise.all([side(1, 1), side(3, 2)]);
			const d = diff_reports(base, pr);
			const md = render_markdown(d);
			const row = (file: string) => d.cases.find((c) => c.file === file && c.name === 'small');
			const a = row('a.bench.ts');
			const b = row('b.bench.ts');
			const odds = Object.fromEntries(
				d.cases.filter((c) => c.odds !== undefined).map((c) => [case_key(c), c.odds])
			);
			const got = [
				`rows: ${d.cases.map((c) => `${String(c.file)} > ${c.name} ${c.base_steps} -> ${c.pr_steps}`).join(', ')}`,
				`findings: ${[...new Set(d.findings.map((f) => `${String(f.file)} in ${f.module}`))].join(', ') || 'none'}`,
				`odds: ${Object.keys(odds).join(', ') || 'none'}`
			].join('; ');
			const grew = (c: typeof a) => c !== undefined && c.pr_steps > c.base_steps;
			const pass =
				d.cases.length === 2 &&
				grew(a) &&
				grew(b) &&
				a!.pr_steps - a!.base_steps > b!.pr_steps - b!.base_steps &&
				d.findings.length > 0 &&
				d.findings.every(
					(f) =>
						(f.file === 'a.bench.ts' && f.module === 'a.ts') ||
						(f.file === 'b.bench.ts' && f.module === 'b.ts')
				) &&
				d.findings.some((f) => f.file === 'b.bench.ts') &&
				Object.keys(odds).sort().join(', ') === 'a.bench.ts > small, b.bench.ts > small' &&
				md.includes('| a.bench.ts > small |') &&
				md.includes('| b.bench.ts > small |');
			return { pass, got };
		}
	};
}

export function key_checks(): Check[] {
	return [
		...variants('answer-key').map((name) => steps_check('answer-key', name)),
		...linked_checks(),
		workspace_check(),
		outside_check(),
		same_name_check(),
		same_name_both_check(),
		...variants('bytes-key').map((name) => steps_check('bytes-key', name)),
		...variants('size-key').map((name) => steps_check('size-key', name)),
		...engine_checks(),
		...growth_checks(),
		...contract_checks(),
		...search_checks()
	];
}
