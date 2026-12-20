import adapter from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { content, extensions, preprocess } from '@ogygia/content/vite';
import { ogygia } from 'ogygia/vite';
import { defineConfig } from 'vite';
import { ledgerDay, ledgerNight } from './config/code-themes.ts';

// SvelteKit 3 takes its project config here (a svelte.config.js is an error). content() registers
// its markdown config when it is called, so extensions() and preprocess() below already return
// the `.svx` pipeline.
const markdown = content({
	markdown: {
		themes: { light: ledgerDay, dark: ledgerNight },
		langs: ['ts', 'js', 'json', 'bash', 'sh', 'md', 'yaml', 'text', 'diff', 'svelte']
	}
});

export default defineConfig({
	build: { target: 'esnext' },
	// the header reads the engine's version from the package one folder up
	server: { fs: { allow: ['..'] } },
	plugins: [
		ogygia(),
		markdown,
		sveltekit({
			adapter: adapter(),
			extensions: extensions(),
			preprocess: [vitePreprocess(), ...preprocess()],
			// the content layer's components use top-level `await`
			compilerOptions: { experimental: { async: true } },
			paths: { origin: 'https://heisenbench.puruvj.dev' },
			experimental: { remoteFunctions: true }
		})
	]
});
