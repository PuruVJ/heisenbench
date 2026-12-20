/**
 * The random numbers behind every hand-drawn mark on the site. It is the same generator Heisenbench
 * uses inside its measuring window (sfc32, seed 0xabac, twelve draws thrown away first: see
 * `reset()` in src/runtime/determinism.ts of the engine). So the marks are "random", and still the
 * same for every visitor on every load, which is the whole point of the engine.
 */
export function sfc32(seed = 0xabac): () => number {
	const s = new Uint32Array([seed, 0x9e3779b9, 0x243f6a88, 1]);
	const next = () => {
		const t = (((s[0] + s[1]) >>> 0) + s[3]) >>> 0;
		s[3] = (s[3] + 1) >>> 0;
		s[0] = s[1] ^ (s[1] >>> 9);
		s[1] = (s[2] + (s[2] << 3)) >>> 0;
		s[2] = (s[2] << 21) | (s[2] >>> 11);
		s[2] = (s[2] + t) >>> 0;
		return t / 4294967296;
	};
	for (let i = 0; i < 12; i++) next();
	return next;
}
