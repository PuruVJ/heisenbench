<script lang="ts">
	/**
	 * The site's mark for the share cards: a gate of five tally marks, and the name unless `name`
	 * is false. The card renderer reads no CSS variables, so the colours are written out.
	 */
	import { tally } from '../ledger/tally.ts';

	let { size = 52, name = true }: { size?: number; name?: boolean } = $props();

	const t = tally(5, 0xabac, 0.075);
	const pad = 0.08;
	const width = $derived(Math.round(((t.width + 2 * pad) / (1 + 2 * pad)) * size));
</script>

<div class="mark">
	<svg
		{width}
		height={size}
		viewBox={`${-pad} ${-pad} ${t.width + 2 * pad} ${1 + 2 * pad}`}
		>{#each t.strokes as s, i (i)}<path d={s.d} fill={s.strike ? '#b8321c' : '#16181d'} />{/each}</svg
	>
	{#if name}<span class="name" style:font-size="{size}px">heisenbench</span>{/if}
</div>

<style>
	.mark {
		display: flex;
		align-items: center;
	}
	.name {
		margin-left: 18px;
		font-family: 'Archivo';
		font-weight: 800;
		line-height: 1;
		letter-spacing: -0.01em;
		color: #16181d;
	}
</style>
