/**
 * The font size, in pixels, at which `text` set in the condensed display face keeps its longest
 * word within `width`, at most `max`. The card renderer wraps only at spaces, so the longest word
 * is what can overflow.
 */
export function fit(text: string, width: number, max: number): number {
	const longest = Math.max(...text.split(/\s+/).map((w) => w.length));
	// one character of the condensed face at weight 800 is about 0.34 of the size, measured on the
	// longest title word the site has (`heisenbench.config.ts`); 0.37 leaves room for wide letters
	return Math.min(max, Math.floor(width / (longest * 0.37)));
}
