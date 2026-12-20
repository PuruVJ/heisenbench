import { parseSync } from 'oxc-parser';
import type { EnvValue } from '../config.ts';

/*
 * The config's `define`, the way a bundler's define works: a global name (`__DEV__`) or a dotted
 * name off a global (`process.env.NODE_ENV`, or `process.env['NODE_ENV']`) read by the code is
 * replaced by its value, before anything counts it. A string value is JavaScript code, as in
 * Vite and esbuild: `'"production"'` (or `JSON.stringify('production')`) is the string
 * `production`, and `'production'` is a read of a global named `production`. Any other value is
 * its JSON literal. Only a read of the global is replaced:
 *
 *   - a name the code declares itself (a parameter, a `let`, an import, a function) is left alone
 *     wherever that declaration is in scope;
 *   - a write (`__DEV__ = 1`, `__DEV__++`, `delete process.env.NODE_ENV`, a destructuring target)
 *     is left alone;
 *   - a property name (`x.__DEV__`, `{ __DEV__: 1 }`, a class member), a label and an export name
 *     are not reads;
 *   - `{ __DEV__ }` becomes `{ __DEV__: false }`.
 *
 * The longest key wins: with `process.env` and `process.env.NODE_ENV` both defined,
 * `process.env.NODE_ENV` is the second's literal. env.ts applies the edits, as it does its own.
 */

interface Node {
	type: string;
	start: number;
	end: number;
	[key: string]: unknown;
}

export type Edit = [number, number, string];

/** The names (of identifiers that are never written) whose key `define` may hold. */
export function define_roots(define: Readonly<Record<string, EnvValue>>): Set<string> {
	return new Set(Object.keys(define).map((k) => k.split('.')[0]!));
}

const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const BLOCKS = new Set(['BlockStatement', 'StaticBlock', 'SwitchStatement', 'Program']);
const LOOPS = new Set(['ForStatement', 'ForInStatement', 'ForOfStatement']);

/** The names a binding pattern declares. */
function pattern_names(p: Node | null | undefined, out: Set<string>): void {
	if (!p) return;
	switch (p.type) {
		case 'Identifier':
			out.add(p.name as string);
			return;
		case 'ObjectPattern':
			for (const prop of p.properties as Node[])
				pattern_names(prop.type === 'RestElement' ? prop : (prop.value as Node), out);
			return;
		case 'ArrayPattern':
			for (const e of p.elements as Array<Node | null>) pattern_names(e, out);
			return;
		case 'AssignmentPattern':
			pattern_names(p.left as Node, out);
			return;
		case 'RestElement':
			pattern_names(p.argument as Node, out);
			return;
		default:
			return;
	}
}

/** `var` declarations in `n` (not in functions nested in it): they belong to the function. */
function hoisted_vars(n: unknown, out: Set<string>): void {
	if (Array.isArray(n)) {
		for (const x of n) hoisted_vars(x, out);
		return;
	}
	if (n === null || typeof n !== 'object') return;
	const node = n as Node;
	if (FUNCTIONS.has(node.type) || node.type === 'ClassBody') return;
	if (node.type === 'VariableDeclaration' && node.kind === 'var')
		for (const d of node.declarations as Node[]) pattern_names(d.id as Node, out);
	for (const k in node) {
		const v = node[k];
		if (v !== null && typeof v === 'object') hoisted_vars(v, out);
	}
}

/** The block-scoped declarations directly in a list of statements. */
function lexical(statements: readonly Node[], out: Set<string>): void {
	for (const s of statements) {
		const d =
			s.type === 'ExportNamedDeclaration' || s.type === 'ExportDefaultDeclaration'
				? (s.declaration as Node | null)
				: s;
		if (!d) continue;
		if (d.type === 'VariableDeclaration' && d.kind !== 'var')
			for (const x of d.declarations as Node[]) pattern_names(x.id as Node, out);
		else if ((d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') && d.id)
			out.add((d.id as Node).name as string);
		else if (d.type === 'ImportDeclaration')
			for (const sp of d.specifiers as Node[]) out.add((sp.local as Node).name as string);
	}
}

/** The names a node declares for the code inside it (null: it opens no scope). */
function scope_of(n: Node): Set<string> | null {
	if (FUNCTIONS.has(n.type)) {
		const names = new Set<string>();
		for (const p of n.params as Node[]) pattern_names(p, names);
		if (n.type === 'FunctionExpression' && n.id) names.add((n.id as Node).name as string);
		hoisted_vars(n.body, names);
		return names;
	}
	if (BLOCKS.has(n.type)) {
		const names = new Set<string>();
		if (n.type === 'Program') hoisted_vars(n.body, names);
		const statements =
			n.type === 'SwitchStatement'
				? (n.cases as Node[]).flatMap((c) => c.consequent as Node[])
				: (n.body as Node[]);
		lexical(statements, names);
		return names;
	}
	if (LOOPS.has(n.type)) {
		const head = (n.type === 'ForStatement' ? n.init : n.left) as Node | null;
		if (head?.type !== 'VariableDeclaration' || head.kind === 'var') return null;
		const names = new Set<string>();
		for (const d of head.declarations as Node[]) pattern_names(d.id as Node, names);
		return names;
	}
	if (n.type === 'CatchClause') {
		const names = new Set<string>();
		pattern_names(n.param as Node | null, names);
		return names;
	}
	if (n.type === 'ClassExpression' && n.id) return new Set([(n.id as Node).name as string]);
	return null;
}

/** The dotted name a member expression reads (`process.env.NODE_ENV`), or null. */
function dotted(n: Node): string | null {
	if (n.type === 'Identifier') return n.name as string;
	if (n.type !== 'MemberExpression') return null;
	const p = n.property as Node;
	const name = !n.computed
		? p.type === 'Identifier'
			? (p.name as string)
			: null
		: p.type === 'Literal' && typeof p.value === 'string'
			? p.value
			: null;
	if (name === null) return null;
	const o = dotted(n.object as Node);
	return o === null ? null : `${o}.${name}`;
}

/** The identifier a dotted name starts from. */
function root_of(n: Node): Node {
	return n.type === 'MemberExpression' ? root_of(n.object as Node) : n;
}

/** Expressions that stand where a name stood without parentheses: `a.b.c` reads the same in any place. */
const BARE = new Set(['Identifier', 'ThisExpression', 'MemberExpression']);

/**
 * The code a `define` value puts in place of a read, or null when a string value is not one
 * JavaScript expression. A string is code: as it is when it is a name, a property read or a
 * string, boolean or null literal; otherwise in parentheses, so it is one value wherever it
 * lands (`'1 + 2'` in `x * __N__` is `x * (1 + 2)`). Any other value is its JSON literal, a
 * number in parentheses (`(1).toFixed()`, `(-1)`).
 */
export function define_text(v: EnvValue): string | null {
	if (typeof v !== 'string')
		return typeof v === 'number' ? `(${JSON.stringify(v)})` : JSON.stringify(v);
	const code = v.trim();
	if (code === '') return null;
	const wrapped = `(${code})`;
	const parsed = parseSync('define.js', wrapped, { sourceType: 'module', lang: 'js' });
	if (parsed.errors.length > 0) return null;
	const body = parsed.program.body as unknown as Node[];
	const statement = body[0];
	if (body.length !== 1 || statement?.type !== 'ExpressionStatement') return null;
	const paren = statement.expression as Node;
	// the parentheses hold all of it: `1) + (2` is not one expression
	if (paren.type !== 'ParenthesizedExpression' || paren.start !== 0 || paren.end !== wrapped.length)
		return null;
	const inner = paren.expression as Node;
	const bare =
		BARE.has(inner.type) ||
		(inner.type === 'Literal' &&
			(typeof inner.value === 'string' ||
				typeof inner.value === 'boolean' ||
				inner.value === null) &&
			inner.regex === undefined);
	return bare ? code : wrapped;
}

function literal(v: EnvValue): string {
	const text = define_text(v);
	// config.ts checks every value when it reads the config
	if (text === null)
		throw new Error(`heisenbench: define: ${JSON.stringify(v)} is not one expression`);
	return text;
}

/** Children of `n` that are names, not reads: property keys, labels, export names. */
function not_read(n: Node, key: string): boolean {
	switch (n.type) {
		case 'MemberExpression':
			return key === 'property' && !n.computed;
		case 'Property':
		case 'MethodDefinition':
		case 'PropertyDefinition':
		case 'AccessorProperty':
			return key === 'key' && !n.computed;
		case 'LabeledStatement':
		case 'BreakStatement':
		case 'ContinueStatement':
			return key === 'label';
		case 'ExportSpecifier':
		case 'ExportAllDeclaration':
		case 'ImportSpecifier':
		case 'ImportDefaultSpecifier':
		case 'ImportNamespaceSpecifier':
		case 'MetaProperty':
			return true;
		default:
			return false;
	}
}

/** Children of `n` that bind names (declarations), never reads: skipped but for defaults and computed keys. */
function binds(n: Node, key: string): boolean {
	if (FUNCTIONS.has(n.type)) return key === 'params' || key === 'id';
	switch (n.type) {
		case 'VariableDeclarator':
			return key === 'id';
		case 'ClassDeclaration':
		case 'ClassExpression':
			return key === 'id';
		case 'CatchClause':
			return key === 'param';
		default:
			return false;
	}
}

/** Children of `n` that are written: the target of an assignment, `++`, `delete`. */
function written(n: Node, key: string): boolean {
	switch (n.type) {
		case 'AssignmentExpression':
		case 'ForInStatement':
		case 'ForOfStatement':
			return key === 'left';
		case 'UpdateExpression':
			return key === 'argument';
		case 'UnaryExpression':
			return key === 'argument' && n.operator === 'delete';
		default:
			return false;
	}
}

/**
 * The edits that put `define`'s literals in place of the global reads `program` makes. `define`
 * holds checked keys (config.ts): names, or names joined by dots.
 */
export function define_edits(program: Node, define: Readonly<Record<string, EnvValue>>): Edit[] {
	const roots = define_roots(define);
	const edits: Edit[] = [];
	const scopes: Array<Set<string>> = [];
	const declared = (name: string): boolean => scopes.some((s) => s.has(name));

	// a pattern's names are bound; only its default values and computed keys are read
	const walk_pattern = (p: unknown, target: boolean): void => {
		if (p === null || typeof p !== 'object') return;
		const n = p as Node;
		switch (n.type) {
			case 'Identifier':
				return;
			case 'ObjectPattern':
			case 'ObjectExpression':
				for (const prop of n.properties as Node[]) {
					if (prop.type === 'RestElement' || prop.type === 'SpreadElement')
						walk_pattern(prop.argument, target);
					else {
						if (prop.computed) walk(prop.key, null, '');
						walk_pattern(prop.value, target);
					}
				}
				return;
			case 'ArrayPattern':
			case 'ArrayExpression':
				for (const e of n.elements as unknown[]) walk_pattern(e, target);
				return;
			case 'AssignmentPattern':
				walk_pattern(n.left, target);
				walk(n.right, n, 'right');
				return;
			case 'RestElement':
			case 'SpreadElement':
				walk_pattern(n.argument, target);
				return;
			case 'ParenthesizedExpression':
				walk_pattern(n.expression, target);
				return;
			default:
				// an assignment target like `a.b[c] = 1`: its object and computed keys are read
				if (target && n.type === 'MemberExpression') {
					walk(n.object, n, 'object');
					if (n.computed) walk(n.property, n, 'property');
					return;
				}
				walk(n, null, '');
		}
	};

	const walk = (v: unknown, parent: Node | null, key: string): void => {
		if (Array.isArray(v)) {
			for (const x of v) walk(x, parent, key);
			return;
		}
		if (v === null || typeof v !== 'object') return;
		const n = v as Node;
		if (n.type === 'Identifier' || n.type === 'MemberExpression') {
			const name = dotted(n);
			if (name !== null && Object.hasOwn(define, name)) {
				const root = root_of(n);
				if (!declared(root.name as string)) {
					const text = literal(define[name]!);
					if (parent?.type === 'Property' && parent.shorthand && key === 'value')
						edits.push([parent.start, parent.end, `${root.name as string}: ${text}`]);
					else edits.push([n.start, n.end, text]);
					return;
				}
			}
			if (n.type === 'Identifier') return;
		}
		const scope = scope_of(n);
		if (scope !== null) scopes.push(scope);
		for (const k in n) {
			if (k === 'parent' || k === 'type' || k === 'start' || k === 'end') continue;
			const child = n[k];
			if (child === null || typeof child !== 'object') continue;
			if (not_read(n, k)) {
				// a shorthand `{ __DEV__ }` has its name as the key and its read as the value
				continue;
			}
			if (binds(n, k)) {
				for (const p of Array.isArray(child) ? child : [child]) walk_pattern(p, false);
				continue;
			}
			if (written(n, k)) {
				walk_pattern(child, true);
				continue;
			}
			walk(child, n, k);
		}
		if (scope !== null) scopes.pop();
	};

	if (roots.size > 0) walk(program, null, '');
	return edits;
}
