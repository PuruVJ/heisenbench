<script lang="ts">
	/**
	 * The tags a link preview reads: the page's title, summary and address, and its share card as
	 * a large image. Every address is absolute on the site's origin, as the previews need.
	 */
	import { page } from '$app/state';
	import type { ImageDescriptor } from '@ogygia/image';

	let {
		title,
		description,
		image
	}: { title: string; description?: string; image: ImageDescriptor } = $props();

	const url = $derived(new URL(page.url.pathname, page.url.href).href);
	const src = $derived(new URL(image.src, page.url.href).href);
</script>

<svelte:head>
	<meta property="og:title" content={title} />
	{#if description}<meta property="og:description" content={description} />{/if}
	<meta property="og:url" content={url} />
	<meta property="og:image" content={src} />
	<meta property="og:image:width" content={String(image.width)} />
	<meta property="og:image:height" content={String(image.height)} />
	<meta property="og:image:alt" content={title} />
	<meta name="twitter:card" content="summary_large_image" />
	<meta name="twitter:title" content={title} />
	{#if description}<meta name="twitter:description" content={description} />{/if}
	<meta name="twitter:image" content={src} />
</svelte:head>
