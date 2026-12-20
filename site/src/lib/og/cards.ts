/**
 * The share cards: the picture a link to the site shows in a chat or a feed. Each is a Svelte
 * component the build draws into a 1200 × 630 PNG, one per prerendered page, so the Worker never
 * draws one. Call them while a page renders on the server.
 */

/** What a doc page's card shows. */
export type DocCardProps = { title: string; section: string; summary: string };

/** The card for one doc page: its section, its title and its summary. */
export const DocCard = import.meta.og.image.card<DocCardProps>('./DocCard.svelte', {
	width: 1200,
	height: 630,
	fonts: [
		'./fonts/archivo-condensed-800.woff',
		'./fonts/instrument-sans-400.woff',
		'./fonts/jetbrains-mono-500.woff'
	]
});

/** The home page's card: the name and the tagline. */
export const HomeCard = import.meta.og.image.card('./HomeCard.svelte', {
	width: 1200,
	height: 630,
	fonts: [
		'./fonts/archivo-condensed-800.woff',
		'./fonts/instrument-sans-400.woff',
		'./fonts/jetbrains-mono-500.woff'
	]
});
