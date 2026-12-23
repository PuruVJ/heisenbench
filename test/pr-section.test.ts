import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SECTION_MARKER } from '../src/diff/markdown.ts';
import type { MarkdownBlock, MarkdownBlockName } from '../src/diff/markdown.ts';
import type { FileEnd } from '../src/pr/merge.ts';
import { MIN_MAX_CHARS, render_section } from '../src/pr/section.ts';
import type { SectionHead } from '../src/pr/section.ts';

/*
 * `section.md` of `pr` (src/pr/section.ts): the diff's blocks under `pr`'s own lines, capped, and
 * a cut always said.
 */

const TITLE: MarkdownBlock = {
	name: 'title',
	lines: [SECTION_MARKER, '### Heisenbench: steps per function', '']
};

function table(name: MarkdownBlockName, rows: number, width = 40): MarkdownBlock {
	const lines = [`${name}:`, '', '| Case | Δ |', '| --- | ---: |'];
	for (let i = 1; i <= rows; i++) lines.push(`| ${name} row ${i} ${'x'.repeat(width)} | +${i} |`);
	lines.push('');
	return { name, lines };
}

function head(files: FileEnd[] = []): SectionHead {
	return {
		base: { ref: 'origin/main', sha: 'a'.repeat(40) },
		head: { ref: 'HEAD', sha: 'b'.repeat(40), dirty: false },
		selection: { mode: 'affected', why: 'the ones this change reaches', run: 3, total: 9 },
		files,
		no_diff: null
	};
}

const BLOCKS = [
	TITLE,
	table('changes', 60),
	table('where', 60),
	table('packages', 60),
	{ name: 'measure' as const, lines: [`**Leaks**: ${'m'.repeat(2_000)}`, ''] },
	{ name: 'notes' as const, lines: ['New cases: `n`', ''] }
];

test('a section under the cap has every block, in the order of importance, and no cut notice', () => {
	const s = render_section(head(), BLOCKS, 60_000);
	assert.deepEqual([s.cut, s.rows_dropped], [[], 0]);
	assert.ok(!s.markdown.includes('Cut to fit'));
	const at = (t: string) => s.markdown.indexOf(t);
	assert.ok(
		s.markdown.startsWith(
			`${SECTION_MARKER}\n### Heisenbench: steps per function\n\nBase \`aaaaaaa\` (\`origin/main\`) → head \`bbbbbbb\`.\nRan 3 of 9 bench files: the ones this change reaches.\n`
		)
	);
	assert.ok(at('changes:') < at('New cases') && at('New cases') < at('where:'));
	assert.ok(at('where:') < at('packages:') && at('packages:') < at('**Leaks**'));
	assert.equal(s.chars, s.markdown.length);
});

test('over the cap, whole blocks go from the bottom first, and the section says which', () => {
	const full = render_section(head(), BLOCKS, 60_000).markdown.length;
	const s = render_section(head(), BLOCKS, Math.max(MIN_MAX_CHARS, full - 20));
	assert.ok(s.chars <= s.max_chars);
	assert.deepEqual(s.cut, ['measure']);
	assert.match(
		s.markdown,
		/> Cut to fit [\d,]+ characters: left out bytes, leaks and time\. Everything is in result\.json\./
	);
});

test('the last block left out comes back with rows dropped from its end, and the notice says how many', () => {
	const big = [TITLE, table('changes', 200, 60), table('where', 200, 60)];
	const s = render_section(head(), big, MIN_MAX_CHARS * 3);
	assert.ok(s.chars <= s.max_chars, `${s.chars} > ${s.max_chars}`);
	assert.deepEqual(s.cut, ['where']);
	assert.equal(s.rows_from, 'changes');
	assert.ok(s.rows_dropped > 0);
	assert.ok(s.markdown.includes('| changes row 1 '));
	assert.ok(!s.markdown.includes('| changes row 200 '));
	assert.ok(
		s.markdown.includes(
			`left out Where; dropped the last ${s.rows_dropped} rows of the case and function tables.`
		)
	);
	// one more row would not have fitted
	const kept = s.markdown.split('\n').filter((l) => l.startsWith('| changes row')).length;
	assert.equal(kept, 200 - s.rows_dropped);
});

test('a table whose every row is dropped loses its header too', () => {
	const two: MarkdownBlock = {
		name: 'changes',
		lines: [
			'| A |',
			'| --- |',
			...Array.from({ length: 30 }, (_, i) => `| a${i} ${'y'.repeat(200)} |`),
			'',
			'| B |',
			'| --- |',
			...Array.from({ length: 30 }, (_, i) => `| b${i} ${'y'.repeat(200)} |`)
		]
	};
	const s = render_section(head(), [TITLE, two], MIN_MAX_CHARS);
	assert.ok(s.chars <= s.max_chars);
	assert.ok(s.rows_dropped >= 30, 'expected all of table B gone');
	assert.ok(!s.markdown.includes('| B |'), 'the header of an empty table was left');
	assert.ok(s.markdown.includes('| A |'));
});

test('never over the cap, never silent: every cap from the smallest up', () => {
	const big = [
		TITLE,
		...BLOCKS.slice(1).map((b) => (b.name === 'changes' ? table('changes', 400, 80) : b))
	];
	for (let max = MIN_MAX_CHARS; max <= 60_000; max += 1_237) {
		const s = render_section(head(), big, max);
		assert.ok(s.chars <= max, `${s.chars} > ${max}`);
		const lost = s.cut.length > 0 || s.rows_dropped > 0;
		assert.equal(s.markdown.includes('> Cut to fit'), lost, `cap ${max}`);
	}
});

test('pr’s own lines fit in the smallest cap, with any number of files not counted and long names', () => {
	const long = 'z'.repeat(5_000);
	const files: FileEnd[] = Array.from({ length: 500 }, (_, i) => ({
		file: `${long}${i}.bench.ts`,
		side: i % 2 ? 'head' : 'base',
		status: (['failed', 'stopped', 'budget'] as const)[i % 3],
		error: long
	}));
	const h: SectionHead = {
		...head(files),
		base: { ref: long, sha: 'a'.repeat(40) },
		selection: { mode: 'all', why: long, run: 500, total: 500 },
		no_diff: long
	};
	const s = render_section(h, [TITLE, table('changes', 50)], MIN_MAX_CHARS);
	assert.ok(s.chars <= MIN_MAX_CHARS, `${s.chars}`);
	assert.ok(s.markdown.includes('**Not counted** (500 files; the comparison leaves them out):'));
	assert.ok(s.markdown.includes('- and 490 more, in result.json'));
});

test('a cap below the smallest is refused', () => {
	assert.throws(() => render_section(head(), BLOCKS, MIN_MAX_CHARS - 1), /maxChars must be/);
	assert.throws(() => render_section(head(), BLOCKS, 6000.5), /maxChars must be/);
});

test('a section exactly at the cap is not cut', () => {
	const full = render_section(head(), BLOCKS, 60_000);
	const s = render_section(head(), BLOCKS, full.chars);
	assert.deepEqual([s.cut, s.rows_dropped, s.markdown], [[], 0, full.markdown]);
});

test('rows that bring a block back to exactly the cap are kept', () => {
	const big = [TITLE, table('changes', 200, 60), table('where', 200, 60)];
	const first = render_section(head(), big, MIN_MAX_CHARS * 3);
	assert.ok(first.rows_dropped > 0);
	// the notice names the cap: both caps have as many digits, so the section is as long
	assert.equal(String(first.chars).length, String(MIN_MAX_CHARS * 3).length);
	const s = render_section(head(), big, first.chars);
	assert.deepEqual([s.chars, s.rows_dropped], [first.chars, first.rows_dropped]);
});

test('a long name is clipped between characters, never inside an emoji', () => {
	// a ref of emoji (two UTF-16 units each): every cut point falls on or after one
	for (const pad of ['', 'a']) {
		const h: SectionHead = {
			...head(),
			base: { ref: pad + '😀'.repeat(400), sha: 'a'.repeat(40) }
		};
		const line = render_section(h, [TITLE], MIN_MAX_CHARS)
			.markdown.split('\n')
			.find((l) => l.startsWith('Base '))!;
		assert.ok(line.includes('...'), line);
		assert.ok(line.isWellFormed(), `a lone surrogate in: ${JSON.stringify(line.slice(-40))}`);
	}
});
