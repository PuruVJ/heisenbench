import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// One plain Markdown file with every page, in reading order, for tools that read docs whole.
export const prerender = true;

const DIR = join(process.cwd(), 'src/content/docs');

// Every page in sidebar order: the NN- prefixes sort the folder tree.
const pages = () =>
	readdirSync(DIR, { recursive: true, encoding: 'utf-8' })
		.filter((f) => f.endsWith('+doc.svx'))
		.sort();

// Strip the Svelte and container syntax so only Markdown is left.
function to_plain(md: string): string {
	const title = /^---\n[\s\S]*?^title:\s*(.+)$[\s\S]*?\n---\n/m.exec(md)?.[1];
	return (
		(title ? `# ${title}\n\n` : '') +
		md
			.replace(/^---\n[\s\S]*?\n---\n/, '')
			.replace(/<script[\s\S]*?<\/script>/g, '')
			.replace(/<style[\s\S]*?<\/style>/g, '')
			.replace(/^:::\s*\w+.*$/gm, '')
			.replace(/^:::\s*$/gm, '')
			.replace(/\{#[\w-]+\}/g, '')
			.replace(/\n{3,}/g, '\n\n')
			.trim()
	);
}

export function GET() {
	const parts = [
		'# heisenbench',
		'',
		'> A benchmark engine for JavaScript and TypeScript functions. It counts the work each function does, line by line, and the count is the same on every run.',
		'',
		'Docs: https://heisenbench.puruvj.dev · npm: https://www.npmjs.com/package/heisenbench · source: https://github.com/PuruVJ/heisenbench'
	];
	for (const file of pages()) {
		parts.push('\n\n---\n\n' + to_plain(readFileSync(join(DIR, file), 'utf-8')));
	}
	return new Response(parts.join('\n') + '\n', {
		headers: { 'Content-Type': 'text/plain; charset=utf-8' }
	});
}
