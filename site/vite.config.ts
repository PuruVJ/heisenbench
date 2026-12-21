import adapter from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { content, extensions, preprocess } from '@ogygia/content/vite';
import { ogygia } from 'ogygia/vite';
import { cloudflare, image } from '@ogygia/image/vite';
import { defineConfig } from 'vite';
import { transformerTwoslash } from '@shikijs/twoslash';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ledgerDay, ledgerNight } from './config/code-themes.ts';
import { pairs } from './config/pairs.ts';

const SRC = join(fileURLToPath(new URL('.', import.meta.url)), '../src');

// Type hovers on the code blocks marked `ts twoslash`. The types come straight from the engine's
// source, so they are always the ones in this repo and the docs need no build of the package first.
// Only snippets that type-check on their own are marked: one that fails stops the build.
const twoslash = transformerTwoslash({
	explicitTrigger: true,
	twoslashOptions: {
		compilerOptions: {
			target: 99,
			module: 99,
			moduleResolution: 100,
			strict: true,
			skipLibCheck: true,
			allowImportingTsExtensions: true,
			noEmit: true,
			paths: {
				heisenbench: [join(SRC, 'index.ts')],
				'heisenbench/bench': [join(SRC, 'bench.ts')]
			}
		}
	}
});

// SvelteKit 3 takes its project config here (a svelte.config.js is an error). content() registers
// its markdown config when it is called, so extensions() and preprocess() below already return
// the `.svx` pipeline.
const markdown = content({
	markdown: {
		themes: { light: ledgerDay, dark: ledgerNight },
		langs: ['ts', 'js', 'json', 'bash', 'sh', 'md', 'yaml', 'text', 'diff', 'svelte'],
		code: { transformers: [twoslash] }
	}
});

export default defineConfig({
	build: { target: 'esnext' },
	// the header reads the engine's version from the package one folder up
	server: { fs: { allow: ['..'] } },
	plugins: [
		// before the content layer, so it reads each page already cut into words and code
		pairs(),
		// page changes swap at once: the animated swap flashes the "skip to content" button on the left
		// while it runs (same on neosanitize, which turned it off for the same reason)
		ogygia({ router: { viewTransitions: false } }),
		// the share cards (src/lib/og): every page is prerendered, so the build draws each card once
		// and the Worker only serves the PNG
		image({ encoder: cloudflare() }),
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
