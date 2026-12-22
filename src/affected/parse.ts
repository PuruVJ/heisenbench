import { parseSync } from 'oxc-parser';

/*
 * The imports a source file names, read without running it (affected/graph.ts builds the graph
 * from them). What counts as an import:
 *
 *   import x from 'a'            static import, `import 'a'`, `import x = require('a')`
 *   export { x } from 'a'        re-exports, `export * from 'a'`
 *   import('a')                  a dynamic import with a literal string
 *   require('a')                 a direct call of the global `require`, of `module.require`, or
 *                                of a function `createRequire(import.meta.url)` made, with a
 *                                literal; createRequire under any name it is imported or
 *                                destructured as, or as a member of the node:module namespace
 *   new URL('./a', import.meta.url)   a file the module reads by its own URL
 *   {#await import('a')}         in Svelte markup, an `import()` of a literal
 *
 * `import type` and `export type ... from` never load the module, so they are left out. An
 * `import { type A } from 'a'` is not left out: Node's type stripping keeps the statement, and it
 * loads `a`.
 *
 * What it cannot read is told, never dropped: a computed `import(x)` or `require(x)`, any use of
 * a require function but a direct call, `typeof`, a comparison, `.resolve`, `.cache` or `.main`
 * (`require.call(...)`, `const r = require`, `f(createRequire(...))`), a `createRequire` from
 * another path or used as a value, a require that resolves from another module
 * (`require.main.require`, `module.parent.require`, `process.mainModule.require`,
 * `Module._load`), `import.meta.glob(...)`, a markup `import(` it cannot read, and a file that does
 * not parse are `blind` sites with their line.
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
	const at_line = (n: Node): number => line(offset + n.start);
	const names = module_names(program);
	// functions that require: the global `require`, and the names a createRequire() result is
	// bound to (`own`: made from this file's URL, so it resolves from here; `foreign`: not)
	const requires = new Map<string, 'own' | 'foreign'>([['require', 'own']]);
	const parent = new Map<Node, { node: Node; key: string }>();
	const visits: Array<{ n: Node; up: Node | null; key: string }> = [];
	walk(program, (n, up, key) => {
		if (up !== null && !parent.has(n)) parent.set(n, { node: up, key });
		visits.push({ n, up, key });
		if (n.type !== 'VariableDeclarator') return;
		const id = n.id as Node & { name?: string };
		const init = unwrap(n.init as Node | null);
		if (id.type === 'Identifier' && init !== null && is_maker_call(init, names.makers))
			requires.set(id.name!, from_own_url(init) ? 'own' : 'foreign');
	});
	/** `n`'s parent past parentheses and TypeScript wrappers, and the key `n` (so wrapped) is at. */
	const context = (n: Node): { node: Node | null; key: string; inner: Node } => {
		let at = n;
		for (;;) {
			const p = parent.get(at);
			if (p === undefined) return { node: null, key: '', inner: at };
			if (!WRAPPERS.has(p.node.type)) return { node: p.node, key: p.key, inner: at };
			at = p.node;
		}
	};
	const blind_at = (n: Node, why: string): void => {
		blind.push({ line: at_line(n), why });
	};
	/**
	 * A require function `r` (`own` or from another module) where it is used: a direct call
	 * reads its literal; `typeof`, a comparison, `.resolve` and `.cache` load nothing; any other
	 * use (`.call`, `.bind`, a value passed or stored) is blind.
	 */
	const require_use = (r: Node, own: boolean): void => {
		const c = context(r);
		const up = c.node;
		if (up?.type === 'CallExpression' && c.key === 'callee') {
			if (!own) blind_at(up, 'a require() that resolves from another module');
			else if ((up.arguments as Node[]).length >= 1)
				add((up.arguments as Node[])[0], up, 'require');
			return;
		}
		if (up?.type === 'UnaryExpression' && up.operator === 'typeof') return;
		if (up?.type === 'BinaryExpression' && COMPARISONS.has(up.operator as string)) return;
		if (up?.type === 'MemberExpression' && c.key === 'object') {
			const prop = prop_name(up);
			if (prop === 'resolve' || prop === 'cache' || prop === 'main') return;
		}
		if (
			up?.type === 'VariableDeclarator' &&
			c.key === 'init' &&
			(up.id as Node).type === 'Identifier' &&
			is_maker_call(r, names.makers)
		)
			return; // bound to a name: read where that name is called
		blind_at(r, 'a require function used as a value: what it loads is not seen');
	};
	for (const { n, up, key } of visits) {
		switch (n.type) {
			case 'ImportDeclaration':
				if (n.importKind !== 'type') add(n.source as Node, n, 'import');
				break;
			case 'ExportNamedDeclaration':
			case 'ExportAllDeclaration':
				if (n.source && n.exportKind !== 'type') add(n.source as Node, n, 'import');
				break;
			case 'TSImportEqualsDeclaration': {
				const ref = n.moduleReference as Node;
				if (n.importKind !== 'type' && ref.type === 'TSExternalModuleReference')
					add(ref.expression as Node, n, 'require');
				break;
			}
			case 'ImportExpression':
				add(n.source as Node, n, 'import');
				break;
			case 'Identifier': {
				if (!is_reference(n, up, key, parent)) break;
				const name = (n as Node & { name: string }).name;
				const kind = requires.get(name);
				if (kind !== undefined) require_use(n, kind === 'own');
				else if (names.makers.has(name)) maker_use(n);
				break;
			}
			case 'MemberExpression': {
				const prop = prop_name(n);
				const object = unwrap(n.object as Node)!;
				if (prop === null) {
					// a computed key on the module namespace (`m[k]`) may be createRequire
					if (object.type === 'Identifier' && names.spaces.has(ident(object)))
						blind_at(n, 'a computed member of node:module: what it loads is not seen');
				} else if (prop === 'require' && is_module_object(object, names.spaces) !== null)
					require_use(n, is_module_object(object, names.spaces) === 'own');
				else if (prop === 'createRequire') maker_use(n);
				else if (prop === '_load' && is_module_class(object, names.spaces)) require_use(n, false);
				break;
			}
			case 'CallExpression':
				if (is_meta_glob(unwrap(n.callee as Node)!))
					blind_at(n, 'an import.meta.glob() of many files');
				else if (is_maker_call(n, names.makers)) {
					const own = from_own_url(n);
					require_use(n, own);
				}
				break;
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
						imports.push({ specifier: s, line: at_line(n), kind: 'import' });
				}
				break;
			}
		}
	}
	/** `createRequire` itself (`n`, a name or `x.createRequire`): called, it is read; else blind. */
	function maker_use(n: Node): void {
		const c = context(n);
		if (c.node?.type === 'CallExpression' && c.key === 'callee') return; // the call is read
		if (c.node?.type === 'UnaryExpression' && c.node.operator === 'typeof') return;
		blind_at(n, 'createRequire used as a value: what its require loads is not seen');
	}
	blind.sort((a, b) => a.line - b.line);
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

/** Wrappers an expression can sit in without changing what it is. */
const WRAPPERS: ReadonlySet<string> = new Set([
	'ParenthesizedExpression',
	'TSAsExpression',
	'TSSatisfiesExpression',
	'TSNonNullExpression',
	'ChainExpression'
]);

const COMPARISONS: ReadonlySet<string> = new Set(['===', '!==', '==', '!=']);

function ident(n: Node): string {
	return (n as Node & { name: string }).name;
}

/**
 * The names a file gives `createRequire` (`makers`: its own name, an import of it from `module`
 * or `node:module` under any name, and any name destructured from a `createRequire` key, as in
 * `const { createRequire: cr } = await import('node:module')`), and the names it gives the
 * `node:module` namespace itself (`spaces`: a default or namespace import, or a binding of
 * `require('module')` or `await import('module')`).
 */
function module_names(program: Node): { makers: Set<string>; spaces: Set<string> } {
	const makers = new Set(['createRequire']);
	const spaces = new Set<string>();
	const is_module = (v: unknown): boolean => v === 'module' || v === 'node:module';
	walk(program, (n) => {
		if (n.type === 'ImportDeclaration') {
			if (!is_module((n.source as Node).value)) return;
			for (const sp of n.specifiers as Node[]) {
				const local = ident(sp.local as Node);
				if (sp.type === 'ImportSpecifier') {
					const imported = sp.imported as Node & { name?: string; value?: string };
					if ((imported.name ?? imported.value) === 'createRequire') makers.add(local);
				} else spaces.add(local);
			}
		} else if (n.type === 'ObjectPattern') {
			for (const p of n.properties as Node[]) {
				if (p.type !== 'Property' || p_key(p) !== 'createRequire') continue;
				let v = p.value as Node;
				if (v.type === 'AssignmentPattern') v = v.left as Node;
				if (v.type === 'Identifier') makers.add(ident(v));
			}
		} else if (n.type === 'VariableDeclarator' && (n.id as Node).type === 'Identifier') {
			let init = unwrap(n.init as Node | null);
			if (init?.type === 'AwaitExpression') init = unwrap(init.argument as Node);
			if (init === null) return;
			const spec =
				init.type === 'ImportExpression'
					? literal(init.source as Node)
					: init.type === 'CallExpression' &&
						  (init.callee as Node).type === 'Identifier' &&
						  ident(init.callee as Node) === 'require'
						? literal((init.arguments as Node[])[0])
						: null;
			if (is_module(spec)) spaces.add(ident(n.id as Node));
		}
	});
	return { makers, spaces };
}

/** A non-computed key's name, or a string literal key. */
function p_key(p: Node): string | null {
	const k = p.key as Node & { name?: string };
	if (!p.computed && k.type === 'Identifier') return k.name!;
	return literal(k);
}

/** A member's property name: `a.b` and `a['b']` are `b`; any other computed key is null. */
function prop_name(m: Node): string | null {
	const p = m.property as Node & { name?: string };
	if (!m.computed) return p.name ?? null;
	return literal(p);
}

/**
 * Whether the Identifier `n`, at `key` of `up`, is a reference to a value: not a declared name,
 * a property key, a member's property, an assignment target or a name in a type.
 */
function is_reference(
	n: Node,
	up: Node | null,
	key: string,
	parent: ReadonlyMap<Node, { node: Node; key: string }>
): boolean {
	if (up === null) return true;
	if (up.type.startsWith('TS') && !WRAPPERS.has(up.type)) return false;
	switch (up.type) {
		case 'MemberExpression':
			return key !== 'property' || up.computed === true;
		case 'Property':
			if (key === 'key' && up.computed !== true) return false;
			return parent.get(up)?.node.type !== 'ObjectPattern';
		case 'MethodDefinition':
		case 'PropertyDefinition':
			return key !== 'key' || up.computed === true;
		case 'AssignmentPattern':
		case 'AssignmentExpression':
			return key !== 'left';
		case 'ArrayPattern':
		case 'RestElement':
		case 'UpdateExpression':
		case 'LabeledStatement':
		case 'BreakStatement':
		case 'ContinueStatement':
		case 'ImportSpecifier':
		case 'ImportDefaultSpecifier':
		case 'ImportNamespaceSpecifier':
		case 'ExportSpecifier':
			return false;
	}
	return key !== 'id' && key !== 'params';
}

/**
 * Whether `n` is a module object whose `.require` loads: `module` (`own`: it resolves from this
 * file), or `require.main`, `module.parent`, `process.mainModule` and a `node:module`
 * `.prototype` (`foreign`: they resolve from another module). Null for anything else.
 */
function is_module_object(n: Node, spaces: ReadonlySet<string>): 'own' | 'foreign' | null {
	if (n.type === 'Identifier') return ident(n) === 'module' ? 'own' : null;
	if (n.type !== 'MemberExpression') return null;
	const o = unwrap(n.object as Node)!;
	const p = prop_name(n);
	if (o.type !== 'Identifier') {
		return p === 'prototype' && is_module_class(o, spaces) ? 'foreign' : null;
	}
	const name = ident(o);
	if (
		(name === 'require' && p === 'main') ||
		(name === 'module' && p === 'parent') ||
		(name === 'process' && p === 'mainModule') ||
		(p === 'prototype' && spaces.has(name))
	)
		return 'foreign';
	return null;
}

/** `Module` itself: a `node:module` namespace name, or `module.constructor`. */
function is_module_class(n: Node, spaces: ReadonlySet<string>): boolean {
	if (n.type === 'Identifier') return spaces.has(ident(n));
	const o = unwrap((n.object as Node | undefined) ?? null);
	return (
		n.type === 'MemberExpression' &&
		o?.type === 'Identifier' &&
		ident(o) === 'module' &&
		prop_name(n) === 'constructor'
	);
}

/** A call of `createRequire`: by one of its `names`, or as `<anything>.createRequire(...)`. */
function is_maker_call(n: Node, names: ReadonlySet<string>): boolean {
	if (n.type !== 'CallExpression') return false;
	const c = unwrap(n.callee as Node)!;
	if (c.type === 'Identifier') return names.has((c as Node & { name: string }).name);
	return c.type === 'MemberExpression' && prop_name(c) === 'createRequire';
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

/**
 * Every node under `root`, in source order, with the node it sits in and the key it sits at (an
 * array element is at its array's key).
 */
function walk(root: Node, visit: (n: Node, up: Node | null, key: string) => void): void {
	const stack: Array<{ v: unknown; up: Node | null; key: string }> = [
		{ v: root, up: null, key: '' }
	];
	while (stack.length > 0) {
		const { v, up, key } = stack.pop()!;
		if (Array.isArray(v)) {
			for (let i = v.length - 1; i >= 0; i--) stack.push({ v: v[i], up, key });
			continue;
		}
		if (v === null || typeof v !== 'object') continue;
		const n = v as Node;
		const is_node = typeof n.type === 'string';
		if (is_node) visit(n, up, key);
		const keys = Object.keys(n);
		for (let i = keys.length - 1; i >= 0; i--) {
			const k = keys[i]!;
			if (k === 'type' || k === 'start' || k === 'end') continue;
			const c = n[k];
			if (c !== null && typeof c === 'object')
				stack.push({ v: c, up: is_node ? n : up, key: is_node ? k : key });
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
