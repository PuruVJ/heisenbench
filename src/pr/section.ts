import { SECTION_MARKER } from '../diff/markdown.ts';
import type { MarkdownBlock, MarkdownBlockName } from '../diff/markdown.ts';
import { code } from '../md.ts';
import type { FileEnd } from './merge.ts';

/*
 * `section.md` of `pr`: the diff's section with what `pr` ran on top, capped so it fits in a PR
 * comment. The cap is never silent: a cut section says what it left out.
 *
 * The order is the order of importance, and the cut takes from the bottom:
 *   1. the title and `pr`'s own lines (the trees, what ran, the files not counted): never cut;
 *   2. the case and function tables (`changes`);
 *   3. unstable, failed, renamed, not run, new and removed cases (`notes`);
 *   4. the lines (`where`);
 *   5. the packages (`packages`);
 *   6. bytes, leaks and time (`measure`).
 * Whole blocks go first, from the bottom, until the rest fits. Then the last block left out comes
 * back with rows dropped from its end, if some of it fits.
 */

/** GitHub allows 65,536 characters in a comment: this leaves room for the rest of it. */
export const DEFAULT_MAX_CHARS = 60_000;

/** The smallest cap: `pr`'s own lines always fit in it (they are capped below). */
export const MIN_MAX_CHARS = 5_000;

/** Files not counted, listed by name in the section at most; the rest are in result.json. */
const MAX_FILE_ROWS = 10;
/** An error is cut to this many characters in the section (whole in result.json). */
const MAX_ERROR_CHARS = 160;
/** A ref is cut to this many characters in the section. */
const MAX_REF_CHARS = 60;

/** The order blocks are kept in, most important first. */
const ORDER: readonly MarkdownBlockName[] = ['changes', 'notes', 'where', 'packages', 'measure'];

const WORDS: Readonly<Record<MarkdownBlockName, string>> = {
	title: 'the title',
	changes: 'the case and function tables',
	notes: 'the case notes',
	where: 'Where',
	packages: 'packages',
	measure: 'bytes, leaks and time'
};

/** What `pr` says above the diff. */
export interface SectionHead {
	readonly base: { readonly ref: string; readonly sha: string };
	readonly head: { readonly ref: string; readonly sha: string; readonly dirty: boolean };
	/** `affected`: only the bench files the change reaches; `all`: every one, and why. */
	readonly selection: {
		readonly mode: 'affected' | 'all';
		readonly why: string;
		/** Bench files run (on either side). */
		readonly run: number;
		/** Bench files there are (on either side). */
		readonly total: number;
	};
	/** Every job's end, both sides. */
	readonly files: readonly FileEnd[];
	/** Why there is no comparison (a side wrote no report), or null. */
	readonly no_diff: string | null;
}

/** What {@link render_section} gives. */
export interface Section {
	readonly markdown: string;
	/** The characters in `markdown` (JavaScript string length: UTF-16 code units). */
	readonly chars: number;
	readonly max_chars: number;
	/** Blocks left out whole, in the order they were left out. */
	readonly cut: readonly MarkdownBlockName[];
	/** Table rows dropped from the end of the last block kept, and which block. */
	readonly rows_dropped: number;
	readonly rows_from: MarkdownBlockName | null;
}

function clip(s: string, n: number): string {
	const one = s.replace(/\s+/g, ' ').trim();
	if (one.length <= n) return one;
	// @why never half of a surrogate pair (an emoji): a lone one is not valid text
	// (test: pr-section.test.ts › a long name is clipped between characters, never inside an emoji)
	let end = n - 3;
	const last = one.charCodeAt(end - 1);
	if (last >= 0xd800 && last <= 0xdbff) end--;
	return `${one.slice(0, end)}...`;
}

function short(sha: string): string {
	return sha.slice(0, 7);
}

/** `pr`'s own lines: never cut, and bounded (MAX_FILE_ROWS, MAX_ERROR_CHARS, MAX_REF_CHARS). */
function head_lines(h: SectionHead): string[] {
	const lines = [
		`Base ${code(short(h.base.sha))} (${code(clip(h.base.ref, MAX_REF_CHARS))}) → head ${code(short(h.head.sha))}${h.head.dirty ? ', with changes not committed' : ''}.`,
		h.selection.mode === 'affected'
			? `Ran ${h.selection.run} of ${h.selection.total} bench files: ${clip(h.selection.why, MAX_ERROR_CHARS)}.`
			: `Ran all ${h.selection.total} bench files: ${clip(h.selection.why, MAX_ERROR_CHARS)}.`,
		''
	];
	const bad = h.files.filter(
		(f) => f.status === 'failed' || f.status === 'stopped' || f.status === 'budget'
	);
	if (bad.length > 0) {
		lines.push(
			`**Not counted** (${bad.length} file${bad.length === 1 ? '' : 's'}; the comparison leaves them out):`,
			''
		);
		for (const f of bad.slice(0, MAX_FILE_ROWS))
			lines.push(
				`- ${f.side} ${code(clip(f.file, MAX_ERROR_CHARS))}: ${f.status}${f.error ? `, ${clip(f.error, MAX_ERROR_CHARS)}` : ''}`
			);
		if (bad.length > MAX_FILE_ROWS)
			lines.push(`- and ${bad.length - MAX_FILE_ROWS} more, in result.json`);
		lines.push('');
	}
	if (h.no_diff !== null) lines.push(`No comparison: ${clip(h.no_diff, MAX_ERROR_CHARS)}.`, '');
	return lines;
}

const is_row = (line: string): boolean => line.startsWith('|');
const is_rule = (line: string): boolean => /^\|(\s*:?-+:?\s*\|)+\s*$/.test(line);

/**
 * `lines` with its last `n` table rows taken out (a header and rule left with no row go too).
 * Null when it has fewer than `n + 1` rows: some row must stay.
 */
function drop_rows(lines: readonly string[], n: number): string[] | null {
	const rows: number[] = [];
	for (let i = 0; i < lines.length; i++)
		if (is_row(lines[i]!) && !is_rule(lines[i]!) && !is_rule(lines[i + 1] ?? '')) rows.push(i);
	if (rows.length <= n) return null;
	const gone = new Set(rows.slice(rows.length - n));
	const kept = lines.filter((_, i) => !gone.has(i));
	// a table whose rows are all gone: its header and rule go too
	const out: string[] = [];
	for (let i = 0; i < kept.length; i++) {
		if (is_row(kept[i]!) && is_rule(kept[i + 1] ?? '') && !is_row(kept[i + 2] ?? '')) {
			i++;
			continue;
		}
		out.push(kept[i]!);
	}
	return out;
}

function notice(
	max: number,
	cut: readonly MarkdownBlockName[],
	rows: number,
	from: MarkdownBlockName | null
): string {
	const parts: string[] = [];
	if (cut.length > 0) parts.push(`left out ${cut.map((b) => WORDS[b]).join(', ')}`);
	if (rows > 0 && from !== null)
		parts.push(`dropped the last ${rows} row${rows === 1 ? '' : 's'} of ${WORDS[from]}`);
	return `> Cut to fit ${max.toLocaleString('en-US')} characters: ${parts.join('; ')}. Everything is in result.json.`;
}

/**
 * `section.md`: the diff's blocks (null when there is no comparison) under `pr`'s own lines, at
 * most `max_chars` characters (see the top of this file). Without the last newline, as `diff`'s
 * markdown.
 */
export function render_section(
	head: SectionHead,
	blocks: readonly MarkdownBlock[] | null,
	max_chars: number = DEFAULT_MAX_CHARS
): Section {
	if (!(Number.isInteger(max_chars) && max_chars >= MIN_MAX_CHARS))
		throw new RangeError(`maxChars must be a whole number of at least ${MIN_MAX_CHARS}`);
	const by = new Map((blocks ?? []).map((b) => [b.name, b.lines]));
	const title = by.get('title') ?? [SECTION_MARKER, '### Heisenbench: steps per function', ''];
	const fixed = [...title, ...head_lines(head)];
	let kept: Array<{ name: MarkdownBlockName; lines: readonly string[] }> = ORDER.filter(
		(n) => (by.get(n)?.length ?? 0) > 0
	).map((n) => ({ name: n, lines: by.get(n)! }));
	const text = (
		ks: typeof kept,
		cut: readonly MarkdownBlockName[],
		rows: number,
		from: MarkdownBlockName | null
	): string =>
		[
			...fixed,
			...(cut.length > 0 || rows > 0 ? [notice(max_chars, cut, rows, from), ''] : []),
			...ks.flatMap((k) => k.lines)
		].join('\n');
	const cut: MarkdownBlockName[] = [];
	let md = text(kept, cut, 0, null);
	while (md.length > max_chars && kept.length > 0) {
		cut.unshift(kept.pop()!.name);
		md = text(kept, cut, 0, null);
	}
	let rows_dropped = 0;
	let rows_from: MarkdownBlockName | null = null;
	if (cut.length > 0) {
		// the last block left out comes back with rows dropped from its end, if some of it fits
		const back = cut[0]!;
		const lines = by.get(back)!;
		for (let n = 1; ; n++) {
			const fewer = drop_rows(lines, n);
			if (fewer === null) break;
			const tried = text([...kept, { name: back, lines: fewer }], cut.slice(1), n, back);
			if (tried.length <= max_chars) {
				kept = [...kept, { name: back, lines: fewer }];
				cut.shift();
				rows_dropped = n;
				rows_from = back;
				md = tried;
				break;
			}
		}
	}
	return { markdown: md, chars: md.length, max_chars, cut, rows_dropped, rows_from };
}
