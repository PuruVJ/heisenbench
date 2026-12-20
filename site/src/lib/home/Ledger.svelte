<script lang="ts">
	/**
	 * The home page's ledger: one row per run of the getting-started case. Every row's steps say
	 * 897, because that's what the case counts, every time. The time column is a pencil smudge that
	 * lands somewhere else on each row, because a timer's reading does. "count it again" adds a row
	 * and a tally stroke. It wakes as an island; without script the first five rows still show.
	 */
	import Tally from '#lib/ledger/Tally.svelte';
	import { smudge } from './smudge.ts';

	let runs = $state(5);
	const SHOWN = 7;
	const rows = $derived(
		Array.from({ length: Math.min(runs, SHOWN) }, (_, i) => runs - Math.min(runs, SHOWN) + i + 1)
	);
	const pad = (n: number) => String(n).padStart(2, '0');
</script>

<div class="ledger">
	<div class="cols" aria-hidden="true">
		<span>run</span><span>steps</span><span>time</span>
	</div>
	<ol class="rows" aria-live="polite">
		{#each rows as run (run)}
			<li class="row">
				<span class="run num">{pad(run)}</span>
				<span class="steps num">897</span>
				<span class="time">
					<svg viewBox="0 0 100 24" preserveAspectRatio="none" aria-hidden="true">
						<path d={smudge(run).d} />
					</svg>
					<span class="vh">a different time on every run</span>
				</span>
			</li>
		{/each}
	</ol>
	<div class="foot">
		<div class="tally" aria-label={`${runs} runs so far`}>
			<Tally n={Math.min(runs, 40)} seed={0xabac} size="3.2rem" weight={0.08} />
		</div>
		<button type="button" class="again" onclick={() => (runs += 1)}>count it again</button>
	</div>
	<div class="stamp" aria-hidden="true">
		<span>897 steps</span>
		<span class="small">× {runs} runs · no change</span>
	</div>
</div>

<style>
	.ledger {
		position: relative;
		display: flex;
		flex-direction: column;
		height: 100%;
	}
	.cols,
	.row {
		display: grid;
		grid-template-columns: 3.2rem 1fr 1.25fr;
		align-items: center;
		gap: 0 1rem;
	}
	.cols {
		padding-bottom: 0.5rem;
		border-bottom: 1px solid var(--rule);
		font: 0.6875rem/1 var(--mono);
		color: var(--ink-3);
	}
	/* the ruled lines carry on down the page, waiting for more runs */
	.rows {
		flex: 1;
		list-style: none;
		margin: 0;
		padding: 0;
		min-height: calc(3.5rem * 5);
		background: repeating-linear-gradient(
			to bottom,
			transparent 0 calc(3.5rem - 1px),
			var(--line-blue) calc(3.5rem - 1px) 3.5rem
		);
	}
	.row {
		height: 3.5rem;
		border-bottom: 1px solid var(--line-blue);
	}
	@media (prefers-reduced-motion: no-preference) {
		.row:last-child {
			animation: ink-in 0.5s ease-out;
		}
	}
	@keyframes ink-in {
		from {
			opacity: 0;
			transform: translateY(-4px);
		}
	}
	.run {
		font: 0.8125rem/1 var(--mono);
		color: var(--red-ink);
	}
	.steps {
		font: 800 2.1rem/1 var(--display);
		letter-spacing: -0.01em;
		color: var(--ink);
	}
	.time svg {
		display: block;
		width: 100%;
		height: 1.6rem;
		overflow: visible;
	}
	.time path {
		fill: none;
		stroke: var(--ink-3);
		stroke-width: 3.2;
		stroke-linecap: round;
		stroke-linejoin: round;
		opacity: 0.55;
		filter: blur(0.6px);
		vector-effect: non-scaling-stroke;
	}
	.foot {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		margin-top: auto;
		padding-top: 1.5rem;
	}
	.tally {
		min-width: 0;
		overflow: hidden;
		color: var(--ink);
	}
	.again {
		flex: none;
		padding: 0.7rem 1rem;
		border: 1px solid var(--ink);
		background: var(--ink);
		color: var(--paper);
		font: 500 0.8125rem/1 var(--mono);
		cursor: pointer;
		box-shadow: 3px 3px 0 var(--red);
		transition:
			transform 0.12s ease,
			box-shadow 0.12s ease;
	}
	.again:hover {
		transform: translate(-1px, -1px);
		box-shadow: 4px 4px 0 var(--red);
	}
	.again:active {
		transform: translate(2px, 2px);
		box-shadow: 1px 1px 0 var(--red);
	}
	/* a rubber stamp, a little crooked, ink missing in places */
	.stamp {
		position: absolute;
		right: 0.5rem;
		bottom: 5.5rem;
		display: flex;
		flex-direction: column;
		align-items: center;
		padding: 0.45rem 0.8rem 0.4rem;
		border: 2.5px solid var(--red);
		color: var(--red);
		transform: rotate(-7deg);
		font: 800 1.35rem/1 var(--display);
		text-transform: uppercase;
		letter-spacing: 0.02em;
		opacity: 0.85;
		pointer-events: none;
		-webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='80'%3E%3Cfilter id='s'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.55' numOctaves='2' seed='3'/%3E%3CfeColorMatrix values='0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 -2.6 2.15'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23s)'/%3E%3C/svg%3E");
		mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='80'%3E%3Cfilter id='s'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.55' numOctaves='2' seed='3'/%3E%3CfeColorMatrix values='0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 -2.6 2.15'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23s)'/%3E%3C/svg%3E");
	}
	.stamp .small {
		margin-top: 0.2rem;
		font: 600 0.625rem/1 var(--mono);
		letter-spacing: 0.04em;
		text-transform: lowercase;
	}
</style>
