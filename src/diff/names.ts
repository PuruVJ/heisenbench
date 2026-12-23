import { case_namer } from '../cases.ts';
import type { CaseRef, DiffResult } from './index.ts';

/**
 * How the PR comment names the cases of a diff (cases.ts `case_namer`): by name, or `file > name`
 * where two bench files of the diff have a case of that name.
 */
export function diff_case_namer(d: DiffResult): (c: CaseRef) => string {
	const m = d.measure;
	return case_namer([
		...d.cases,
		...d.failed_cases,
		...d.missing_cases.base,
		...d.missing_cases.pr,
		...(d.summary ?? []),
		...(d.did_not_run?.base ?? []).flatMap((n) => n.cases.map((name) => ({ file: n.file, name }))),
		...(d.did_not_run?.pr ?? []).flatMap((n) => n.cases.map((name) => ({ file: n.file, name }))),
		...(m?.leaks ?? []).map((l) => ({ file: l.file, name: l.case })),
		...(m?.notes ?? []).map((n) => ({ file: n.file, name: n.case })),
		...(m?.time_led_cases ?? [])
	]);
}
