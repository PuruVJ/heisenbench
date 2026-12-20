<script lang="ts">
	/**
	 * Every page is a ledger page: the ruled header on top, then either the home page (full width,
	 * no sidebar) or a doc in the docs shell (sidebar, page, "on this page" rail). Both end in the
	 * same tally foot. On a phone the shell's bottom bar is the menu, on the home page too.
	 */
	import { page } from '$app/state';
	import * as ogygia from 'ogygia';
	import DocsShell from '@ogygia/content/docs-shell';
	// The shell's sidebar and phone bar, mounted from our code: ogygia scans src/ before it builds
	// the runtime, so the `keep` mark is seen in time (inside DocsShell it is found too late). Every
	// page is a full load, so the sidebar's JS waits for a touch, and the bar's only wakes on a phone.
	import { Sidebar } from '@ogygia/content' with { wake: 'interaction', keep: 'og-sidebar' };
	import { ShellBar } from '@ogygia/content' with { wake: '(max-width: 900px)', keep: 'og-shell-bar' };
	import '@ogygia/content/theme.css';
	import '@ogygia/content/shell.css';
	import '#lib/styles/fonts.css';
	import '#lib/styles/ledger.css';
	import '#lib/styles/shell.css';
	import '#lib/styles/prose.css';
	import '@shikijs/twoslash/style-rich.css';
	import '#lib/styles/pairs.css';
	import '#lib/styles/twoslash.css';
	import TypeHover from '#lib/chrome/TypeHover.svelte' with { wake: 'idle' };
	import display from '#lib/fonts/archivo-condensed.woff2?url';
	import body from '#lib/fonts/instrument-sans.woff2?url';
	import SiteHeader from '#lib/chrome/SiteHeader.svelte';
	import SiteFoot from '#lib/chrome/SiteFoot.svelte';
	import { meta } from '#lib/docs.remote.ts';
	import { LINKS } from '#lib/site.ts';

	let { children } = $props();

	const isHome = page.url.pathname === '/';
	const isSearch = page.url.pathname.startsWith('/search');
	const shellMeta = await meta();

	// The saved theme, before first paint (the shell's toggle writes the same key).
	const themeTag = ogygia.script((k: string) => {
		try {
			const t = localStorage.getItem(k);
			if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
		} catch {
			/* no storage in a private window: the device's theme it is */
		}
	}, 'og-theme');
</script>

<svelte:head>
	<link rel="preload" href={display} as="font" type="font/woff2" crossorigin="anonymous" />
	<link rel="preload" href={body} as="font" type="font/woff2" crossorigin="anonymous" />
	{@html themeTag}
</svelte:head>

{#if isHome || isSearch}
	<div class="hb-page" data-sveltekit-preload-data="hover">
		<SiteHeader />
		<main id="og-main" class="hb-main" tabindex="-1">{@render children()}</main>
		<SiteFoot />
		<div class="hb-bar">
			<ShellBar nav={shellMeta.nav} base="" home="/" brand="heisenbench" links={LINKS} />
		</div>
	</div>
{:else}
	<div class="hb-page" data-sveltekit-preload-data="hover">
		<DocsShell meta={shellMeta} base="" home="/" title="heisenbench" links={LINKS} tools={null}>
			{#snippet header()}
				<SiteHeader />
			{/snippet}
			{#snippet sidebar(tree, base)}
				<Sidebar nav={tree} {base} />
			{/snippet}
			{#snippet bar(tree, base)}
				<ShellBar nav={tree} {base} home="/" brand="heisenbench" links={LINKS} />
			{/snippet}
			{@render children()}
			<TypeHover />
			<SiteFoot />
		</DocsShell>
	</div>
{/if}
