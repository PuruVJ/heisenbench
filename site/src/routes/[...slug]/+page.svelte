<script lang="ts">
	import { page } from '$app/state';
	import { Doc } from '@ogygia/content';
	import * as docs from '#lib/docs.remote.ts';
	import ShareMeta from '#lib/og/ShareMeta.svelte';
	import { DocCard } from '#lib/og/cards.ts';

	let { data } = $props();

	const view = $derived((await docs.page(page.params.slug ?? ''))!);
	const edit = $derived(
		`https://github.com/PuruVJ/heisenbench/edit/main/site/src/content/docs/${data.file}`
	);
	const title = $derived(String(view.entry.data.title ?? view.entry.id));
	const summary = $derived(String(view.entry.data.summary ?? ''));
	// drawn at build, one per page: the section, the title and the summary
	const card = $derived(DocCard({ title, section: view.section ?? '', summary }));
</script>

<ShareMeta title="{title} · heisenbench" description={summary || undefined} image={card} />
<Doc {view}>
	{#snippet footer()}
		<a class="hb-edit" href={edit} target="_blank" rel="noreferrer">edit this page on github</a>
	{/snippet}
</Doc>
