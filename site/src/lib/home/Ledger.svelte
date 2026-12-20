<script lang="ts">
	/**
	 * The home page's comparison: one function, run again and again, read two ways. The stopwatch
	 * column is real: the median time per call from `heisenbench run --measure time`, on the
	 * getting-started case, 24 separate runs on one laptop with nothing changed in between. The
	 * count column is the same runs' step count, which is 897 every time. "run it again" shows the
	 * next reading. Without script the first five rows still show.
	 */
	import Tally from '#lib/ledger/Tally.svelte';

	/** ns per call, run 1 to 24, in the order they were measured. */
	const CLOCK = [
		333, 292, 167, 333, 167, 167, 292, 209, 167, 209, 209, 167, 333, 375, 333, 375, 375, 167, 208,
		334, 291, 250, 375, 333
	];
	const STEPS = 897;
	const SHOWN = 6;
	const SCALE = 400;

	let runs = $state(5);
	const rows = $derived(
		Array.from({ length: Math.min(runs, SHOWN) }, (_, i) => {
			const run = runs - Math.min(runs, SHOWN) + i + 1;
			return { run, ns: CLOCK[(run - 1) % CLOCK.length] };
		})
	);
	const seen = $derived(Array.from({ length: runs }, (_, i) => CLOCK[i % CLOCK.length]));
	const lo = $derived(Math.min(...seen));
	const hi = $derived(Math.max(...seen));
	const pad = (n: number) => String(n).padStart(2, '0');
</script>

<div class="compare">
	<p class="what">the same function, run again and again, nothing changed</p>
	<div class="cols" aria-hidden="true">
		<span>run</span><span>stopwatch</span><span>heisenbench</span>
	</div>
	<ol class="rows" aria-live="polite">
		{#each rows as r (r.run)}
			<li class="row">
				<span class="run num">{pad(r.run)}</span>
				<span class="cell clock">
					<span class="val num">{r.ns}<small>ns</small></span>
					<span class="bar" style:width={`${(r.ns / SCALE) * 100}%`}></span>
				</span>
				<span class="cell count">
					<span class="val num">{STEPS}<small>steps</small></span>
					<span class="bar" style:width="70%"></span>
				</span>
			</li>
		{/each}
	</ol>
	<dl class="verdict">
		<div>
			<dt>stopwatch</dt>
			<dd class="num">{lo} to {hi} ns <span>{(hi / lo).toFixed(1)}× apart</span></dd>
		</div>
		<div>
			<dt>heisenbench</dt>
			<dd class="num">{STEPS} steps <span class="red">0% apart</span></dd>
		</div>
	</dl>
	<div class="foot">
		<div class="tally" aria-label={`${runs} runs so far`}>
			<Tally n={Math.min(runs, 40)} seed={0xabac} size="2.6rem" weight={0.08} />
		</div>
		<button type="button" class="again" onclick={() => (runs += 1)}>run it again</button>
	</div>
</div>

<style>
	.compare {
		position: relative;
		display: flex;
		flex-direction: column;
		padding: 1.5rem 1.5rem 1.25rem;
		border: 1px solid var(--rule);
		background: var(--paper);
		box-shadow: 6px 6px 0 var(--hair);
	}
	.what {
		margin: 0 0 1.1rem;
		font: 0.75rem/1.4 var(--mono);
		color: var(--ink-3);
	}
	.cols,
	.row {
		display: grid;
		grid-template-columns: 2rem minmax(0, 1fr) minmax(0, 1fr);
		align-items: center;
		gap: 0 1.25rem;
	}
	.cols {
		padding-bottom: 0.5rem;
		border-bottom: 1px solid var(--rule);
		font: 0.6875rem/1 var(--mono);
		color: var(--ink-3);
	}
	.cols span:last-child {
		color: var(--red-ink);
	}
	.rows {
		list-style: none;
		margin: 0;
		padding: 0;
		min-height: calc(3.4rem * 5);
	}
	.row {
		height: 3.4rem;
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
		color: var(--ink-3);
	}
	.cell {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
		min-width: 0;
	}
	.val {
		font: 800 1.7rem/1 var(--display);
		letter-spacing: -0.01em;
		color: var(--ink);
	}
	.val small {
		margin-left: 0.3em;
		font: 0.6875rem/1 var(--mono);
		letter-spacing: 0;
		color: var(--ink-3);
	}
	.bar {
		display: block;
		height: 4px;
		max-width: 100%;
		background: var(--ink-3);
		opacity: 0.5;
		transition: width 0.3s ease;
	}
	.count .bar {
		background: var(--red);
		opacity: 1;
	}
	.verdict {
		display: grid;
		gap: 0.5rem;
		margin: 1rem 0 0;
		padding-top: 1rem;
		border-top: 1px solid var(--rule);
	}
	.verdict div {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 0.25rem 1rem;
	}
	.verdict dt {
		width: 6.5rem;
		font: 0.75rem/1.3 var(--mono);
		color: var(--ink-3);
	}
	.verdict dd {
		margin: 0;
		font: 700 1.15rem/1.2 var(--display);
		color: var(--ink);
	}
	.verdict dd span {
		margin-left: 0.5em;
		font: 0.75rem/1 var(--mono);
		color: var(--ink-3);
	}
	.verdict dd span.red {
		color: var(--red-ink);
		font-weight: 600;
	}
	.foot {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		margin-top: 1.25rem;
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
	@media (max-width: 480px) {
		.compare {
			padding: 1.1rem 1rem 1rem;
		}
		.cols,
		.row {
			grid-template-columns: 1.6rem minmax(0, 1fr) minmax(0, 1fr);
			gap: 0 0.75rem;
		}
		.val {
			font-size: 1.35rem;
		}
	}
</style>
