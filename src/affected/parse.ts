import { parseSync } from 'oxc-parser';

/*
 * The imports a source file names, read without running it (affected/graph.ts builds the graph
 * from them). What counts as an import:
 *
 *   import x from 'a'            static import, `import 'a'`, `import x = require('a')`
 *   export { x } from 'a'        re-exports, `export * from 'a'`
 *   import('a')                  a dynamic import with a literal string
 *   require('a')                 a direct call of `require` (also `require?.()`), or of a
 *                                function `createRequire(import.meta.url)` made, with a literal;
 *                                only a createRequire proven to come from node:module counts
 *   new URL('./a', import.meta.url)   a file the module reads by its own URL
 *   {#await import('a')}         in Svelte markup, an `import()` of a literal
 *
 * `import type` and `export type ... from` never load the module, so they are left out. An
 * `import { type A } from 'a'` is not left out: Node's type stripping keeps the statement, and it
 * loads `a`.
 *
 * The require reader is an allow list. It reads the forms above, and keeps quiet only on forms
 * that load nothing: `typeof require`, a comparison, `require.resolve(...)`,
 * `require.resolve.paths(...)`, `require.main` or `require.cache` only tested, `module.exports`,
 * the data members of `process`, and `globalThis.<name>` for a name that holds no loader. Every
 * other use of a loader root is a `blind` site with its line, whether or not anyone listed it:
 * `require`, a createRequire() result, `module`, `process` (also as imported from `process` or
 * `node:process`, under any name), `globalThis`, node:module, `eval`,
 * `Function`, `x.constructor` called or kept, `arguments` outside a function, a `.require()` or
 * `._load()` of any object, and an import of `vm`, `inspector` or `repl`. A loader root exported
 * (`export { req }`, `export const req = ...`, `export default req`, `export = req`, or a
 * function or class of a loader's name) is blind where it is exported. So are a computed
 * `import(x)` or `require(x)`, `import.meta.glob(...)`, a markup `import(` it cannot read, and a
 * file that does not parse. A name under a TypeScript node is a value unless the node holds only
 * types (TYPE_ONLY), so `<T>req`, `import x = M.createRequire` and `enum E { A = req }` follow
 * the rules above.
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
		const r = script_imports(ts ? 'component.ts' : 'component.js', body, offset, text, true);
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

/**
 * The imports of `code`, which starts at `offset` in `whole` (for its line numbers). `esm`: the
 * code is an ES module whatever its path says (a Svelte `<script>`).
 */
function script_imports(
	path: string,
	code: string,
	offset: number,
	whole: string,
	esm = false
): FileImports {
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
	const names = loader_names(program);
	// functions that require besides the global `require`: the names a createRequire() result is
	// bound to (`own`: made from this file's URL, so it resolves from here; `foreign`: not)
	const requires = new Map<string, 'own' | 'foreign'>();
	const parent = new Map<Node, { node: Node; key: string }>();
	const visits: Array<{ n: Node; up: Node | null; key: string }> = [];
	walk(program, (n, up, key) => {
		if (up !== null && !parent.has(n)) parent.set(n, { node: up, key });
		visits.push({ n, up, key });
		if (n.type !== 'VariableDeclarator') return;
		const id = n.id as Node & { name?: string };
		const init = unwrap(n.init as Node | null);
		if (id.type === 'Identifier' && init !== null && is_maker_call(init, names))
			requires.set(id.name!, from_own_url(init) ? 'own' : 'foreign');
	});
	// @why a file that is not .mjs or .mts may run as CommonJS (its package.json `type`, or Node's
	// syntax detection, decides at run time); there a top-level `var require` is the module
	// wrapper's own binding and keeps its value, so it hides nothing (test: affected.test.ts › in
	// CommonJS a top-level var or function named require)
	const scopes = scopes_of(visits, parent, !esm && !/\.m[jt]s$/.test(path));
	/** `n`'s parent past parentheses and TypeScript wrappers, and the key `n` (so wrapped) is at. */
	const context = (n: Node): { node: Node | null; key: string } => {
		let at = n;
		for (;;) {
			const p = parent.get(at);
			if (p === undefined) return { node: null, key: '' };
			if (!WRAPPERS.has(p.node.type)) return { node: p.node, key: p.key };
			at = p.node;
		}
	};
	const blind_at = (n: Node, why: string): void => {
		blind.push({ line: at_line(n), why });
	};
	/** Whether `n` is called: `n(...)`. */
	const is_callee = (n: Node): boolean => {
		const c = context(n);
		return c.node?.type === 'CallExpression' && c.key === 'callee';
	};
	/** The member `n.<p>` that `n` is the object of, or null. */
	const member_of = (n: Node): Node | null => {
		const c = context(n);
		return c.node?.type === 'MemberExpression' && c.key === 'object' ? c.node : null;
	};
	/** Whether `n`'s value is only tested: `typeof n`, or compared with `===`, `!==`, `==`, `!=`. */
	const only_tested = (n: Node): boolean => {
		const c = context(n);
		if (c.node?.type === 'UnaryExpression') return c.node.operator === 'typeof';
		return c.node?.type === 'BinaryExpression' && COMPARISONS.has(c.node.operator as string);
	};
	// @why an allow list, not a deny list: a form not named here can load code no one listed
	// (`require('module')._load`, `const m = require.main; m.require(...)`), so every use of a
	// loader root falls to `blind` unless it is one of the forms below (test: affected.test.ts ›
	// the require reader is an allow list)
	/**
	 * A require function `r` where it is used. Read: a direct call (its literal). Quiet, as they
	 * load nothing: `typeof r`, a comparison, `r.resolve(...)`, `r.resolve.paths(...)`, and
	 * `r.main` or `r.cache` only tested. A createRequire() call bound to a name is read where that
	 * name is used. Anything else is blind.
	 */
	const require_use = (r: Node, own: boolean): void => {
		if (is_callee(r)) {
			const call = context(r).node!;
			if (!own) blind_at(call, 'a require() that resolves from another module');
			else loaded((call.arguments as Node[])[0], call, 'require');
			return;
		}
		const c = context(r);
		if (
			c.node?.type === 'VariableDeclarator' &&
			c.key === 'init' &&
			(c.node.id as Node).type === 'Identifier' &&
			is_maker_call(r, names)
		)
			return; // bound to a name: read where that name is used
		if (only_tested(r)) return;
		const m = member_of(r);
		const p = m === null ? null : prop_name(m);
		if (m !== null && p === 'resolve') {
			if (is_callee(m)) return;
			const paths = member_of(m);
			if (paths !== null && prop_name(paths) === 'paths' && is_callee(paths)) return;
		}
		if (m !== null && (p === 'main' || p === 'cache') && only_tested(m)) return;
		blind_at(r, 'a require function used other than a direct call: what it loads is not seen');
	};
	/**
	 * What `node:module` loaded by `e` (a `require('module')` or `import('module')`) is used for.
	 * Allowed: a statement alone, a binding to a name the file's own names know (its uses are
	 * checked), a pattern of `createRequire` keys only, and `.createRequire(...)` called at once.
	 */
	const module_source = (e: Node): void => {
		let c = context(e);
		if (c.node?.type === 'AwaitExpression') c = context(c.node);
		const up = c.node;
		if (up?.type === 'ExpressionStatement') return;
		if (up?.type === 'VariableDeclarator' && c.key === 'init') {
			const id = up.id as Node;
			if (id.type === 'Identifier' && names.spaces.has(ident(id))) return;
			const keys = maker_pattern(id);
			if (keys !== null && keys.every((k) => names.makers.has(k))) return;
		}
		if (
			up?.type === 'MemberExpression' &&
			c.key === 'object' &&
			prop_name(up) === 'createRequire' &&
			is_callee(up)
		)
			return;
		blind_at(e, NODE_MODULE);
	};
	/** An import or require of `spec` by `at`: read, and checked when it is a loader module. */
	const loaded = (spec: Node | null | undefined, at: Node, kind: Import['kind']): void => {
		add(spec, at, kind);
		const s = literal(spec);
		if (s === null) return;
		if (CODE_MODULES.has(s))
			blind_at(at, `${s} runs code from a string: what it loads is not seen`);
		else if (is_module(s) && at.type !== 'ImportDeclaration') module_source(at);
		else if (is_process(s) && at.type !== 'ImportDeclaration') process_source(at);
	};
	/**
	 * What `process` loaded by `e` (a `require('process')` or `import('process')`) is used for:
	 * a statement alone, a binding to a name the file's own names know (its uses are checked),
	 * or a use `process_safe` allows.
	 */
	const process_source = (e: Node): void => {
		let at = e;
		let c = context(e);
		if (c.node?.type === 'AwaitExpression') c = context((at = c.node));
		const up = c.node;
		if (up?.type === 'ExpressionStatement') return;
		if (up?.type === 'VariableDeclarator' && c.key === 'init') {
			const id = up.id as Node;
			if (id.type === 'Identifier' && names.processes.has(ident(id))) return;
		}
		if (!process_safe(at)) blind_at(e, PROCESS_USE);
	};
	for (const { n, up, key } of visits) {
		switch (n.type) {
			case 'ImportDeclaration': {
				if (n.importKind === 'type') break;
				loaded(n.source as Node, n, 'import');
				const from = literal(n.source as Node);
				if (!is_module(from) && !is_process(from)) break;
				for (const sp of n.specifiers as Node[]) {
					if (sp.type !== 'ImportSpecifier' || sp.importKind === 'type') continue;
					const imported = sp.imported as Node & { name?: string; value?: string };
					const what = (imported.name ?? imported.value)!;
					if (is_module(from) && what !== 'createRequire') blind_at(sp, NODE_MODULE);
					if (is_process(from) && !PROCESS_DATA.has(what)) blind_at(sp, PROCESS_USE);
				}
				break;
			}
			case 'ExportNamedDeclaration':
			case 'ExportAllDeclaration':
				if (n.exportKind === 'type') break;
				if (n.source) {
					add(n.source as Node, n, 'import');
					const s = literal(n.source as Node);
					if (s !== null && (is_module(s) || is_process(s) || CODE_MODULES.has(s)))
						blind_at(n, `a re-export of ${s}: what its importers load is not seen`);
				} else {
					for (const sp of (n.specifiers as Node[] | undefined) ?? []) {
						const local = sp.local as Node & { name?: string };
						if (local.type === 'Identifier' && is_loader_name(local.name!, names, requires))
							blind_at(sp, `an export of ${local.name}: what its importers load is not seen`);
					}
					// @why `export const req = createRequire(...)` exports `req` as `export { req }` does:
					// its uses here are read, its importers' are not (test: affected.test.ts › an
					// exported declaration of a loader is unknown like export { name })
					const d = n.declaration as Node | null | undefined;
					if (d)
						for (const { name, at } of declared_names(d))
							if (is_loader_name(name, names, requires))
								blind_at(at, `an export of ${name}: what its importers load is not seen`);
				}
				break;
			case 'TSImportEqualsDeclaration': {
				const ref = n.moduleReference as Node;
				if (n.importKind !== 'type' && ref.type === 'TSExternalModuleReference')
					loaded(ref.expression as Node, n, 'require');
				break;
			}
			case 'ImportExpression':
				loaded(n.source as Node, n, 'import');
				break;
			case 'Identifier': {
				if (!is_reference(n, up, key, parent)) break;
				const name = ident(n);
				const kind = requires.get(name);
				if (kind !== undefined) require_use(n, kind === 'own');
				else if (names.makers.has(name)) {
					if (!is_callee(n) && !only_tested(n))
						blind_at(n, 'createRequire used as a value: what its require loads is not seen');
				} else if (names.spaces.has(name)) {
					const m = member_of(n);
					if (m === null || prop_name(m) !== 'createRequire' || !is_callee(m))
						blind_at(n, NODE_MODULE);
				} else if (names.processes.has(name)) {
					if (!process_safe(n)) blind_at(n, PROCESS_USE);
				} else if (is_local(n, name, parent, scopes)) {
					// a local of that name (`for (const module of list)`) is no loader; the real one
					// reaches it only through a use the rules here see
				} else if (name === 'require') require_use(n, true);
				else if (name === 'createRequire') {
					if (!only_tested(n))
						blind_at(n, 'a createRequire not imported from node:module: what it loads is not seen');
				} else if (name === 'module') {
					const m = member_of(n);
					if (!only_tested(n) && (m === null || prop_name(m) !== 'exports'))
						blind_at(n, 'a use of module other than module.exports: it can load code');
				} else if (name === 'process') {
					if (!process_safe(n)) blind_at(n, PROCESS_USE);
				} else if (name === 'globalThis' || name === 'global') {
					const m = member_of(n);
					const p = m === null ? null : prop_name(m);
					if (!only_tested(n) && (p === null || GLOBAL_LOADERS.has(p)))
						blind_at(n, `a use of ${name} that can reach the module loader`);
				} else if (name === 'eval') blind_at(n, CODE_FROM_STRING);
				else if (name === 'Function') {
					const c = context(n);
					const instance =
						c.node?.type === 'BinaryExpression' &&
						c.node.operator === 'instanceof' &&
						c.key === 'right';
					if (!instance && !only_tested(n)) blind_at(n, CODE_FROM_STRING);
				} else if (name === 'arguments' && !in_function(n, parent))
					blind_at(n, 'arguments outside a function: in CommonJS it holds require and module');
				break;
			}
			case 'MemberExpression': {
				const prop = prop_name(n);
				const object = unwrap(n.object as Node)!;
				if (prop === 'require' || prop === '_load') {
					const m = member_of(n);
					const p = m === null ? null : prop_name(m);
					if (is_callee(n) || (m !== null && (p === 'call' || p === 'apply' || p === 'bind')))
						blind_at(n, 'a .require() or ._load() of a module object: what it loads is not seen');
				} else if (prop === 'createRequire') {
					const named = object.type === 'Identifier' && names.spaces.has(ident(object));
					if (!named && !is_module_source(object))
						blind_at(n, 'a createRequire not imported from node:module: what it loads is not seen');
				} else if (prop === 'constructor' && !constructor_safe(n)) blind_at(n, CODE_FROM_STRING);
				break;
			}
			case 'CallExpression':
				if (is_meta_glob(unwrap(n.callee as Node)!))
					blind_at(n, 'an import.meta.glob() of many files');
				else if (is_maker_call(n, names)) require_use(n, from_own_url(n));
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
	/**
	 * Whether a use of `process` loads nothing: tested, a member the PROCESS_DATA list names, a
	 * PROCESS_EMITTERS method called as a statement (it returns `process`), or a pattern of
	 * PROCESS_DATA keys only. `process.mainModule`, `process.getBuiltinModule`, a computed key and
	 * `process` as a value are not.
	 */
	function process_safe(n: Node): boolean {
		if (only_tested(n)) return true;
		const m = member_of(n);
		if (m !== null) {
			const p = prop_name(m);
			if (p !== null && PROCESS_DATA.has(p)) return true;
			if (p === null || !PROCESS_EMITTERS.has(p) || !is_callee(m)) return false;
			return context(context(m).node!).node?.type === 'ExpressionStatement';
		}
		const c = context(n);
		if (c.node?.type !== 'VariableDeclarator' || c.key !== 'init') return false;
		const id = c.node.id as Node;
		if (id.type !== 'ObjectPattern') return false;
		return (id.properties as Node[]).every((p) => {
			const k = p.type === 'Property' && p.computed !== true ? p_key(p) : null;
			return k !== null && PROCESS_DATA.has(k);
		});
	}
	/**
	 * Whether `x.constructor` (`n`) cannot be used to make code from a string: tested, compared
	 * with `instanceof`, assigned to, or read for a member that is not `constructor`, `call`,
	 * `apply` or `bind` (`x.constructor.name`). Called, `new`ed or kept as a value, it may be
	 * `Function`.
	 */
	function constructor_safe(n: Node): boolean {
		if (only_tested(n)) return true;
		const c = context(n);
		if (c.node?.type === 'BinaryExpression' && c.node.operator === 'instanceof') return true;
		if (c.node?.type === 'AssignmentExpression' && c.key === 'left') return true;
		const m = member_of(n);
		const p = m === null ? null : prop_name(m);
		return p !== null && !FUNCTION_DOORS.has(p);
	}
	blind.sort((a, b) => a.line - b.line);
	return { imports, blind: blind.filter((b, i) => i === 0 || blind[i - 1]!.line !== b.line) };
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

/** `n` without the WRAPPERS around it. */
function unwrap(n: Node | null): Node | null {
	while (n !== null && WRAPPERS.has(n.type)) n = n.expression as Node;
	return n;
}

// @why one list for `unwrap` (what a binding holds) and `context` (where a use sits): when they
// differed, `const req = createRequire?.(url)` was quiet where bound and never learned as a
// require (test: affected.test.ts › a file that loads lib/b.cjs through a TypeScript wrapper, an
// import = or an optional createRequire call is never unaffected)
/** Wrappers an expression can sit in without changing what it is; each keeps it at `expression`. */
const WRAPPERS: ReadonlySet<string> = new Set([
	'ParenthesizedExpression',
	'TSAsExpression',
	'TSSatisfiesExpression',
	'TSNonNullExpression',
	'TSTypeAssertion',
	'TSInstantiationExpression',
	'ChainExpression'
]);

const COMPARISONS: ReadonlySet<string> = new Set(['===', '!==', '==', '!=']);

const NODE_MODULE = 'node:module used other than for createRequire: it can load code';

const PROCESS_USE = 'a use of process that can reach the module loader';

const CODE_FROM_STRING = 'code made from a string: what it loads is not seen';

/** Built-in modules that run code given as a string. */
const CODE_MODULES: ReadonlySet<string> = new Set(
	['vm', 'inspector', 'inspector/promises', 'repl'].flatMap((m) => [m, `node:${m}`])
);

/**
 * Members of `process` that hold data or do one thing and return no module: read or called, they
 * load nothing. Any member not named here (`mainModule`, `getBuiltinModule`, `binding`,
 * `dlopen`, one Node adds later) is blind.
 */
const PROCESS_DATA: ReadonlySet<string> = new Set([
	'abort',
	'allowedNodeEnvironmentFlags',
	'arch',
	'argv',
	'argv0',
	'availableMemory',
	'channel',
	'chdir',
	'config',
	'connected',
	'constrainedMemory',
	'cpuUsage',
	'cwd',
	'debugPort',
	'disconnect',
	'emit',
	'emitWarning',
	'env',
	'eventNames',
	'execArgv',
	'execPath',
	'exit',
	'exitCode',
	'features',
	'getActiveResourcesInfo',
	'getMaxListeners',
	'getegid',
	'geteuid',
	'getgid',
	'getgroups',
	'getuid',
	'hasUncaughtExceptionCaptureCallback',
	'hrtime',
	'kill',
	'listenerCount',
	'listeners',
	'loadEnvFile',
	'memoryUsage',
	'nextTick',
	'noDeprecation',
	'pid',
	'platform',
	'ppid',
	'rawListeners',
	'release',
	'report',
	'resourceUsage',
	'send',
	'setSourceMapsEnabled',
	'setUncaughtExceptionCaptureCallback',
	'sourceMapsEnabled',
	'stderr',
	'stdin',
	'stdout',
	'threadCpuUsage',
	'throwDeprecation',
	'title',
	'traceDeprecation',
	'umask',
	'uptime',
	'version',
	'versions'
]);

/** Methods of `process` that return `process` itself: safe only as a statement. */
const PROCESS_EMITTERS: ReadonlySet<string> = new Set([
	'addListener',
	'off',
	'on',
	'once',
	'prependListener',
	'prependOnceListener',
	'removeAllListeners',
	'removeListener',
	'setMaxListeners'
]);

/**
 * Global names that reach the module loader or make code from a string. `globalThis.<name>` for
 * any other literal name holds no loader; a computed key may be one of these, so it is blind.
 */
const GLOBAL_LOADERS: ReadonlySet<string> = new Set([
	'Function',
	'eval',
	'global',
	'globalThis',
	'module',
	'process',
	'require',
	'self',
	'window'
]);

/** Members of a function that call it: on a `.constructor` they may run `Function`. */
const FUNCTION_DOORS: ReadonlySet<string> = new Set(['apply', 'bind', 'call', 'constructor']);

function ident(n: Node): string {
	return (n as Node & { name: string }).name;
}

function is_module(v: unknown): boolean {
	return v === 'module' || v === 'node:module';
}

/** Whether `v` names the built-in `process` module, which exports the global `process`. */
function is_process(v: unknown): boolean {
	return v === 'process' || v === 'node:process';
}

/** Whether `name` is a loader root: exported, its importers could load through it unseen. */
function is_loader_name(
	name: string,
	names: LoaderNames,
	requires: ReadonlyMap<string, unknown>
): boolean {
	return (
		name === 'require' ||
		requires.has(name) ||
		names.makers.has(name) ||
		names.spaces.has(name) ||
		names.processes.has(name) ||
		GLOBAL_LOADERS.has(name) ||
		name === 'createRequire' ||
		name === 'arguments'
	);
}

const FUNCTIONS: ReadonlySet<string> = new Set([
	'ArrowFunctionExpression',
	'FunctionDeclaration',
	'FunctionExpression'
]);

/** The parameters of the CommonJS module wrapper. */
const WRAPPER: ReadonlySet<string> = new Set([
	'require',
	'module',
	'exports',
	'__filename',
	'__dirname'
]);

/** Nodes that hold `let`, `const`, `class` and block function declarations. */
const BLOCKS: ReadonlySet<string> = new Set([
	'BlockStatement',
	'CatchClause',
	'ForInStatement',
	'ForOfStatement',
	'ForStatement',
	'Program',
	'StaticBlock',
	'SwitchStatement'
]);

type Parents = ReadonlyMap<Node, { node: Node; key: string }>;

/** The nearest node above `n` whose type is in `types`, or null. */
function nearest(n: Node, types: ReadonlySet<string>, parent: Parents): Node | null {
	for (let p = parent.get(n); p !== undefined; p = parent.get(p.node))
		if (types.has(p.node.type)) return p.node;
	return null;
}

/**
 * The names an exported declaration binds, each with the node that binds it: the declarator of a
 * `var`, `let` or `const` (every name in its pattern), and a function, a class or an `import x =`
 * with its name. A type, enum or namespace binds no loader.
 */
function declared_names(d: Node): Array<{ name: string; at: Node }> {
	if (d.type === 'VariableDeclaration')
		return (d.declarations as Node[]).flatMap((x) =>
			bound_names(x.id as Node).map((name) => ({ name, at: x }))
		);
	if (
		d.type === 'FunctionDeclaration' ||
		d.type === 'ClassDeclaration' ||
		d.type === 'TSImportEqualsDeclaration'
	)
		return bound_names(d.id as Node | null).map((name) => ({ name, at: d }));
	return [];
}

/** The names a binding pattern declares. */
function bound_names(p: Node | null | undefined, out: string[] = []): string[] {
	if (!p) return out;
	switch (p.type) {
		case 'Identifier':
			out.push(ident(p));
			break;
		case 'ObjectPattern':
			for (const q of p.properties as Node[])
				bound_names(q.type === 'RestElement' ? (q.argument as Node) : (q.value as Node), out);
			break;
		case 'ArrayPattern':
			for (const q of p.elements as Array<Node | null>) bound_names(q, out);
			break;
		case 'AssignmentPattern':
			bound_names(p.left as Node, out);
			break;
		case 'RestElement':
			bound_names(p.argument as Node, out);
			break;
		case 'TSParameterProperty':
			bound_names(p.parameter as Node, out);
			break;
	}
	return out;
}

/**
 * The names each scope node declares: `var` in its function (or the program), `let`, `const`,
 * `class` and function declarations in their block, parameters and a function or class
 * expression's own name in that function or class, a catch parameter in its clause, and imports
 * in the program. TypeScript's `declare` names a global, so it declares nothing. When the file
 * may be CommonJS (`cjs`), a `var` or function declaration at the top of the program declares no
 * name of the module wrapper (`require`, `module`, ...): it redeclares the wrapper's parameter.
 */
function scopes_of(
	visits: ReadonlyArray<{ n: Node; up: Node | null }>,
	parent: Parents,
	cjs: boolean
): Map<Node, Set<string>> {
	const scopes = new Map<Node, Set<string>>();
	const program = visits[0]?.n ?? null;
	const put = (scope: Node | null, names: readonly string[], hoisted = false): void => {
		if (scope === null) return;
		let s = scopes.get(scope);
		if (s === undefined) scopes.set(scope, (s = new Set()));
		for (const x of names) if (!(cjs && hoisted && scope === program && WRAPPER.has(x))) s.add(x);
	};
	for (const { n } of visits) {
		if (n.declare === true) continue;
		switch (n.type) {
			case 'VariableDeclaration': {
				const at =
					n.kind === 'var'
						? (nearest(n, FUNCTIONS, parent) ?? program)
						: nearest(n, BLOCKS, parent);
				for (const d of n.declarations as Node[])
					put(at, bound_names(d.id as Node), n.kind === 'var');
				break;
			}
			case 'FunctionDeclaration':
			case 'ClassDeclaration':
				if (n.id)
					put(
						nearest(n, BLOCKS, parent),
						bound_names(n.id as Node),
						n.type === 'FunctionDeclaration'
					);
				for (const q of (n.params as Node[] | undefined) ?? []) put(n, bound_names(q));
				break;
			case 'FunctionExpression':
			case 'ClassExpression':
				if (n.id) put(n, bound_names(n.id as Node));
				for (const q of (n.params as Node[] | undefined) ?? []) put(n, bound_names(q));
				break;
			case 'ArrowFunctionExpression':
				for (const q of n.params as Node[]) put(n, bound_names(q));
				break;
			case 'CatchClause':
				put(n, bound_names(n.param as Node | null));
				break;
			case 'ImportDeclaration':
				for (const sp of n.specifiers as Node[]) put(program, [ident(sp.local as Node)]);
				break;
			case 'TSImportEqualsDeclaration':
				put(program, [ident(n.id as Node)]);
				break;
		}
	}
	return scopes;
}

/** Whether the reference `n` to `name` is to a local some scope around it declares. */
function is_local(n: Node, name: string, parent: Parents, scopes: Map<Node, Set<string>>): boolean {
	for (let p = parent.get(n); p !== undefined; p = parent.get(p.node))
		if (scopes.get(p.node)?.has(name) === true) return true;
	return false;
}

/** Whether `n` sits inside a function that is not an arrow (its own `arguments`). */
function in_function(n: Node, parent: ReadonlyMap<Node, { node: Node; key: string }>): boolean {
	for (let p = parent.get(n); p !== undefined; p = parent.get(p.node))
		if (p.node.type === 'FunctionDeclaration' || p.node.type === 'FunctionExpression') return true;
	return false;
}

/** The names a file gives to what it loads from `node:module`. */
interface LoaderNames {
	/** Names bound to `createRequire` itself. */
	readonly makers: ReadonlySet<string>;
	/** Names bound to the `node:module` namespace. */
	readonly spaces: ReadonlySet<string>;
	/** Names bound to the `process` module (the global `process`) by an import or a require. */
	readonly processes: ReadonlySet<string>;
}

/**
 * The names a file proves come from `node:module` (or `module`): `makers`, bound to
 * `createRequire` by a named import (under any local name) or a pattern of `createRequire` keys
 * only on `require('module')` or `await import('module')`; `spaces`, bound to the namespace by a
 * default or namespace import, `import M = require('module')`, or a plain binding of
 * `require('module')` or `await import('module')`. Nothing else counts as node:module.
 * `processes`, bound to the `process` module by a default or namespace import, or a plain binding
 * of `require('process')` or `await import('process')` (either spelling).
 */
function loader_names(program: Node): LoaderNames {
	const makers = new Set<string>();
	const spaces = new Set<string>();
	const processes = new Set<string>();
	walk(program, (n) => {
		if (n.type === 'ImportDeclaration') {
			if (n.importKind === 'type') return;
			if (is_process((n.source as Node).value)) {
				for (const sp of n.specifiers as Node[])
					if (sp.type !== 'ImportSpecifier') processes.add(ident(sp.local as Node));
				return;
			}
			if (!is_module((n.source as Node).value)) return;
			for (const sp of n.specifiers as Node[]) {
				const local = ident(sp.local as Node);
				if (sp.type === 'ImportSpecifier') {
					const imported = sp.imported as Node & { name?: string; value?: string };
					if (sp.importKind !== 'type' && (imported.name ?? imported.value) === 'createRequire')
						makers.add(local);
				} else spaces.add(local);
			}
		} else if (n.type === 'TSImportEqualsDeclaration') {
			const ref = n.moduleReference as Node;
			if (
				n.importKind !== 'type' &&
				ref.type === 'TSExternalModuleReference' &&
				is_module(literal(ref.expression as Node))
			)
				spaces.add(ident(n.id as Node));
		} else if (n.type === 'VariableDeclarator') {
			const init = unwrap(n.init as Node | null);
			const id = n.id as Node;
			if (init === null) return;
			if (id.type === 'Identifier' && is_builtin_source(init, is_process)) processes.add(ident(id));
			if (!is_module_source(init)) return;
			if (id.type === 'Identifier') spaces.add(ident(id));
			else for (const k of maker_pattern(id) ?? []) makers.add(k);
		}
	});
	return { makers, spaces, processes };
}

/**
 * The local names of a pattern whose keys are all `createRequire` (`{ createRequire: cr }`), or
 * null for any other pattern (another key, a computed key, a rest element).
 */
function maker_pattern(id: Node): string[] | null {
	if (id.type !== 'ObjectPattern') return null;
	const out: string[] = [];
	for (const p of id.properties as Node[]) {
		if (p.type !== 'Property' || p.computed === true || p_key(p) !== 'createRequire') return null;
		let v = p.value as Node;
		if (v.type === 'AssignmentPattern') v = v.left as Node;
		if (v.type !== 'Identifier') return null;
		out.push(ident(v));
	}
	return out;
}

/**
 * Whether `n` loads `node:module` itself: `require('module')` or `await import('module')` (either
 * spelling, in parentheses or not).
 */
function is_module_source(n: Node): boolean {
	return is_builtin_source(n, is_module);
}

/** Whether `n` is `require(x)` or `await import(x)` of a literal `x` that `which` names. */
function is_builtin_source(n: Node, which: (v: unknown) => boolean): boolean {
	let e = unwrap(n)!;
	if (e.type === 'AwaitExpression') {
		e = unwrap(e.argument as Node)!;
		return e.type === 'ImportExpression' && which(literal(e.source as Node));
	}
	const callee = e.type === 'CallExpression' ? unwrap(e.callee as Node) : null;
	return (
		callee?.type === 'Identifier' &&
		ident(callee) === 'require' &&
		which(literal((e.arguments as Node[])[0]))
	);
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
	// @why an allow list, like the reader: only a TypeScript node TYPE_ONLY names holds no value.
	// Any other one (`export = x`, `<T>x`, `x<T>`, an enum member's value, `import a = x`, one a
	// later TypeScript adds) holds `x` as a value (test: affected.test.ts › a loader under a
	// TypeScript value node is unknown, one line each)
	if (TYPE_ONLY.has(up.type)) return false;
	switch (up.type) {
		case 'TSQualifiedName':
			return qualified_value(up, key, parent);
		case 'TSParameterProperty':
			return key !== 'parameter';
		case 'MemberExpression':
			return key !== 'property' || up.computed === true;
		case 'Property':
			if (key === 'key' && up.computed !== true) return false;
			return parent.get(up)?.node.type !== 'ObjectPattern';
		case 'MethodDefinition':
		case 'PropertyDefinition':
		case 'AccessorProperty':
		case 'TSAbstractMethodDefinition':
		case 'TSAbstractPropertyDefinition':
		case 'TSAbstractAccessorProperty':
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
 * TypeScript nodes whose Identifier children are names in a type, a type's keys or parameters:
 * never a value. Every other TypeScript node is read as holding a value (`is_reference`).
 * Declarations' own names (`id`, `params`) are not references by the general rule, so
 * `TSTypeAliasDeclaration`, `TSEnumDeclaration`, `TSFunctionType` and the like need no entry.
 */
const TYPE_ONLY: ReadonlySet<string> = new Set([
	'TSClassImplements',
	'TSImportType',
	'TSIndexSignature',
	'TSInterfaceHeritage',
	'TSMappedType',
	'TSMethodSignature',
	'TSNamedTupleMember',
	'TSPropertySignature',
	'TSTypeParameter',
	'TSTypePredicate',
	'TSTypeQuery',
	'TSTypeReference'
]);

/**
 * Whether the Identifier at `key` of the qualified name `q` (`a.b.c`) is a value: only the first
 * name, and only in `import x = a.b.c`, which reads `a` and its members. In a type or a namespace
 * name it is not.
 */
function qualified_value(q: Node, key: string, parent: Parents): boolean {
	if (key !== 'left') return false;
	let top = q;
	while (parent.get(top)?.node.type === 'TSQualifiedName') top = parent.get(top)!.node;
	return parent.get(top)?.node.type === 'TSImportEqualsDeclaration';
}

/**
 * A call of `createRequire` proven to come from node:module: by a name `loader_names` found, or
 * as `.createRequire(...)` of a namespace name or of `require('module')` / `await import('module')`.
 */
function is_maker_call(n: Node, names: LoaderNames): boolean {
	if (n.type !== 'CallExpression') return false;
	const c = unwrap(n.callee as Node)!;
	if (c.type === 'Identifier') return names.makers.has(ident(c));
	if (c.type !== 'MemberExpression' || prop_name(c) !== 'createRequire') return false;
	const o = unwrap(c.object as Node)!;
	return (o.type === 'Identifier' && names.spaces.has(ident(o))) || is_module_source(o);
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
