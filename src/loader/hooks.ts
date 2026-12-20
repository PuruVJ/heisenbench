import { LoaderCore } from './core.ts';
import type { LoaderConfig } from './core.ts';
import { resolve_source_async } from './resolve.ts';
import { claim_root } from './one-root.ts';
import { own_url } from '../own.ts';

/*
 * Loader hooks for `module.register`:
 *
 *   import { register } from 'node:module';
 *   register('heisenbench/hooks', import.meta.url, { data: { root: process.cwd() } });
 *
 * The hooks run off-thread; the counter modules they serve import the runtime on the main thread.
 * One process measures one root (one-root.ts): this thread claims the root it is given, and
 * every counter module it serves claims the same root on the main thread when it runs.
 * Two limits, not hidden:
 *   - this thread sees a root the main thread claimed only if the claim came before the thread
 *     started (the first `module.register` of any loader); a later claim it does not see;
 *   - counted CommonJS loaded through these hooks imports no counter module, so it never claims
 *     its root on the main thread. Only counted ES modules do.
 */

interface ResolveResult {
	url: string;
	format?: string | null;
	shortCircuit?: boolean;
}

interface LoadResult {
	format: string | null | undefined;
	source?: string | ArrayBuffer | Uint8Array | null;
	shortCircuit?: boolean;
}

type NextResolve = (specifier: string, context: object) => Promise<ResolveResult>;
type NextLoad = (url: string, context: object) => Promise<LoadResult>;

let core: LoaderCore | null = null;

/** Prepended to each counter module: the main thread claims this thread's root. */
let claim = '';

function start(config: LoaderConfig): LoaderCore {
	const root = claim_root(config.root, { thread: 'hooks' });
	claim = `import { claim_root } from ${JSON.stringify(own_url('loader/one-root').href)};claim_root(${JSON.stringify(root)});\n`;
	return new LoaderCore(config);
}

export function initialize(data: LoaderConfig | undefined): void {
	core = start(data ?? { root: process.cwd() });
}

function get_core(): LoaderCore {
	if (!core) core = start({ root: process.cwd() });
	return core;
}

export async function resolve(
	specifier: string,
	context: object,
	next: NextResolve
): Promise<ResolveResult> {
	const c = get_core();
	if (c.is_virtual(specifier)) return { url: specifier, shortCircuit: true };
	const r = await resolve_source_async(specifier, context as { parentURL?: string }, next);
	const ctx = context as { parentURL?: string; conditions?: string[] };
	c.note_resolved(r.url, ctx.parentURL, ctx.conditions);
	const url = c.with_generation(r.url, ctx.parentURL);
	return url === r.url ? r : { ...r, url };
}

export async function load(url: string, context: object, next: NextLoad): Promise<LoadResult> {
	const c = get_core();
	if (c.is_virtual(url))
		return { format: 'module', source: claim + c.virtual_source(url), shortCircuit: true };
	if (!c.should_instrument(url)) {
		if (c.is_plain_typescript(url))
			return { format: 'module', source: c.plain_typescript(url), shortCircuit: true };
		const r = await next(url, context);
		if (r.format !== 'module' && r.format !== 'commonjs') return r;
		// off-thread, CommonJS may come without its source: `define` applies to it too
		if (r.source == null && r.format !== 'commonjs') return r;
		const src =
			r.source == null
				? c.read(url)
				: typeof r.source === 'string'
					? r.source
					: Buffer.from(r.source as Uint8Array).toString('utf8');
		const source = c.uncounted(url, src, r.format);
		return source === null ? r : { ...r, source, shortCircuit: true };
	}
	if (c.needs_own_read(url)) {
		return {
			format: 'module',
			source: c.instrument(url, c.read(url), null)?.code ?? '',
			shortCircuit: true
		};
	}
	const r = await next(url, context);
	if (r.source == null) return r;
	const src =
		typeof r.source === 'string' ? r.source : Buffer.from(r.source as Uint8Array).toString('utf8');
	const out = c.instrument(url, src, r.format);
	if (out === null) return r;
	return { format: out.format, source: out.code, shortCircuit: true };
}
