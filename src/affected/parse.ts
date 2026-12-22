import { parseSync } from 'oxc-parser';

/*
 * The imports a source file names, read without running it (affected/graph.ts builds the graph
 * from them). What counts as an import:
 *
 *   import x from 'a'            static import, `import 'a'`, `import x = require('a')`
 *   export { x } from 'a'        re-exports, `export * from 'a'`
 *   import('a')                  a dynamic import with a literal string
 *   require('a')                 a call of the global `require` with a literal string
 *   new URL('./a', import.meta.url)   a file the module reads by its own URL
 *
 * `import type` and `export type ... from` never load the module, so they are left out. An
 * `import { type A } from 'a'` is not left out: Node's type stripping keeps the statement, and it
 * loads `a`.
 *
 * What it cannot read is told, never dropped: a computed `import(x)` or `require(x)`,
 * `import.meta.glob(...)`, and a file that does not parse are `blind` sites with their line.
 */

/** One import a file names. */
export interface Import {
	readonly specifier: string;
	/** 1-based. */
	readonly line: number;
	/** `require` resolves with the `require` export condition; every other kind with `import`. */
	readonly kind: 'import' | 'require';
}

/** A place in a file whose import Heisenbench cannot read. */
export interface Blind {
	/** 1-based. */
	readonly line: number;
	readonly why: string;
}

/** What one file imports. */
export interface FileImports {
	readonly imports: readonly Import[];
	readonly blind: readonly Blind[];
}

/** Files whose imports are read. */
const PARSED = /\.(?:[cm]?[jt]sx?|svelte)$/;

/** Files that import other modules in a syntax Heisenbench does not read. */
const UNREAD = /\.(?:vue|astro|mdx|marko)$/;

/** Whether `path` is a source file whose imports are read. */
export function is_parsed(path: string): boolean {
	return PARSED.test(path) && !path.endsWith('.d.ts') && !/\.d\.[cm]ts$/.test(path);
}

/** Whether `path` is a component file whose imports Heisenbench cannot read. */
export function is_unread(path: string): boolean {
	return UNREAD.test(path);
}

interface Node {
	type: string;
	start: number;
	end: number;
	[key: string]: unknown;
}

/** The imports of `text`, the file at `path` (an `is_parsed` file). */
export function imports_of(path: string, text: string): FileImports {
	if (path.endsWith('.svelte')) return svelte_imports(text);
	return script_imports(path, text, 0, text);
}

/** The `<script>` blocks of a Svelte component, each read as a module. */
function svelte_imports(text: string): FileImports {
	const imports: Import[] = [];
	const blind: Blind[] = [];
	const re = /<script(\s[^>]*)?>([\s\S]*?)<\/script\s*>/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(text)) !== null) {
		const attrs = m[1] ?? '';
		const ts = /\blang\s*=\s*["']?ts\b/.test(attrs);
		const body = m[2]!;
		const offset = m.index + m[0].indexOf('>') + 1;
		const r = script_imports(ts ? 'component.ts' : 'component.js', body, offset, text);
		imports.push(...r.imports);
		blind.push(...r.blind);
	}
	return { imports, blind };
}

/** The imports of `code`, which starts at `offset` in `whole` (for its line numbers). */
function script_imports(path: string, code: string, offset: number, whole: string): FileImports {
	const imports: Import[] = [];
	const blind: Blind[] = [];
	const line = line_of(whole);
	const lang = /\.[cm]?tsx$/.test(path)
		? 'tsx'
		: /\.[cm]?ts$/.test(path)
			? 'ts'
			: /\.[cm]?jsx$/.test(path)
				? 'jsx'
				: 'js';
	let parsed;
	try {
		parsed = parseSync(path, code, {
			sourceType: /\.c[jt]s$/.test(path) ? 'script' : 'module',
			lang
		});
	} catch (e) {
		return {
			imports,
			blind: [{ line: line(offset), why: `does not parse: ${(e as Error).message}` }]
		};
	}
	if (parsed.errors.length > 0) {
		const e = parsed.errors[0]!;
		const at = e.labels?.[0]?.start ?? 0;
		return { imports, blind: [{ line: line(offset + at), why: `does not parse: ${e.message}` }] };
	}
	const add = (spec: Node | null | undefined, at: Node, kind: Import['kind']): void => {
		const s = literal(spec);
		if (s === null)
			blind.push({
				line: line(offset + at.start),
				why:
					kind === 'require' ? 'a require() of a computed path' : 'an import() of a computed path'
			});
		else imports.push({ specifier: s, line: line(offset + at.start), kind });
	};
	walk(parsed.program as unknown as Node, (n) => {
		switch (n.type) {
			case 'ImportDeclaration':
				if (n.importKind !== 'type') add(n.source as Node, n, 'import');
				return;
			case 'ExportNamedDeclaration':
			case 'ExportAllDeclaration':
				if (n.source && n.exportKind !== 'type') add(n.source as Node, n, 'import');
				return;
			case 'TSImportEqualsDeclaration': {
				const ref = n.moduleReference as Node;
				if (n.importKind !== 'type' && ref.type === 'TSExternalModuleReference')
					add(ref.expression as Node, n, 'require');
				return;
			}
			case 'ImportExpression':
				add(n.source as Node, n, 'import');
				return;
			case 'CallExpression': {
				const callee = n.callee as Node;
				const args = n.arguments as Node[];
				if (callee.type === 'Identifier' && callee.name === 'require' && args.length >= 1)
					add(args[0], n, 'require');
				else if (is_meta_glob(callee))
					blind.push({ line: line(offset + n.start), why: 'an import.meta.glob() of many files' });
				return;
			}
			case 'NewExpression': {
				const callee = n.callee as Node;
				const args = n.arguments as Node[];
				if (
					callee.type === 'Identifier' &&
					callee.name === 'URL' &&
					args.length === 2 &&
					is_meta_url(args[1]!)
				) {
					const s = literal(args[0]);
					if (s !== null && (s.startsWith('./') || s.startsWith('../')))
						imports.push({ specifier: s, line: line(offset + n.start), kind: 'import' });
				}
				return;
			}
		}
	});
	return { imports, blind };
}

/** A string literal's value, a template literal with no expressions, or null. */
function literal(n: Node | null | undefined): string | null {
	if (!n) return null;
	if (n.type === 'Literal' && typeof n.value === 'string') return n.value;
	if (n.type === 'TemplateLiteral' && (n.expressions as Node[]).length === 0) {
		const q = (n.quasis as Array<{ value: { cooked: string | null } }>)[0];
		return q?.value.cooked ?? null;
	}
	return null;
}

function is_import_meta(n: Node | undefined): boolean {
	return n?.type === 'MetaProperty' && (n.meta as Node & { name?: string }).name === 'import';
}

/** `import.meta.glob` or `import.meta.globEager`. */
function is_meta_glob(n: Node): boolean {
	const p = n.property as (Node & { name?: string }) | undefined;
	return (
		n.type === 'MemberExpression' &&
		is_import_meta(n.object as Node) &&
		(p?.name === 'glob' || p?.name === 'globEager')
	);
}

/** `import.meta.url`. */
function is_meta_url(n: Node): boolean {
	const p = n.property as (Node & { name?: string }) | undefined;
	return n.type === 'MemberExpression' && is_import_meta(n.object as Node) && p?.name === 'url';
}

/** Every node under `root`, in source order. */
function walk(root: Node, visit: (n: Node) => void): void {
	const stack: unknown[] = [root];
	while (stack.length > 0) {
		const v = stack.pop();
		if (Array.isArray(v)) {
			for (let i = v.length - 1; i >= 0; i--) stack.push(v[i]);
			continue;
		}
		if (v === null || typeof v !== 'object') continue;
		const n = v as Node;
		if (typeof n.type === 'string') visit(n);
		const keys = Object.keys(n);
		for (let i = keys.length - 1; i >= 0; i--) {
			const k = keys[i]!;
			if (k === 'type' || k === 'start' || k === 'end') continue;
			const c = n[k];
			if (c !== null && typeof c === 'object') stack.push(c);
		}
	}
}

/** The 1-based line of each offset of `text`. */
function line_of(text: string): (offset: number) => number {
	const starts: number[] = [0];
	for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
	return (offset) => {
		let lo = 0;
		let hi = starts.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (starts[mid]! <= offset) lo = mid;
			else hi = mid - 1;
		}
		return lo + 1;
	};
}
