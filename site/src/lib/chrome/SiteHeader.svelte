<script lang="ts">
	/**
	 * The header on every page: one row of ruled blocks, like the top line of a ledger page. The
	 * brand, the links, search and the theme switch. On a phone the shell's bottom bar takes over and
	 * this row keeps only the brand.
	 */
	import { page } from '$app/state';
	import { Search } from '@ogygia/content' with { wake: 'idle' };
	import { ThemeToggle } from '@ogygia/content' with { wake: 'load' };
	import Mark from './Mark.svelte';
	import { GITHUB, LINKS } from '#lib/site.ts';
	import { version } from '#lib/version.ts';

	const here = page.url.pathname;
	const section = (href: string) => '/' + href.split('/')[1];
	const current = (href: string) =>
		href.startsWith('/start') || href.startsWith('/concepts')
			? here.startsWith('/start') || here.startsWith('/concepts')
			: href.startsWith('/reference')
				? here === href
				: here.startsWith(section(href));
</script>

<header class="hb-header">
	<a class="hb-brand" href="/" aria-label="heisenbench home">
		<Mark />
		<span class="hb-word">heisenbench</span>
		<span class="hb-ver">v{version}</span>
	</a>
	<div class="hb-search"><Search base="" placeholder="search the docs" /></div>
	<div class="hb-right">
		<nav class="hb-nav" aria-label="Primary">
			{#each LINKS as l (l.href)}
				<a href={l.href} aria-current={current(l.href) ? 'page' : undefined}>{l.text}</a>
			{/each}
	</nav>
		<div class="hb-tools">
		<div class="hb-theme"><ThemeToggle label="dark theme" /></div>
		<a class="hb-gh" href={GITHUB} target="_blank" rel="noreferrer" aria-label="heisenbench on github">
			<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"
				><path
					fill="currentColor"
					d="M12 .3a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2c-3.3.7-4-1.6-4-1.6-.6-1.4-1.4-1.8-1.4-1.8-1-.7.1-.7.1-.7 1.2 0 1.9 1.2 1.9 1.2 1 1.8 2.8 1.3 3.5 1 0-.8.4-1.3.7-1.6-2.7-.3-5.5-1.3-5.5-6 0-1.2.5-2.3 1.3-3.1-.2-.4-.6-1.6 0-3.2 0 0 1-.3 3.4 1.2a11.5 11.5 0 0 1 6 0c2.3-1.5 3.3-1.2 3.3-1.2.6 1.6.2 2.8 0 3.2.9.8 1.3 1.9 1.3 3.2 0 4.6-2.8 5.6-5.5 5.9.5.4.9 1 .9 2.2v3.3c0 .3.1.7.8.6A12 12 0 0 0 12 .3"
				/></svg
			>
		</a>
	</div>
	</div>
</header>
