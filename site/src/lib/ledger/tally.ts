/**
 * Tally marks drawn like a pen does them: each stroke leans a little, bows a little, lands heavier
 * than it lifts, and every fifth one strikes through the four before it. Every wobble comes from
 * sfc32 (random.ts), so a tally of 7 looks the same on every page and every load.
 *
 * Coordinates are in a box one unit tall; the caller scales. A gate of five is about 0.78 wide.
 */
import { sfc32 } from './random.ts';

export type Stroke = { d: string; strike: boolean };

const GAP = 0.15; // between strokes in a gate
const GATE = 0.78; // from one gate to the next

/** One stroke as a closed outline: a bowed centreline, wide where the pen lands, thin where it lifts. */
function stroke(
	r: () => number,
	x0: number,
	y0: number,
	x1: number,
	y1: number,
	w: number
): string {
	const dx = x1 - x0;
	const dy = y1 - y0;
	const len = Math.hypot(dx, dy);
	const nx = -dy / len;
	const ny = dx / len;
	const bow = (r() - 0.5) * 0.06;
	const land = w * (1.05 + r() * 0.35);
	const lift = w * (0.35 + r() * 0.25);
	const N = 7;
	const left: string[] = [];
	const right: string[] = [];
	const halves: number[] = [];
	for (let i = 0; i <= N; i++) {
		const t = i / N;
		const b = 4 * t * (1 - t) * bow;
		const cx = x0 + dx * t + nx * b;
		const cy = y0 + dy * t + ny * b;
		// a little grain along the edge, so the outline is never a clean line
		const half = (land + (lift - land) * t) / 2 + (r() - 0.5) * w * 0.12;
		halves.push(half);
		left.push(`${(cx + nx * half).toFixed(3)} ${(cy + ny * half).toFixed(3)}`);
		right.push(`${(cx - nx * half).toFixed(3)} ${(cy - ny * half).toFixed(3)}`);
	}
	// round ends, the way ink pools where a pen lands and lifts
	const h0 = halves[0].toFixed(3);
	const h1 = halves[N].toFixed(3);
	const back = right.reverse();
	return `M${left.join('L')}A${h1} ${h1} 0 0 1 ${back[0]}L${back.join('L')}A${h0} ${h0} 0 0 1 ${left[0]}Z`;
}

/**
 * The strokes of a tally of `n`, and how wide it is. `seed` picks the hand: two tallies with one
 * seed are drawn alike.
 */
export function tally(
	n: number,
	seed = 0xabac,
	weight = 0.075
): { strokes: Stroke[]; width: number } {
	const r = sfc32(seed);
	const strokes: Stroke[] = [];
	let width = 0;
	for (let i = 0; i < n; i++) {
		const gate = Math.floor(i / 5);
		const k = i % 5;
		const gx = gate * GATE;
		if (k < 4) {
			const x = gx + 0.06 + k * GAP + (r() - 0.5) * 0.03;
			const lean = (r() - 0.35) * 0.07;
			const top = 0.06 + r() * 0.06;
			const bottom = 0.94 - r() * 0.06;
			strokes.push({ d: stroke(r, x + lean, top, x - lean, bottom, weight), strike: false });
			width = Math.max(width, x + 0.08);
		} else {
			const y0 = 0.7 + r() * 0.12;
			const y1 = 0.2 + r() * 0.12;
			strokes.push({
				d: stroke(r, gx - 0.02, y0, gx + 0.06 + 3 * GAP + 0.1, y1, weight * 1.05),
				strike: true
			});
		}
	}
	return { strokes, width: Math.max(width, 0.2) };
}
