import { content, links, outline, site } from '@ogygia/content';

// Every `NN-name/+doc.svx` under src/content/docs is a page, and the folders are the sidebar: the
// `NN-` prefix orders siblings (and is dropped from the URL), and each section's `+meta.json` names
// its group. So `02-cli/01-run/+doc.svx` is the second page of "the cli", at `/cli/run`.
const pages = content({
	loader: import.meta.og.loader.folder('../content/docs')
});

export const docs = site({
	outline: outline([pages, { label: 'llms.txt', href: '/llms.txt' }]),
	checks: [links()],
	data: {
		title: 'heisenbench',
		description:
			'A benchmark engine for JavaScript and TypeScript that counts the work each function does, line by line, and gets the same number on every run.',
		origin: 'https://heisenbench.puruvj.dev'
	}
});
