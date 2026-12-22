import { parseSync } from 'oxc-parser';

/*
 * The imports a source file names, read without running it (affected/graph.ts builds the graph
 * from them). What counts as an import:
 *
 *   import x from 'a'            static import, `import 'a'`, `import x = require('a')`
 *   export { x } from 'a'        re-exports, `export * from 'a'`
 *   import('a')                  a dynamic import with a literal string
 *   require('a')                 a call of the global `require`, of `module.require`, or of a
 *                                function `createRequire(import.meta.url)` made, with a literal
 *   new URL('./a', import.meta.url)   a file the module reads by its own URL
 *   {#await import('a')}         in Svelte markup, an `import()` of a literal
 *
 * `import type` and `export type ... from` never load the module, so they are left out. An
 * `import { type A } from 'a'` is not left out: Node's type stripping keeps the statement, and it
 * loads `a`.
 *
 * What it cannot read is told, never dropped: a computed `import(x)` or `require(x)`, a require
 * function passed around as a value (`const r = require`, `f(createRequire(...))`), a
 * `createRequire` from another path, `import.meta.glob(...)`, a markup `import(` it cannot read,
 * and a file that does not parse are `blind` sites with their line.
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

/**
 * The `<script>` blocks of a Svelte component, each read as a module, and its markup: an
 * `import()` of a literal in a markup expression (`{#await import('./x.svelte')}`) is an import,
 * and any other `import(` there is blind.
 */
function svelte_imports(text: string): FileImports {
	const imports: Import[] = [];
	const blind: Blind[] = [];
	const line = line_of(text);
	const re = /<script(\s[^>]*)?>([\s\S]*?)<\/script\s*>/g;
	// the markup: the text outside <script> and <style> blocks
	let markup = text.replace(/<style(\s[^>]*)?>[\s\S]*?<\/style\s*>/g, (m) => blank(m));
	let m: RegExpExecArray | null;
	while ((m = re.exec(text)) !== null) {
		const attrs = m[1] ?? '';
		const ts = /\blang\s*=\s*["']?ts\b/.test(attrs);
		const body = m[2]!;
		const offset = m.index + m[0].indexOf('>') + 1;
		const r = script_imports(ts ? 'component.ts' : 'component.js', body, offset, text);
		imports.push(...r.imports);
		blind.push(...r.blind);
		markup = markup.slice(0, m.index) + blank(m[0]) + markup.slice(m.index + m[0].length);
	}
	const call = /\bimport\s*\(/g;
	while ((m = call.exec(markup)) !== null) {
		const lit = /^\s*(?:'([^'\\\n]*)'|"([^"\\\n]*)"|`([^`\\$\n]*)`)\s*\)/.exec(
			markup.slice(m.index + m[0].length)
		);
		const at = line(m.index);
		if (lit === null) blind.push({ line: at, why: 'an import() in markup of a computed path' });
		else imports.push({ specifier: lit[1] ?? lit[2] ?? lit[3]!, line: at, kind: 'import' });
	}
	imports.sort((a, b) => a.line - b.line);
	blind.sort((a, b) => a.line - b.line);
	return { imports, blind };
}

/** `s` with every character but a line break made a space: offsets and lines kept. */
function blank(s: string): string {
	return s.replace(/[^\n]/g, ' ');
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
	const program = parsed.program as unknown as Node;
	// functions that require: the global `require`, and the names a createRequire() result is
	// bound to (`own`: made from this file's URL, so it resolves from here; `foreign`: not)
	const makers = create_require_names(program);
	const requires = new Map<string, 'own' | 'foreign'>([['require', 'own']]);
	walk(program, (n) => {
		if (n.type !== 'VariableDeclarator') return;
		const id = n.id as Node & { name?: string };
		const init = unwrap(n.init as Node | null);
		if (id.type === 'Identifier' && init !== null && is_maker_call(init, makers))
			requires.set(id.name!, from_own_url(init) ? 'own' : 'foreign');
	});
	/** Whether `n` is a function that requires: a require name, or a createRequire() call. */
	const is_require_fn = (n: Node | null | undefined): boolean => {
		const u = unwrap(n ?? null);
		if (u === null) return false;
		if (u.type === 'Identifier') return requires.has((u as Node & { name: string }).name);
		return is_maker_call(u, makers);
	};
	/** Nodes already accounted for: a callee, or a createRequire() call bound to a name. */
	const used = new Set<Node>();
	const value_use = (v: Node | null | undefined): void => {
		const u = unwrap(v ?? null);
		if (u === null || used.has(u) || !is_require_fn(u)) return;
		used.add(u);
		blind.push({
			line: line(offset + u.start),
			why: 'a require function used as a value: what it loads is not seen'
		});
	};
	walk(program, (n) => {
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
			case 'VariableDeclarator': {
				const init = unwrap(n.init as Node | null);
				if ((n.id as Node).type === 'Identifier' && init !== null && is_maker_call(init, makers))
					used.add(init);
				else value_use(n.init as Node | null);
				return;
			}
			case 'CallExpression': {
				const callee = unwrap(n.callee as Node)!;
				const args = n.arguments as Node[];
				if (is_require_fn(callee)) {
					used.add(callee);
					const own =
						callee.type === 'Identifier'
							? requires.get((callee as Node & { name: string }).name) === 'own'
							: from_own_url(callee);
					if (!own)
						blind.push({
							line: line(offset + n.start),
							why: 'a require() of a createRequire() from another path'
						});
					else if (args.length >= 1) add(args[0], n, 'require');
				} else if (is_module_require(callee) && args.length >= 1) add(args[0], n, 'require');
				else if (is_meta_glob(callee))
					blind.push({ line: line(offset + n.start), why: 'an import.meta.glob() of many files' });
				else if (callee.type === 'MemberExpression') used.add(unwrap(callee.object as Node)!);
				for (const a of args) value_use(a);
				if (is_maker_call(n, makers) && !used.has(n)) value_use(n);
				return;
			}
			case 'NewExpression': {
				const callee = n.callee as Node;
				const args = n.arguments as Node[];
				for (const a of args) value_use(a);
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
			case 'AssignmentExpression':
				value_use(n.right as Node);
				return;
			case 'Property':
				value_use(n.value as Node);
				return;
			case 'ArrayExpression':
				for (const e of n.elements as Array<Node | null>) value_use(e);
				return;
			case 'ReturnStatement':
			case 'SpreadElement':
			case 'ExportDefaultDeclaration':
				value_use((n.argument ?? n.declaration) as Node | null);
				return;
			case 'LogicalExpression':
				value_use(n.left as Node);
				value_use(n.right as Node);
				return;
			case 'ConditionalExpression':
				value_use(n.consequent as Node);
				value_use(n.alternate as Node);
				return;
			case 'SequenceExpression':
				for (const e of n.expressions as Node[]) value_use(e);
				return;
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

/** `n` without parentheses and TypeScript's `as`, `satisfies` and `!` around it. */
function unwrap(n: Node | null): Node | null {
	while (
		n !== null &&
		(n.type === 'ParenthesizedExpression' ||
			n.type === 'TSAsExpression' ||
			n.type === 'TSSatisfiesExpression' ||
			n.type === 'TSNonNullExpression')
	)
		n = n.expression as Node;
	return n;
}

/**
 * The names `createRequire` goes by in a file: its own name, and what an import of it from
 * `module` or `node:module` calls it.
 */
function create_require_names(program: Node): Set<string> {
	const names = new Set(['createRequire']);
	for (const s of program.body as Node[]) {
		if (s.type !== 'ImportDeclaration') continue;
		const from = (s.source as Node & { value?: unknown }).value;
		if (from !== 'module' && from !== 'node:module') continue;
		for (const sp of s.specifiers as Node[]) {
			const imported = sp.imported as (Node & { name?: string; value?: string }) | undefined;
			if (sp.type === 'ImportSpecifier' && (imported?.name ?? imported?.value) === 'createRequire')
				names.add((sp.local as Node & { name: string }).name);
		}
	}
	return names;
}

/** A call of `createRequire`: by one of its `names`, or as `<anything>.createRequire(...)`. */
function is_maker_call(n: Node, names: ReadonlySet<string>): boolean {
	if (n.type !== 'CallExpression') return false;
	const c = unwrap(n.callee as Node)!;
	if (c.type === 'Identifier') return names.has((c as Node & { name: string }).name);
	const p = c.property as (Node & { name?: string }) | undefined;
	return c.type === 'MemberExpression' && !c.computed && p?.name === 'createRequire';
}

/**
 * Whether a createRequire() call is made from this file's own URL (`import.meta.url`,
 * `import.meta.filename` or `__filename`), so what it requires resolves from this file.
 */
function from_own_url(call: Node): boolean {
	const a = unwrap(((call.arguments as Node[])[0] ?? null) as Node | null);
	if (a === null) return false;
	if (a.type === 'Identifier') return (a as Node & { name: string }).name === '__filename';
	const p = a.property as (Node & { name?: string }) | undefined;
	return (
		a.type === 'MemberExpression' &&
		is_import_meta(a.object as Node) &&
		(p?.name === 'url' || p?.name === 'filename')
	);
}

/** `module.require`. */
function is_module_require(n: Node): boolean {
	const o = n.object as (Node & { name?: string }) | undefined;
	const p = n.property as (Node & { name?: string }) | undefined;
	return (
		n.type === 'MemberExpression' &&
		!n.computed &&
		o?.type === 'Identifier' &&
		o.name === 'module' &&
		p?.name === 'require'
	);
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
