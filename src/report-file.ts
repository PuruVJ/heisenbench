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
