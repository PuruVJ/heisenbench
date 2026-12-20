/**
 * Cuts the three faces the site ships into src/lib/fonts/ (committed: the site build never runs
 * this). Each face keeps the latin range its @font-face declares, the axes narrowed to what the
 * site uses, no hinting, and only the default shaping features plus `tnum`. Re-run after bumping a
 * font package:
 *
 *   pnpm fonts
 *
 * - Archivo, the display face: its width pinned at 62 (the most condensed cut), weights 600 to 800.
 * - Instrument Sans, the body: normal width, weights 400 to 650.
 * - JetBrains Mono, code and labels: weights 400 to 600.
 *
 * It also cuts the faces the share cards draw with into src/lib/og/fonts/. The card renderer reads
 * WOFF, not WOFF2, and one fixed weight per file, so each of those has every axis pinned.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import subsetFont from 'subset-font';

export const LATIN =
	'U+0000-00FF, U+0131, U+0152-0153, U+02C6, U+02DA, U+02DC, U+2000-206F, U+2190-2193, U+2212, U+2248, U+2260, U+2264-2265, U+0394, U+00D7, U+20AC, U+2122';

const FEATURES = ['ccmp', 'locl', 'mark', 'mkmk', 'kern', 'liga', 'clig', 'calt', 'rlig', 'tnum'];

const faces = [
	{
		source: '@fontsource-variable/archivo/files/archivo-latin-wdth-normal.woff2',
		out: 'archivo-condensed',
		axes: { wdth: 62, wght: { min: 600, max: 800, default: 700 } }
	},
	{
		source: '@fontsource-variable/instrument-sans/files/instrument-sans-latin-wdth-normal.woff2',
		out: 'instrument-sans',
		axes: { wdth: 100, wght: { min: 400, max: 650, default: 400 } }
	},
	{
		source: '@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2',
		out: 'jetbrains-mono',
		axes: { wght: { min: 400, max: 600, default: 400 } }
	}
];

// the share cards: the title face, the summary face, and the label face
const card_faces = [
	{ source: faces[0].source, out: 'archivo-condensed-800', axes: { wdth: 62, wght: 800 } },
	{ source: faces[1].source, out: 'instrument-sans-400', axes: { wdth: 100, wght: 400 } },
	{ source: faces[2].source, out: 'jetbrains-mono-500', axes: { wght: 500 } }
];

function text_of(range) {
	let text = '';
	for (const part of range.split(',')) {
		const [from, to = from] = part.trim().slice(2).split('-');
		for (let c = parseInt(from, 16); c <= parseInt(to, 16); c++) text += String.fromCodePoint(c);
	}
	return text;
}

const modules = new URL('../node_modules/', import.meta.url);
const out_dir = new URL('../src/lib/fonts/', import.meta.url);
await mkdir(out_dir, { recursive: true });
const text = text_of(LATIN);
for (const face of faces) {
	const source = await readFile(new URL(face.source, modules));
	const subset = await subsetFont(source, text, {
		targetFormat: 'woff2',
		variationAxes: face.axes,
		keepFeatures: FEATURES,
		noHinting: true
	});
	await writeFile(new URL(`${face.out}.woff2`, out_dir), subset);
	console.log(`${face.out.padEnd(20)} ${String(source.length).padStart(6)} → ${subset.length} B`);
}

const card_dir = new URL('../src/lib/og/fonts/', import.meta.url);
await mkdir(card_dir, { recursive: true });
for (const face of card_faces) {
	const source = await readFile(new URL(face.source, modules));
	const subset = await subsetFont(source, text, {
		targetFormat: 'woff',
		variationAxes: face.axes,
		keepFeatures: FEATURES,
		noHinting: true
	});
	await writeFile(new URL(`${face.out}.woff`, card_dir), subset);
	console.log(`${face.out.padEnd(22)} ${String(source.length).padStart(6)} → ${subset.length} B`);
}
