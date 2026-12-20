<script lang="ts">
	import { page } from '$app/state';
	import { Doc } from '@ogygia/content';
	import * as docs from '#lib/docs.remote.ts';

	let { data } = $props();

	const view = $derived((await docs.page(page.params.slug ?? ''))!);
	const edit = $derived(
		`https://github.com/PuruVJ/heisenbench/edit/main/site/src/content/docs/${data.file}`
	);
</script>

<Doc {view}>
	{#snippet footer()}
		<a class="hb-edit" href={edit} target="_blank" rel="noreferrer">edit this page on github</a>
	{/snippet}
</Doc>
