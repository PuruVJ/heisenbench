/**
 * A smudged pencil reading: a short scribble that lands somewhere different on every row, the way
 * a stopwatch reading does. It stands in for a time, so no number gets made up. Seeded (random.ts),
 * so row 4 smudges the same way for everyone.
 */
import { sfc32 } from '#lib/ledger/random.ts';

export function smudge(row: number): { d: string; x: number; w: number } {
	const r = sfc32(0xabac + row * 7919);
	const x = 4 + r() * 46;
	const w = 30 + r() * 26;
	const pts: string[] = [];
	const n = 9;
	for (let i = 0; i <= n; i++) {
		const t = i / n;
		const px = x + w * t;
		const py = 12 + Math.sin(t * Math.PI * (3 + r() * 2)) * (3 + r() * 3);
		pts.push(`${px.toFixed(1)} ${py.toFixed(1)}`);
	}
	return { d: `M${pts.join('L')}`, x, w };
}
