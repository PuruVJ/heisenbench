import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { send_result } from './api/channel.ts';
import type { Command, FoundConfig } from './config.ts';
import { UsageError } from './usage.ts';
import { write_json } from './json-out.ts';
import { read_report } from './report-file.ts';
import { case_key } from './cases.ts';
import { run_benches } from './runner.ts';
import { diff_reports } from './diff/index.ts';
import { render_markdown } from './diff/markdown.ts';
import { git_diff } from './diff/git.ts';
import { write_private_dts } from './dts.ts';
import type { Report } from './report.ts';
import { engine_health } from './engine/health.ts';
import { DEFAULT_SIZES, run_growth } from './growth/index.ts';
import { locate_findings, reusable_growth, run_audit } from './audit/index.ts';
import { render_audit } from './audit/markdown.ts';
import { render_recorded_growth, run_recorded_growth } from './growth/recorded.ts';
import { SHAPES } from './growth/odds.ts';
import type { OddsOptions, Shape } from './growth/odds.ts';
import type { ShapePrior } from './growth/priors.ts';
import { alias_records, read_record_dir } from './coverage/replay-run.ts';
import { render_search, run_search } from './search/index.ts';
import { diff_sections, existing_report_text, render_sections, write_section } from './sections.ts';
import { measure_command, measure_run, time_section } from './measure/cli.ts';
import { app_command, app_diff_sections, diff_ranking } from './app/cli.ts';
import { VERIFY_LAYERS, render_verify, run_verify } from './verify/index.ts';
import { coverage_command } from './coverage/cli.ts';
import type { VerifyLayer } from './verify/index.ts';
import { needs_bench_repo } from './own.ts';
import {
	CONDITIONS_ENV,
	parse_conditions,
	register_alias,
	register_conditions
} from './loader/conditions.ts';
import { ALIAS_ENV } from './loader/alias.ts';
import { set_internal_env } from './loader/internal-env.ts';
import type { AliasMap } from './loader/alias.ts';
import { SVELTE_ENV } from './loader/svelte.ts';
import type { SvelteOutput } from './loader/svelte.ts';
import { blame_command } from './blame/cli.ts';
import { mutate_command } from './mutation/cli.ts';
import { prove_command } from './prove/cli.ts';
import { contracts_command } from './contracts/cli.ts';
import { upgrade_command } from './upgrade/cli.ts';
import { upstream_command } from './upstream/cli.ts';
import { history_command } from './history/cli.ts';
import { gc_command } from './gc/cli.ts';
import { feel_command } from './models/cli.ts';
import type { CacheSummary } from './cache/index.ts';
import { receipt_command, registry_command, verify_receipt_command } from './receipt/cli.ts';
import { SPECS, deps_of } from './cli-args.ts';

/*
 * Every command that runs in the CLI's own process, and a child's `run` and `diff`. cli.ts loads
 * this module once the command line and the config are read, and only when the command runs
 * here: the parent of `heisenbench run` and `heisenbench diff` never loads it.
 *
 * Its imports are static, and loaded in one step before any registration or preload, as they
 * were when they were cli.ts's own: the counting runtime and the loaders are evaluated before
 * the config's `import` files run, so nothing a preload patches is captured by them.
 */

/** This process's HEISENBENCH_SUPERVISED (cli.ts took it out of `process.env`). */
let SUPERVISED: string | undefined;

/** `heisenbench verify`: every planted case of every layer; exit 1 when any fails. */
async function verify_command(flags: Map<string, string>): Promise<number> {
	needs_bench_repo('test/answer-key');
	const layers = flags.get('layers')?.split(',') as VerifyLayer[] | undefined;
	const bad = layers?.filter((l) => !VERIFY_LAYERS.includes(l));
	if (bad && bad.length > 0) {
		console.error(
			`heisenbench verify: unknown layer ${bad.join(', ')} (${VERIFY_LAYERS.join(', ')})`
		);
		return 2;
	}
	const rows = await run_verify({
		layers,
		filter: flags.get('filter'),
		jobs: flags.has('jobs') ? Number(flags.get('jobs')) : undefined,
		log: (r) =>
			console.log(`${r.pass ? 'pass' : 'FAIL'}  ${r.layer}/${r.name}  ${r.got}  (${r.ms} ms)`)
	});
	console.log('\n' + render_verify(rows, false));
	const md = flags.get('md');
	if (md) writeFileSync(md, render_verify(rows));
	const json = flags.get('json');
	if (json) writeFileSync(json, JSON.stringify(rows, null, '\t') + '\n');
	return rows.length > 0 && rows.every((r) => r.pass) ? 0 : 1;
}

/**
 * `heisenbench growth --recorded <dir>`: growth from a test run's recorded calls (growth/recorded.ts),
 * written as the report's `recorded_growth` section; `--md` writes the superlinear findings.
 */
async function recorded_growth_command(
	common: { root: string; deps: boolean | string[]; log: (l: string) => void },
	flags: Map<string, string>,
	info: { root: string; sha: string | null },
	out: string,
	num: (k: string) => number | undefined
): Promise<number> {
	const dir = flags.get('recorded')!;
	if (!(existsSync(dir) && statSync(dir).isDirectory()))
		throw new UsageError(`--recorded ${dir} is not a directory`);
	const modules = flags.get('modules');
	const alias = flags.get('alias');
	let records = read_record_dir(dir);
	if (alias !== undefined) {
		if (!existsSync(alias)) throw new UsageError(`--alias ${alias}: no such file`);
		records = alias_records(
			records,
			JSON.parse(readFileSync(alias, 'utf8')) as Record<string, string>
		);
	}
	const r = await run_recorded_growth({
		root: common.root,
		deps: common.deps,
		log: common.log,
		records,
		modules: modules === undefined ? undefined : new Set(modules.split(',').filter(Boolean)),
		cap: num('cap'),
		budget_steps: num('budget-steps'),
		odds: odds_options(flags)
	});
	write_section(out, 'recorded_growth', r, info);
	const md = render_recorded_growth(r);
	const md_out = flags.get('md');
	if (md_out) writeFileSync(md_out, md);
	console.log(md);
	return (r.failed ?? []).length > 0 ? 1 : 0;
}

/**
 * `--superlinear-odds 0.9` (the odds of quadratic or worse a growth finding needs) and
 * `--growth-prior file.json` (shape -> weight, in place of the default prior of growth/priors.ts).
 */
function odds_options(flags: Map<string, string>): OddsOptions {
	const out: OddsOptions = {};
	const bar = flags.get('superlinear-odds');
	if (bar !== undefined) {
		const v = Number(bar);
		if (!(v > 0 && v <= 1))
			throw new UsageError(
				`--superlinear-odds takes a number in (0, 1], not ${JSON.stringify(bar)}`
			);
		out.min_odds = v;
	}
	const file = flags.get('growth-prior');
	if (file !== undefined) {
		if (!existsSync(file)) throw new UsageError(`--growth-prior ${file}: no such file`);
		const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
		const prior = {} as ShapePrior;
		for (const s of SHAPES) prior[s] = 0;
		for (const [k, v] of Object.entries(raw)) {
			if (!SHAPES.includes(k as Shape))
				throw new UsageError(
					`--growth-prior: ${JSON.stringify(k)} is not a shape (${SHAPES.join(', ')})`
				);
			if (typeof v !== 'number' || !(v >= 0))
				throw new UsageError(`--growth-prior: ${k} takes a weight of 0 or more`);
			prior[k as Shape] = v;
		}
		if (!SHAPES.some((s) => prior[s] > 0))
			throw new UsageError('--growth-prior: every weight is 0');
		out.prior = prior;
	}
	return out;
}

/** `--cache dir [--cache-verify n]` (run, growth): incremental counting (cache/). */
function cache_option(flags: Map<string, string>): { dir: string; verify: number } | undefined {
	const dir = flags.get('cache');
	const verify = flags.has('cache-verify') ? Number(flags.get('cache-verify')) : 0;
	if (!(Number.isInteger(verify) && verify >= 0))
		throw new UsageError('--cache-verify takes a whole number of cases');
	if (flags.has('cache-verify') && dir === undefined)
		throw new UsageError('--cache-verify needs --cache <dir>');
	return dir === undefined ? undefined : { dir: resolve(dir), verify };
}

/** What the cache did, and every cache bug, loudly. */
function print_cache(c: CacheSummary, cmd: string): void {
	const checked =
		c.verified > 0
			? `, ${c.verified} reused case(s) counted again: ${c.mismatches.length === 0 ? 'the same' : `${c.mismatches.length} differ`}`
			: '';
	console.log(`cache    ${c.reused} reused, ${c.counted} counted${checked}`);
	for (const m of c.mismatches)
		console.error(`heisenbench ${cmd}: CACHE BUG: a reused case differs from its recount: ${m}`);
}

/**
 * A command, run in this process: the part of the CLI's `main` after the command line and the
 * config are read (cli.ts). `supervised`: this process's HEISENBENCH_SUPERVISED.
 */
export async function command_main(
	command: Command,
	positional: string[],
	flags: Map<string, string>,
	config: FoundConfig | null,
	supervised: string | undefined
): Promise<number> {
	SUPERVISED = supervised;
	const cmd: string = command;
	// the config's import, conditions and alias reach the commands that load code (those that
	// take --import and --conditions); a flag wins over its key
	const loads_code = SPECS[command].values.includes('import');
	const svelte = svelte_flag(flags.get('svelte'));
	conditions(
		flags.get('conditions') ?? (loads_code ? config?.conditions?.join(',') : undefined),
		svelte
	);
	if (loads_code && config?.alias !== undefined) alias(config.alias);
	if (flags.has('import')) await preload(flags.get('import')!.split(',').filter(Boolean), null);
	else if (loads_code && config !== null) await preload(config.import ?? [], config);
	if (cmd === 'run') {
		const deps = deps_of(flags.get('deps'), true);
		const source_from = flags.get('source-from');
		// the plain-build layers load the working tree's files, not the commit's
		if (source_from !== undefined && flags.has('measure'))
			throw new UsageError('--source-from counts only: it takes no --measure');
		const out = flags.get('out') ?? 'heisenbench-report.json';
		// --append onto a report: checked now, read again only once this run is counted (a big
		// report is not held through the run), and `out` is written once, merged, at the end
		const appending = flags.has('append') && existing_report_text(out) !== null;
		if (appending) read_report(out);
		const report = await run_benches({
			files: positional,
			root: flags.get('root'),
			out: appending ? undefined : out,
			deps,
			svelte,
			filter: flags.get('filter'),
			sha: flags.get('sha') ?? null,
			fresh: flags.get('state') !== 'shared',
			log: (l) => console.log(l),
			debug: flags.has('debug') || process.env.HEISENBENCH_DEBUG === '1',
			source_from,
			cache: cache_option(flags)
		});
		if (report.cache) print_cache(report.cache, 'run');
		await measure_run(report, positional, flags, appending ? null : out);
		if (appending) append_report(out, report);
		// one file of an isolated run: the parent says it when no file had a case
		const isolated = SUPERVISED === 'file';
		if (!isolated && report.cases.length === 0 && (report.load_errors ?? []).length === 0)
			console.error(
				'heisenbench run: no bench cases (no file calls bench(), or --filter matched none)'
			);
		const bad =
			report.cases.length === 0 ||
			(report.load_errors ?? []).length > 0 ||
			report.cases.some((c) => c.error !== null || c.measure?.errors !== undefined);
		// a child of run: its report is written whole (formal Result)
		send_result();
		return bad ? 1 : 0;
	}
	const measured = await measure_command(cmd, positional, flags);
	if (measured !== null) return measured;
	const app = await app_command(cmd, positional, flags);
	if (app !== null) return app;
	if (cmd === 'verify') return verify_command(flags);
	if (cmd === 'feel') return feel_command(positional, flags);
	if (cmd === 'contracts') return contracts_command(positional, flags);
	if (cmd === 'prove') return prove_command(positional, flags);
	const coverage = await coverage_command(cmd, positional, flags);
	if (coverage !== null) return coverage;
	if (cmd === 'diff') {
		const base = read_report(positional[0]);
		const pr = read_report(positional[1]);
		const repo = flags.get('repo');
		const base_sha = flags.get('base') ?? base.git.sha;
		const head_sha = flags.get('head') ?? pr.git.sha;
		const files =
			repo !== undefined && base_sha && head_sha
				? git_diff(resolve(repo), base_sha, head_sha)
				: null;
		const result = diff_reports(base, pr, { files });
		const sections = diff_sections(base, pr, files, odds_options(flags));
		const extra = render_sections(sections);
		const time = time_section(flags);
		const ranking = diff_ranking(result, base, pr, flags);
		const apps = app_diff_sections(result, base, pr, flags, ranking);
		const md =
			(apps ? apps + '\n' : '') +
			render_markdown(result) +
			(extra ? '\n' + extra : '') +
			(time ? '\n' + time : '');
		const out = flags.get('out');
		if (out) writeFileSync(out, md + '\n');
		else console.log(md);
		const json = flags.get('json');
		if (json)
			writeFileSync(
				json,
				JSON.stringify({ ...result, ...sections, ...(ranking ? { ranking } : {}) }, null, '\t') +
					'\n'
			);
		// a child of diff: its section and JSON are written whole (formal Result)
		send_result();
		return 0;
	}
	if (cmd === 'blame') {
		return blame_command(positional, flags, read_report, deps_of(flags.get('deps'), true));
	}
	if (cmd === 'mutate') {
		return mutate_command(positional, flags, read_report, deps_of(flags.get('deps'), true));
	}
	if (cmd === 'upgrade') {
		return upgrade_command(positional, flags, read_report, deps_of(flags.get('deps'), true));
	}
	if (cmd === 'upstream') return upstream_command(positional, flags);
	if (cmd === 'receipt') return receipt_command(positional, flags);
	if (cmd === 'verify-receipt') return verify_receipt_command(positional, flags);
	if (cmd === 'registry') return registry_command(positional, flags);
	if (cmd === 'history') return history_command(positional, flags);
	if (cmd === 'gc') return gc_command(flags);
	if (cmd === 'health' || cmd === 'growth' || cmd === 'search' || cmd === 'audit') {
		const root = flags.get('root') ?? process.cwd();
		const out = flags.get('out') ?? 'heisenbench-report.json';
		const common = {
			files: positional,
			root,
			filter: flags.get('filter'),
			// engine health stays on the project's own code: what V8 does with a dependency is not
			// the project's to fix
			deps: deps_of(flags.get('deps'), cmd !== 'health'),
			svelte,
			log: (l: string) => console.log(l)
		};
		const num = (k: string): number | undefined =>
			flags.has(k) ? Number(flags.get(k)) : undefined;
		const on_off = (k: string): boolean | undefined => {
			const v = flags.get(k);
			if (v === undefined) return undefined;
			if (v !== 'on' && v !== 'off') throw new UsageError(`--${k} takes on or off`);
			return v === 'on';
		};
		const info = { root, sha: flags.get('sha') ?? null };
		if (cmd === 'health') {
			const r = await engine_health({
				...common,
				warmup: num('warmup'),
				runs: num('runs'),
				check: flags.get('check') !== 'off'
			});
			write_section(out, 'engine', r, info);
			return r.cases.some((c) => c.error !== null) ? 1 : 0;
		}
		if (cmd === 'audit') {
			const sizes = flags.get('sizes')?.split(',').map(Number) ?? DEFAULT_SIZES;
			const existing = existing_report_text(out) !== null ? read_report(out) : null;
			const growth = reusable_growth(existing, sizes);
			if (growth) console.log(`audit   steps at every size from the growth section of ${out}`);
			const r = await run_audit({
				...common,
				sizes,
				scaled: flags.get('scaled') === 'on',
				repeats: num('repeats'),
				time_ms: num('time-ms'),
				growth
			});
			locate_findings(r, existing);
			write_section(out, 'audit', r, info);
			const md = flags.get('md');
			if (md) writeFileSync(md, render_audit(r) + '\n');
			return r.failed.length > 0 ? 1 : 0;
		}
		if (cmd === 'growth' && flags.has('recorded')) {
			return recorded_growth_command(common, flags, info, out, num);
		}
		if (cmd === 'growth') {
			if (positional.length === 0)
				throw new UsageError('which files? (none given, and no --recorded)');
			const sizes = flags.get('sizes')?.split(',').map(Number);
			const r = await run_growth({
				...common,
				sizes,
				cap: num('cap'),
				scaled: flags.get('scaled') === 'on',
				odds: odds_options(flags),
				cache: cache_option(flags)
			});
			if (r.cache) print_cache(r.cache, 'growth');
			write_section(out, 'growth', r, info);
			return (r.failed ?? []).length > 0 || r.cases.some((c) => c.error !== null) ? 1 : 0;
		}
		const schedule = flags.get('schedule');
		if (schedule !== undefined && schedule !== 'bandit' && schedule !== 'fixed')
			throw new UsageError('--schedule takes bandit or fixed');
		const r = await run_search({
			...common,
			schedule,
			evals: num('evals'),
			steps: num('budget-steps'),
			ms: num('budget-ms'),
			seed: num('seed'),
			size_factor: num('size-factor'),
			shrink: num('shrink'),
			flag: num('flag'),
			guided: on_off('guided'),
			regex: on_off('regex')
		});
		write_section(out, 'search', r, info);
		const md = flags.get('md');
		if (md) writeFileSync(md, render_search(r));
		return (r.failed ?? []).length > 0 || r.cases.some((c) => c.error !== null) ? 1 : 0;
	}
	if (cmd === 'dts') {
		const out = flags.get('out');
		if (!out) throw new UsageError('--out <file> is required');
		write_private_dts({
			files: positional.map((f) => resolve(f)),
			out: resolve(out),
			tsconfig: flags.get('tsconfig')
		});
		return 0;
	}
	throw new UsageError(`unknown command ${cmd}`);
}

/**
 * `--import a.ts,b.ts`: each file imported here, before any bench file, and added to
 * NODE_OPTIONS as `--import=<absolute path>`, so every process this one starts (health, time,
 * bytes and leak children, blame recounts) loads it first too. The same as setting
 * `NODE_OPTIONS=--import=./a.ts` by hand.
 *
 * `config`: the files are the config's `import` (absolute), and an error names the config file
 * and the key, like every other config error; null: they came with `--import`.
 */
async function preload(files: readonly string[], config: FoundConfig | null): Promise<void> {
	const named = (f: string): string => {
		if (config === null) return `--import ${f}`;
		const rel = relative(config.dir, f).split(sep).join('/');
		return `heisenbench: ${config.file}: import: ${rel.startsWith('..') || isAbsolute(rel) ? rel : `./${rel}`}`;
	};
	for (const f of files) {
		const abs = resolve(f);
		if (!existsSync(abs) || !statSync(abs).isFile())
			throw new UsageError(`${named(f)}: no such file`);
		if (/\s/.test(abs))
			throw new UsageError(`${named(f)}: a path with a space cannot go in NODE_OPTIONS`);
		await import(pathToFileURL(abs).href);
		const opts = process.env.NODE_OPTIONS ?? '';
		process.env.NODE_OPTIONS = `${opts} --import=${abs}`.trim();
	}
}

/**
 * `run --append`: the cases of the report already in `out` (the same commit and prices) kept next
 * to this run's (`now`), written to `out`, so a server run and a client run of one commit are one
 * report for `diff`. A case of the same bench file and name is this run's (another file's case of
 * that name stays); its other sections stay. The same
 * bytes as writing `now` to `out` and merging the file back: a key `now` holds as undefined is
 * one that file would not have, so the earlier report's value stays.
 */
function append_report(out: string, now: Report): void {
	const before = read_report(out);
	if (before.git.sha !== now.git.sha || before.prices.hash !== now.prices.hash)
		throw new UsageError(
			`--append: ${out} was counted at another commit or with other prices (it is left as it was); count both runs at one commit`
		);
	const keys = new Set(now.cases.map(case_key));
	const files = new Set([
		...now.cases.map((c) => c.file),
		...(now.load_errors ?? []).map((e) => e.file)
	]);
	const load_errors = [
		...(before.load_errors ?? []).filter((e) => !files.has(e.file)),
		...(now.load_errors ?? [])
	];
	const merged: Report = {
		...before,
		...(Object.fromEntries(Object.entries(now).filter(([, v]) => v !== undefined)) as Report),
		cases: [...before.cases.filter((c) => !keys.has(case_key(c))), ...now.cases]
	};
	if (load_errors.length > 0) merged.load_errors = load_errors;
	else delete merged.load_errors;
	write_json(out, merged);
	if (SUPERVISED !== 'file') console.log(`appended to ${out}: ${merged.cases.length} cases in all`);
}
/**
 * The config's `alias`: the code under test's imports resolved through it (loader/alias.ts), in
 * this process and, through HEISENBENCH_ALIAS and the resolve loader, every process it starts.
 */
function alias(map: AliasMap): void {
	if (Object.keys(map).length === 0) return;
	set_internal_env(ALIAS_ENV, JSON.stringify(map));
	register_alias(map);
}

/** `--svelte client|server`: the output `.svelte` files compile to, for this command (loader/svelte.ts). */
function svelte_flag(value: string | undefined): SvelteOutput | undefined {
	if (value === undefined) return undefined;
	if (value !== 'client' && value !== 'server')
		throw new UsageError(`--svelte takes client or server, not ${JSON.stringify(value)}`);
	set_internal_env(SVELTE_ENV, value);
	return value;
}

/**
 * `--conditions svelte,browser`: the export conditions the code under test resolves packages with
 * (loader/conditions.ts), in this process and in every process it starts (proc.ts adds the loader
 * to their NODE_OPTIONS, where it takes itself out again: the code under test never reads it).
 * Before `--import`, so a preload's own imports get them too. Client output adds `browser`, as a
 * browser bundle resolves: `svelte` is then Svelte's client runtime, where `mount` and `hydrate` work.
 */
function conditions(list: string | undefined, svelte: SvelteOutput | undefined): void {
	if (list !== undefined && parse_conditions(list).length === 0)
		throw new UsageError('--conditions takes names, like svelte,browser');
	const names = parse_conditions(
		[list ?? '', svelte === 'client' ? 'browser' : ''].filter(Boolean).join(',')
	);
	if (names.length === 0) return;
	set_internal_env(CONDITIONS_ENV, names.join(','));
	register_conditions(names);
}
