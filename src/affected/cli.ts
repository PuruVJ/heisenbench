import { resolve } from 'node:path';
import { send_result } from '../api/channel.ts';
import type { FoundConfig } from '../config.ts';
import { write_json } from '../json-out.ts';
import { UsageError } from '../usage.ts';
import { compute_affected } from './index.ts';
import type { AffectedReason, AffectedResult } from './types.ts';

/*
 * `heisenbench affected` in the child `affected()` starts (api/affected.ts): the answer computed,
 * written to `--out` whole, then printed: as JSON with `--json`, else one line per bench and
 * package and a count. The exit code is 0 whatever the states.
 */

/**
 * The command, given its flags and the keys the caller gave inline (api/affected.ts): only
 * those, never a config file, which each commit's own config gives (affected/index.ts).
 */
export function affected_main(flags: Map<string, string>, inline: FoundConfig | null): number {
	const base = flags.get('base');
	if (base === undefined) throw new UsageError('--base <rev> is required');
	const dir = resolve(flags.get('root') ?? process.cwd());
	const result = compute_affected({
		dir,
		base,
		head: flags.get('head') ?? 'HEAD',
		inline: {
			...(inline?.benches !== undefined && { benches: inline.benches }),
			...(inline?.alias !== undefined && { alias: inline.alias }),
			...(inline?.conditions !== undefined && { conditions: inline.conditions })
		}
	});
	const out = flags.get('out');
	if (out !== undefined) write_json(out, result);
	if (flags.has('json')) process.stdout.write(JSON.stringify(result, null, '\t') + '\n');
	else process.stdout.write(render_affected(result));
	send_result();
	return 0;
}

/** The text `heisenbench affected` prints without `--json`. */
export function render_affected(r: AffectedResult): string {
	const lines: string[] = [];
	const width = 11;
	for (const b of r.benches) {
		const first = b.reasons[0];
		lines.push(
			`${b.state.padEnd(width)}${b.file}${first ? `  ${reason_text(first)}` : ''}${
				b.reasons.length > 1 ? ` (+${b.reasons.length - 1} more)` : ''
			}`
		);
	}
	for (const p of r.packages) {
		const first = p.reasons[0];
		lines.push(
			`${p.state.padEnd(width)}package ${p.name}${p.dir === p.name ? '' : ` (${p.dir === '' ? '.' : p.dir})`}${
				first ? `  ${reason_text(first)}` : ''
			}${p.reasons.length > 1 ? ` (+${p.reasons.length - 1} more)` : ''}`
		);
	}
	for (const u of r.unreached) lines.push(`${'unreached'.padEnd(width)}${u.path}  ${u.why}`);
	const count = (list: readonly { state: string }[], state: string): number =>
		list.filter((x) => x.state === state).length;
	const of = (list: readonly { state: string }[], noun: string): string =>
		`${count(list, 'affected')} of ${list.length} ${noun} affected, ${count(list, 'unknown')} unknown`;
	lines.push(
		`${of(r.benches, 'benches')}; ${of(r.packages, 'packages')}; ${r.unreached.length} changed file(s) unreached; ${
			r.complete ? 'complete' : 'not complete'
		} (${r.changes.length} changed file(s) from ${r.mergeBase.slice(0, 12)} to ${r.head.sha.slice(0, 12)})`
	);
	return lines.join('\n') + '\n';
}

/** One reason, in a line. */
export function reason_text(r: AffectedReason): string {
	const through = r.chain.length > 1 ? `, through ${r.chain.join(' > ')}` : '';
	switch (r.kind) {
		case 'changed':
			return `${r.file} ${r.status}${r.from ? ` from ${r.from}` : ''}`;
		case 'imports':
			return `${r.file} ${r.status}${through}${r.side === 'base' ? ' (at the base)' : ''}`;
		case 'resolution':
			return `${JSON.stringify(r.specifier)} in ${r.file}:${r.line} went to ${r.base ?? 'nothing seen'}, now ${r.head ?? 'nothing seen'}${through}`;
		case 'manifest':
			return `${r.manifest}: ${r.fields.join(', ')}${through}`;
		case 'lockfile':
			return `${r.lockfile} changed, and ${r.chain[r.chain.length - 1]} imports ${r.package}${through}`;
		case 'config':
			return `${r.file} changed`;
		case 'unknown':
			return `${r.file}:${r.line}: ${r.why}${through}`;
	}
}
