import { readFileSync } from 'node:fs';
import { REPORT_SCHEMA, report_of } from './report.ts';
import type { Report } from './report.ts';
import { ReportError } from './usage.ts';

/** An heisenbench report from a file, or a clear error (a {@link ReportError}). */
export function read_report(path: string): Report {
	let r: unknown;
	try {
		r = JSON.parse(readFileSync(path, 'utf8'));
	} catch {
		throw new ReportError(`${path} is not JSON`);
	}
	return checked_report(r, path);
}

/** `value` as a report (an older schema brought up to date), or an error naming `what`. */
export function checked_report(value: unknown, what: string): Report {
	const rep = report_of(value);
	if (rep === null)
		throw new ReportError(`${what} is not an heisenbench report (no "schema": "${REPORT_SCHEMA}")`);
	if (!Array.isArray(rep.cases)) throw new ReportError(`${what} has no cases`);
	return rep;
}

/**
 * `run --append`: the cases of `before` (the same commit and prices) kept next to `now`'s. A case
 * of the same name is `now`'s; a file `now` counted or failed to load drops `before`'s load
 * error for it; every other key `now` holds replaces `before`'s, and a key `now` holds as
 * undefined keeps `before`'s value. Null when the two were counted at another commit or with
 * other prices.
 */
export function append_cases(before: Report, now: Report): Report | null {
	if (before.git.sha !== now.git.sha || before.prices.hash !== now.prices.hash) return null;
	const names = new Set(now.cases.map((c) => c.name));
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
		cases: [...before.cases.filter((c) => !names.has(c.name)), ...now.cases]
	};
	if (load_errors.length > 0) merged.load_errors = load_errors;
	else delete merged.load_errors;
	return merged;
}
