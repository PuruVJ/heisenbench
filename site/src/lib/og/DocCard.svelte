<script lang="ts">
	/**
	 * A doc page's share card: a sheet of ledger paper with the section on top, the title large, the
	 * summary under it, and the mark at the foot. The title's size follows its longest word, so a
	 * long name with no spaces (a file name) still fits on one line.
	 */
	import Mark from './Mark.svelte';
	import { fit } from './fit.ts';
	import type { DocCardProps } from './cards.ts';

	let { title, section, summary }: DocCardProps = $props();

	const size = $derived(fit(title, 1000, 140));
	const short = $derived(summary.length <= 130 ? summary : clip(summary.split(' ')));

	/** The summary cut at a word, to about two lines. */
	function clip(all: string[]): string {
		let out = '';
		for (const w of all) {
			if ((out + ' ' + w).length > 120) break;
			out = out ? out + ' ' + w : w;
		}
		return out.replace(/[,.;:]$/, '') + '…';
	}
</script>

<div class="card">
	<div class="margin"></div>
	<div class="top">
		<span class="section">{section}</span>
		<span class="where">heisenbench.puruvj.dev</span>
	</div>
	<div class="body">
		<div class="title" style:font-size="{size}px">{title}</div>
		<div class="summary">{short}</div>
	</div>
	<div class="foot">
		<Mark size={50} />
		<span class="kind">the docs</span>
	</div>
</div>

<style>
	.card {
		display: flex;
		flex-direction: column;
		position: relative;
		box-sizing: border-box;
		width: 1200px;
		height: 630px;
		padding: 52px 72px 48px 128px;
		background-color: #f2eee3;
		background-image: linear-gradient(rgba(38, 78, 168, 0.16) 2px, transparent 2px);
		background-size: 100% 42px;
		color: #16181d;
	}
	.margin {
		position: absolute;
		top: 0;
		bottom: 0;
		left: 92px;
		width: 3px;
		background-color: #b8321c;
	}
	.top {
		display: flex;
		justify-content: space-between;
		font-family: 'JetBrains Mono';
		font-size: 24px;
	}
	.section {
		color: #a42b17;
	}
	.where {
		color: #5b5e66;
	}
	.body {
		display: flex;
		flex-direction: column;
		justify-content: center;
		flex-grow: 1;
	}
	.title {
		font-family: 'Archivo';
		font-weight: 800;
		line-height: 0.92;
		letter-spacing: -0.015em;
		color: #16181d;
	}
	.summary {
		margin-top: 28px;
		max-width: 940px;
		font-family: 'Instrument Sans';
		font-size: 32px;
		line-height: 1.35;
		color: #43464e;
	}
	.foot {
		display: flex;
		justify-content: space-between;
		align-items: center;
		padding-top: 22px;
		border-top: 3px solid #16181d;
	}
	.kind {
		font-family: 'JetBrains Mono';
		font-size: 24px;
		color: #5b5e66;
	}
</style>
