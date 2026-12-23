import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { PRICES_ENV, load_prices } from '../prices.ts';
import type { Prices } from '../prices.ts';
import { recount } from '../recount.ts';
import type { Report } from '../report.ts';
import { BENCH_API, CLI, cli, key_files, temp_dir, write_all } from './fixture.ts';
import type { Check } from './types.ts';

const exec = promisify(execFile);

/*
 * Steps add up exactly, in any order, only while every price is a multiple of 1/64 and every sum
 * stays below 2^41 (prices.ts EXACT_STEPS). Two planted price files that break it, each on the
 * answer key's base:
 *
 *   price-off-grid       `ops.arith` of 0.1: the run is refused before it counts, naming the key
 *   recount-past-exact   `ops.arith` of 2^40 (on the grid): a recount of a real report passes 2^41
 *                        steps and is refused, never rounded
 *
 * And one planted bench that must count: a unit no price multiplies adds nothing, so it never
 * makes a count inexact.
 *
 *   unpriced-square      a 12-million character `slice`: its n^2 unit (1.44e14) passes 2^47, but
 *                        slice's price never reads n^2, so the run reports its count
 */

function price_file(dir: string, edit: (p: Prices) => void): string {
	const p = structuredClone(load_prices().prices);
	edit(p);
	const file = join(dir, 'planted-prices.json');
	writeFileSync(file, JSON.stringify(p));
	return file;
}

const first_line = (s: string): string => s.trim().split('\n')[0] ?? '';

function off_grid_check(): Check {
	return {
		layer: 'steps',
		name: 'price-off-grid',
		what: 'a price file with ops.arith = 0.1 (not a multiple of 1/64)',
		planted: true,
		expect: 'run refused, naming ops.arith',
		exclusive: false,
		run: async () => {
			const dir = temp_dir('heisenbench-verify-grid-');
			write_all(dir, key_files('answer-key', 'base'));
			const prices = price_file(dir, (p) => {
				p.ops.arith = 0.1;
			});
			const out = join(dir, 'heisenbench-report.json');
			try {
				await exec(
					process.execPath,
					['--no-warnings', CLI, 'run', 'lib.bench.ts', '--root', dir, '--out', out],
					{ cwd: dir, maxBuffer: 1 << 26, env: { ...process.env, [PRICES_ENV]: prices } }
				);
			} catch (e) {
				const err = String((e as { stderr?: string }).stderr ?? '');
				const said = first_line(err);
				return {
					pass: /heisenbench\b.*ops\.arith is 0\.1, not a multiple of 1\/64/.test(err),
					got: `refused: ${said}`
				};
			}
			const r = JSON.parse(readFileSync(out, 'utf8')) as Report;
			return { pass: false, got: `counted ${r.cases[0]?.totals.steps} steps` };
		}
	};
}

function past_exact_check(): Check {
	return {
		layer: 'steps',
		name: 'recount-past-exact',
		what: 'a recount with ops.arith = 2^40: the total passes 2^41 steps',
		planted: true,
		expect: 'recount refused, past 2^41',
		exclusive: false,
		run: async () => {
			const dir = temp_dir('heisenbench-verify-exact-');
			write_all(dir, key_files('answer-key', 'base'));
			const report = await cli(dir, ['run']);
			const big = load_prices(
				price_file(dir, (p) => {
					p.ops.arith = 2 ** 40;
				})
			);
			try {
				const r = recount(report, big);
				return { pass: false, got: `recounted to ${r.cases[0]?.totals.steps} steps` };
			} catch (e) {
				const said = e instanceof Error ? e.message : String(e);
				return { pass: /^heisenbench: .*2\^41/.test(said), got: `refused: ${first_line(said)}` };
			}
		}
	};
}

function unpriced_square_check(): Check {
	return {
		layer: 'steps',
		name: 'unpriced-square',
		what: 'a 12-million character slice: its n^2 unit passes 2^47, and no price reads it',
		planted: false,
		expect: 'counted, slice charged',
		exclusive: false,
		run: async () => {
			const dir = temp_dir('heisenbench-verify-square-');
			write_all(dir, {
				'lib.ts': 'export const cut = (s: string): number => s.slice(1).length;\n',
				'lib.bench.ts':
					`import { bench } from ${JSON.stringify(BENCH_API)};\nimport { cut } from './lib.ts';\n` +
					`bench('cut', ({ s }) => cut(s), { setup: () => ({ s: 'a'.repeat(12_000_000) }) });\n`
			});
			let report: Report;
			try {
				report = await cli(dir, ['run']);
			} catch (e) {
				const err = String((e as { stderr?: string }).stderr ?? e);
				return { pass: false, got: `refused: ${first_line(err)}` };
			}
			const c = report.cases[0];
			if (!c || c.error) return { pass: false, got: `no count: ${c?.error ?? 'no case'}` };
			const n2 = c.functions
				.flatMap((f) => Object.entries(f.units ?? {}))
				.find(([k]) => k === 'bi.String.prototype.slice.n2')?.[1];
			const charged = c.functions.some((f) => f.builtins.some((b) => b.name === 'slice'));
			return {
				pass: charged && n2 !== undefined && n2 >= 2 ** 47,
				got: charged ? `counted ${c.totals.steps} steps, slice n^2 unit ${n2}` : 'slice not charged'
			};
		}
	};
}

export function exact_checks(): Check[] {
	return [off_grid_check(), past_exact_check(), unpriced_square_check()];
}
