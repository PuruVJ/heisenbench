<script lang="ts">
	// The brand mark: a gate of five in ink, its strike in red. Server-drawn like every tally.
	import Tally from '#lib/ledger/Tally.svelte';
	let { size = '1.1em' }: { size?: string } = $props();
</script>

<Tally n={5} seed={0xabac} {size} weight={0.09} />
