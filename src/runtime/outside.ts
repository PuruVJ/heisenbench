import { AsyncResource, createHook, executionAsyncResource } from 'node:async_hooks';
import type { HookCallbacks } from 'node:async_hooks';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';

/*
 * Real callbacks that a case's code left outside the measuring window (its module's top level,
 * `setup`, `teardown`, the fresh copy's import) never run inside the window (issue #41).
 *
 * The window turns the real event loop on every fake-loop step (Determinism.settle), so a real
 * timer or read that outside code left pending could run inside it, at a point the real clock
 * picks, and be counted. Three layers stop that:
 *
 * - Held back. Once a case's code first runs, the real timers (setTimeout, setInterval,
 *   setImmediate, on globalThis and node:timers), node:timers/promises sleeps, fs callbacks and
 *   fs.promises results, and fetch know about the window: a callback started outside it that comes
 *   due while it is open waits. So does the settling of a promise they return, and a `then`
 *   callback that outside code put on it waits apart from that, so a case that awaits it can go on
 *   while setup's own callbacks stay held.
 *   A real timer function kept by reference and called inside the window goes to the window's fake
 *   loop, like the global one.
 * - Released uncounted. A case may wait on held work (a promise that setup's read or timer
 *   settles). When the fake loop has nothing left to run and the case has not finished, the window
 *   runs what waits as code outside it: the window's clock, randomness, fake timers and IO lifted,
 *   and every counter put back after (release_held). The case then goes on, counted. Outside work
 *   enters the window only there, when every fake timer has run, so where the case goes on among
 *   its own fake timers never depends on the real clock.
 * - Seen. Anything else (a socket, a worker message, zlib or crypto work started outside) cannot be
 *   held back. While a window is open, an async hook marks each event-loop callback of a resource
 *   made before the window opened; steps counted from it until the next event-loop callback are
 *   foreign (Determinism.foreign_steps), and the runner fails the case instead of reporting them.
 *
 * Code here runs while a window is open, so it avoids the priced built-ins (see determinism.ts).
 */

const require = createRequire(import.meta.url);

type Fn = (...args: never[]) => unknown;
type Obj = Record<string, unknown>;

interface Pending {
	_destroyed?: boolean;
	done?: boolean;
}

interface Shared {
	/** Windows open now (any Determinism). */
	open: number;
	/** Callbacks that came due while a window was open, to run once it closes. */
	deferred: Array<() => void>;
	flush_queued: boolean;
	installed: boolean;
	/** Async id ranges (from, to) of resources that callbacks released in this window made. */
	released: number[];
	/**
	 * One-shot outside work that may not have ended: a real timeout or immediate (Node marks it
	 * `_destroyed` once it ran or was cleared), or a token for an fs callback or a promise.
	 * Not intervals, sockets or other work that may never end.
	 */
	pending: Pending[];
	/** The real functions, from before anything here wrapped them. */
	real: {
		setTimeout: typeof setTimeout;
		setImmediate: typeof setImmediate;
	};
}

// One state per process, even if a second copy of this module loads after the wrappers are in:
// its own "real" setImmediate would be a wrapper, and the window's turns would go to the fake loop.
const KEY = Symbol.for('heisenbench.outside');
const shared = ((globalThis as unknown as Record<symbol, Shared | undefined>)[KEY] ??= {
	open: 0,
	deferred: [],
	flush_queued: false,
	installed: false,
	released: [],
	pending: [],
	real: { setTimeout, setImmediate }
});

/** The real setImmediate, never a wrapper: the window's own turn of the event loop. */
export const real_set_immediate = shared.real.setImmediate;

/** `f` now, or once no window is open. */
function after_window(f: () => void): void {
	if (shared.open > 0) {
		const d = shared.deferred;
		d[d.length] = f;
	} else f();
}

function flush(): void {
	shared.flush_queued = false;
	if (shared.open > 0) return;
	const list = shared.deferred;
	shared.deferred = [];
	// each on its own turn, so one that throws does not drop the rest; a window opened since waits
	for (let i = 0; i < list.length; i++) {
		const f = list[i];
		real_set_immediate(() => after_window(f));
	}
}

/** A promise that resolves once the callbacks held until the last window closed have run. */
export function outside_flushed(): Promise<void> {
	// window_left queued the flush first; it queues each callback for the next turn, and the
	// second hop here runs after them (immediates run in the order they were queued)
	return new Promise((resolve) => {
		real_set_immediate(() => real_set_immediate(resolve));
	});
}

/**
 * Whether one-shot work that outside code started may still end: a real timeout, immediate, fs
 * callback or promise it started has not run or settled yet. While it may, a case waiting on
 * nothing the fake loop runs is not stuck (Determinism.settle).
 */
export function outside_pending(): boolean {
	const list = shared.pending;
	let n = 0;
	for (let i = 0; i < list.length; i++) {
		const x = list[i];
		if (x.done !== true && x._destroyed !== true) list[n++] = x;
	}
	list.length = n;
	return n > 0;
}

function track(x: Pending): void {
	const list = shared.pending;
	list[list.length] = x;
}

/** Whether callbacks wait for the window to close. */
export function holding(): boolean {
	return shared.deferred.length > 0;
}

/**
 * Run the callbacks that wait for the window to close now, each through `uncounted`, as code
 * outside the window: the guards here see no window open, so what they start is outside work too
 * (held if it comes due inside a window, seen by the async hook if it cannot be held). The caller
 * lifts the window's own patches around this (Determinism.settle).
 */
export function release_held(uncounted: (f: () => void) => void): void {
	const list = shared.deferred;
	shared.deferred = [];
	const open = shared.open;
	const from = new AsyncResource('HEISENBENCH_RELEASE').asyncId();
	shared.open = 0;
	try {
		for (let i = 0; i < list.length; i++) {
			const f = list[i];
			try {
				uncounted(f);
			} catch (e) {
				// as if it had thrown on its own turn of the event loop
				real_set_immediate(() => {
					throw e;
				});
			}
		}
	} finally {
		shared.open = open;
		const r = shared.released;
		r[r.length] = from;
		r[r.length] = new AsyncResource('HEISENBENCH_RELEASE').asyncId();
	}
}

/** A window opened. */
export function window_entered(): void {
	if (shared.open++ === 0) {
		shared.released.length = 0;
		outside_pending(); // drop what ended
	}
}

/** A window closed: what came due while it was open runs on the next turns of the event loop. */
export function window_left(): void {
	shared.open--;
	if (shared.open === 0 && shared.deferred.length > 0 && !shared.flush_queued) {
		shared.flush_queued = true;
		real_set_immediate(flush);
	}
}

/** `cb` that waits for the window to close when it comes due while one is open. */
function guarded<F extends Fn>(cb: F, token?: Pending): F {
	return function (this: unknown, ...args: unknown[]) {
		if (token) token.done = true;
		if (shared.open === 0) return Reflect.apply(cb, this, args);
		after_window(() => {
			Reflect.apply(cb, this, args);
		});
		return undefined;
	} as unknown as F;
}

const RealPromise = Promise;
const real_then = Promise.prototype.then;

/** A `then` callback that outside code registered: if it comes due while a window is open, it waits. */
function later(cb: Fn): Fn {
	return function (this: unknown, v: unknown) {
		if (shared.open === 0) return Reflect.apply(cb, this, [v]);
		return new RealPromise((resolve, reject) => {
			after_window(() => {
				try {
					resolve(Reflect.apply(cb, undefined, [v]));
				} catch (e) {
					reject(e);
				}
			});
		});
	} as Fn;
}

/**
 * The promise of real work started outside the window. Inside a window it settles when the window
 * releases held work (Determinism.settle, when the fake loop is idle): a case that awaits it then
 * goes on (its await registers inside the window). A callback that outside code registers on it (`then`, `catch`, `finally`, an `await` in an async function, which
 * calls `then` because this is not a plain Promise) waits if it comes due while a window is open.
 * Promises made from it by `then` are of this class too, so a chain holds at every link.
 */
class OutsidePromise<T> extends RealPromise<T> {
	// a promise subclass: being awaited is its purpose, and its own `then` is how it sees who waits
	// oxlint-disable-next-line unicorn/no-thenable
	override then<A = T, B = never>(
		onfulfilled?: ((value: T) => A | PromiseLike<A>) | null,
		onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null
	): Promise<A | B> {
		if (shared.open === 0) {
			if (typeof onfulfilled === 'function')
				onfulfilled = later(onfulfilled as Fn) as typeof onfulfilled;
			if (typeof onrejected === 'function')
				onrejected = later(onrejected as Fn) as typeof onrejected;
		}
		return super.then(onfulfilled, onrejected);
	}
}

/**
 * `p` as an OutsidePromise. When `p` settles inside a window, its settling waits like a held
 * callback: settling at once would let the case go on at a point the real clock picks, between its
 * own fake timers, and on a turn the async hook takes as outside work.
 */
function held<T>(p: Promise<T>): Promise<T> {
	const token: Pending = { done: false };
	track(token);
	return new OutsidePromise<T>((resolve, reject) => {
		Reflect.apply(real_then, p, [
			(v: T) => {
				token.done = true;
				after_window(() => resolve(v));
			},
			(e: unknown) => {
				token.done = true;
				after_window(() => reject(e));
			}
		]);
	});
}

/** `wrapper` carrying `orig`'s own properties (util.promisify.custom, fs.realpath.native). */
function like<F extends Fn>(wrapper: F, orig: Fn): F {
	for (const key of Reflect.ownKeys(orig)) {
		if (key === 'length' || key === 'name' || key === 'prototype') continue;
		const desc = Object.getOwnPropertyDescriptor(orig, key);
		if (desc) Object.defineProperty(wrapper, key, desc);
	}
	Object.defineProperty(wrapper, 'name', { value: orig.name, configurable: true });
	return wrapper;
}

function put(owner: Obj, prop: string, value: unknown): void {
	const desc = Object.getOwnPropertyDescriptor(owner, prop);
	if (desc && !desc.configurable) {
		if (desc.writable) owner[prop] = value;
		return;
	}
	Object.defineProperty(owner, prop, {
		value,
		writable: true,
		configurable: true,
		enumerable: desc ? desc.enumerable : true
	});
}

/** fs functions whose callback is a listener called again and again, matched by identity later. */
const LISTENERS = new Set(['watch', 'watchFile', 'unwatchFile']);

/**
 * Teach the real timers, fs, fetch and timers/promises about the window (see the top of this
 * file). Once per process, before a case's code first runs, never while a window is open.
 */
export function install_outside_guards(): void {
	if (shared.installed || shared.open > 0) return;
	shared.installed = true;

	const timers_promises = require('node:timers/promises') as Obj;
	const sleeps: Obj = {};
	for (const name of ['setTimeout', 'setImmediate']) {
		const orig = timers_promises[name] as (...a: unknown[]) => Promise<unknown>;
		const wrapper = like(
			(...args: unknown[]) =>
				shared.open > 0
					? Reflect.apply(orig, undefined, args)
					: held(Reflect.apply(orig, undefined, args)),
			orig as Fn
		);
		sleeps[name] = wrapper;
		put(timers_promises, name, wrapper);
	}

	const timers = require('node:timers') as Obj;
	for (const name of ['setTimeout', 'setInterval', 'setImmediate']) {
		const orig = (globalThis as unknown as Obj)[name] as Fn;
		const wrapper = like(function (this: unknown, fn: unknown, ...rest: unknown[]) {
			if (shared.open > 0) {
				// kept by reference and called inside the window: the window's fake loop takes it
				const current = (globalThis as unknown as Obj)[name] as Fn;
				if (current !== wrapper) return Reflect.apply(current, this, [fn, ...rest]);
			}
			if (typeof fn !== 'function') return Reflect.apply(orig, this, [fn, ...rest]);
			const handle = Reflect.apply(orig, this, [guarded(fn as Fn), ...rest]) as Pending;
			if (name !== 'setInterval' && typeof handle === 'object' && handle !== null) track(handle);
			return handle;
		}, orig);
		if (name !== 'setInterval')
			put(wrapper as unknown as Obj, promisify.custom as unknown as string, sleeps[name]);
		put(globalThis as unknown as Obj, name, wrapper);
		put(timers, name, wrapper);
	}

	const fs = require('node:fs') as Obj;
	for (const name of Object.keys(fs)) {
		const orig = fs[name];
		if (typeof orig !== 'function' || name[0] < 'a' || name[0] > 'z') continue;
		if (name.endsWith('Sync') || name === 'promises' || LISTENERS.has(name)) continue;
		if (name.startsWith('create')) continue; // streams: events, no callback
		put(
			fs,
			name,
			like(function (this: unknown, ...args: unknown[]) {
				const last = args.length - 1;
				if (shared.open === 0 && last >= 0 && typeof args[last] === 'function') {
					const token: Pending = { done: false };
					track(token);
					args[last] = guarded(args[last] as Fn, token);
				}
				return Reflect.apply(orig as Fn, this, args);
			}, orig as Fn)
		);
	}
	const fsp = fs.promises as Obj;
	for (const name of Object.keys(fsp)) {
		const orig = fsp[name];
		if (typeof orig !== 'function' || name === 'watch') continue;
		put(
			fsp,
			name,
			like(function (this: unknown, ...args: unknown[]) {
				const out = Reflect.apply(orig as Fn, this, args);
				return shared.open === 0 && out instanceof Promise ? held(out) : out;
			}, orig as Fn)
		);
	}

	const fetch = globalThis.fetch as Fn | undefined;
	if (typeof fetch === 'function') {
		put(
			globalThis as unknown as Obj,
			'fetch',
			like(function (this: unknown, ...args: unknown[]) {
				const out = Reflect.apply(fetch, this, args) as Promise<unknown>;
				return shared.open === 0 ? held(out) : out;
			}, fetch)
		);
	}
	syncBuiltinESMExports();
}

// -------------------------------------------------------------- seeing what cannot be held back

interface Watch {
	read: () => number;
	/** The newest async id when the window opened: resources at or below it are from outside. */
	start: number;
	foreign: boolean;
	mark: number;
	steps: number;
}

let watch: Watch | null = null;

/**
 * An event-loop callback starts (a timer, an immediate, IO). Not a nextTick or a microtask, and
 * not an AsyncResource scope (those run inside the turn that queued them).
 */
function on_before(id: number): void {
	const w = watch;
	if (w === null) return;
	const r = executionAsyncResource();
	if (typeof r !== 'object' || r === null) return;
	if (Object.getPrototypeOf(r) === Object.prototype || r instanceof AsyncResource) return;
	const now = w.read();
	if (w.foreign) w.steps += now - w.mark;
	let foreign = id <= w.start;
	const ranges = shared.released;
	for (let i = 0; !foreign && i < ranges.length; i += 2)
		foreign = id > ranges[i] && id < ranges[i + 1];
	w.foreign = foreign;
	w.mark = now;
}

// trackPromises false: a promise reaction runs inside the event-loop turn that resolved it, so
// the turn's own callback already marks it; tracking every promise would slow each await.
const hook = createHook({ before: on_before, trackPromises: false } as HookCallbacks);

/** Start counting steps from outside callbacks for the window that opens now. */
export function watch_foreign(read: () => number): void {
	const start = new AsyncResource('HEISENBENCH_WINDOW').asyncId();
	watch = { read, start, foreign: false, mark: read(), steps: 0 };
	hook.enable();
}

/** Stop; the steps counted from outside callbacks while the window was open. */
export function foreign_steps_done(): number {
	const w = watch;
	if (w === null) return 0;
	hook.disable();
	watch = null;
	if (w.foreign) w.steps += w.read() - w.mark;
	return w.steps;
}

/** The case fails: callbacks from outside the window counted steps inside it (Determinism.foreign_steps). */
export function outside_callback_error(name: string, file: string): Error {
	return new Error(
		`heisenbench: case "${name}" in ${file}: real work that code outside the measuring window started (in setup, teardown or a module's top level) ran inside it and was counted, at a point the real clock picks, so the count would not be exact; await that work in setup, stop it in teardown, or create it inside the case`
	);
}
