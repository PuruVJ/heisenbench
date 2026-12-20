<script lang="ts">
	/**
	 * The foot of every page: a long line of tally marks, then the credits. The tally is 50 long:
	 * the planted cases `heisenbench verify` runs, all 50 of which it gets right today.
	 */
	import Tally from '#lib/ledger/Tally.svelte';
	import { GITHUB, NPM } from '#lib/site.ts';
</script>

<footer class="hb-foot">
	<div class="hb-foot-tally" aria-hidden="true">
		<Tally n={50} seed={50} size="2.4rem" weight={0.07} />
		<span class="hb-foot-tally-note">50 planted slowdowns and no-ops. <code>heisenbench verify</code> gets all 50 right.</span>
	</div>
	<div class="hb-foot-row">
		<span>heisenbench · MIT · made by <a href="https://puruvj.dev">puruvj.dev</a></span>
		<span class="hb-foot-links">
			<a href={GITHUB} target="_blank" rel="noreferrer">github</a>
			<a href={NPM} target="_blank" rel="noreferrer">npm</a>
			<a href="/llms.txt">llms.txt</a>
		</span>
	</div>
</footer>
