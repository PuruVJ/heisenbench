<script lang="ts">
	/**
	 * A tally of `n`, drawn in ink, server-side: no script ships. The four upright strokes take the
	 * text colour and the fifth, the strike, takes `--strike`. Its height follows `size` (1em by
	 * default), and the width follows the count.
	 */
	import { tally } from './tally.ts';

	let {
		n,
		seed = 0xabac,
		size = '1em',
		weight = 0.075,
		label
	}: { n: number; seed?: number; size?: string; weight?: number; label?: string } = $props();

	const t = $derived(tally(n, seed, weight));
	const pad = 0.08;
</script>

<svg
	class="tally"
	viewBox={`${-pad} ${-pad} ${t.width + 2 * pad} ${1 + 2 * pad}`}
	style:height={size}
	role={label ? 'img' : undefined}
	aria-label={label}
	aria-hidden={label ? undefined : 'true'}
	>{#each t.strokes as s, i (i)}<path d={s.d} class={{ strike: s.strike }} />{/each}</svg
>

<style>
	.tally {
		display: inline-block;
		width: auto;
		vertical-align: -0.12em;
		overflow: visible;
		fill: currentColor;
	}
	.strike {
		fill: var(--strike, currentColor);
	}
</style>
