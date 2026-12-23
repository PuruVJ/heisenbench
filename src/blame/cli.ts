import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { diff_reports } from '../diff/index.ts';
import { git_diff } from '../diff/git.ts';
import type { Report } from '../report.ts';
import { UsageError } from '../usage.ts';
import {
	BLAME_BUDGET_MS,
	BLAME_MAX_RECOUNTS,
	BLAME_SCHEMA,
	BLAME_TOLERANCE,
	blame_regressions,
	regressed_split
} from './index.ts';
import type { BlameResult } from './index.ts';
import { render_blame } from './markdown.ts';
import { load_weights_list } from '../weight/weights.ts';

/**
 * `heisenbench blame <base.json> <pr.json> --root <dir>`: the hunks of the PR that made its
 * regressed cases slower. The root is the PR's checkout, installed (never written to); the repo
 * (default: the root) has both commits.
 */
export async function blame_command(
	positional: string[],
	flags: Map<string, string>,
	read_report: (path: string) => Report,
	deps: boolean | string[]
): Promise<number> {
	const base = read_report(positional[0]);
	const pr = read_report(positional[1]);
	const root = flags.get('root');
	if (root === undefined)
		throw new UsageError('--root <dir> (the PR checkout, installed) is required');
	const repo = resolve(flags.get('repo') ?? root);
	const base_sha = flags.get('base') ?? base.git.sha;
	const head_sha = flags.get('head') ?? pr.git.sha;
	if (!base_sha || !head_sha)
		throw new UsageError('--base and --head are required (the reports name no commit)');
	const num = (k: string) => (flags.has(k) ? Number(flags.get(k)) : undefined);
	const diff = diff_reports(base, pr, { files: git_diff(repo, base_sha, head_sha) });
	const split = regressed_split(diff, pr, { min_ratio: num('min-ratio') });
	const filter = flags.get('filter');
	const wanted = (name: string) => !filter || name.includes(filter);
	const cases = split.cases.filter((c) => wanted(c.name));
	const ambiguous = split.ambiguous.filter(wanted);
	const paths_file = flags.get('paths');
	const paths = paths_file
		? readFileSync(paths_file, 'utf8')
				.split('\n')
				.map((l) => l.trim())
				.filter(Boolean)
		: null;
	if (ambiguous.length > 0) {
		const n = ambiguous.length;
		console.log(
			`heisenbench blame: ${n} regressed case${n === 1 ? '' : 's'} could not be placed on one bench file (more than one has a case of that name): ${ambiguous.map((a) => `\`${a}\``).join(', ')}; nothing was blamed for ${n === 1 ? 'it' : 'them'}`
		);
	}
	if (cases.length === 0 && ambiguous.length === 0) {
		console.log('heisenbench blame: no case got slower past the threshold; nothing to blame');
		return 0;
	}
	if (cases.length === 0) {
		// nothing to recount: the result says only what was not blamed
		write_result(flags, {
			schema: BLAME_SCHEMA,
			base: base_sha,
			head: head_sha,
			tolerance: BLAME_TOLERANCE,
			budget: {
				recounts: num('max-recounts') ?? BLAME_MAX_RECOUNTS,
				ms: num('budget-ms') ?? BLAME_BUDGET_MS
			},
			units: [],
			cases: [],
			groups: [],
			spent: { recounts: 0, reused: 0, ms: 0 },
			exhausted: false,
			recounts: [],
			ambiguous
		});
		return 0;
	}
	const result = await blame_regressions({
		repo,
		root,
		base: base_sha,
		head: head_sha,
		cases,
		paths,
		prefix: pr.git.prefix,
		deps,
		max_recounts: num('max-recounts'),
		budget_ms: num('budget-ms'),
		jobs: num('jobs'),
		work: flags.get('work'),
		// the same weights `heisenbench diff --weights` ranks by: the change gets its real cost
		weights: flags.has('weights') ? load_weights_list(flags.get('weights')!) : null,
		requests_per_day: num('requests-per-day'),
		log: (l) => console.log(l)
	});
	write_result(flags, ambiguous.length > 0 ? { ...result, ambiguous } : result);
	return 0;
}

/** The markdown to `--md` (or stdout) and the JSON to `--out`. */
function write_result(flags: Map<string, string>, result: BlameResult): void {
	const md = render_blame(result);
	const out = flags.get('md');
	if (out) writeFileSync(out, md);
	else console.log('\n' + md);
	const json = flags.get('out');
	if (json) writeFileSync(json, JSON.stringify(result, null, '\t') + '\n');
}
