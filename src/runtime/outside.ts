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
 * picks, and be counted. Three layers stop that (the design is checked in formal/README.md,
 * pr56_drain_unref):
 *
 * - Waited for. After setup returns, the window opens only once no one-shot outside work is
 *   pending and ref'd (outside_settled): a real timeout or immediate, an fs callback, an
 *   fs.promises result, a fetch, a timers/promises sleep, and what their callbacks start. A timeout
 *   or immediate counts only while `hasRef()` is true, read at each check; a timers/promises sleep
 *   started with `{ ref: false }` never counts. Intervals and sockets are never waited for. Past
 *   5 s the run fails as never finished and its window never opens.
 * - Held back. Once a case's code first runs, the real timers (setTimeout, setInterval,
 *   setImmediate, on globalThis and node:timers), node:timers/promises sleeps, fs callbacks and
 *   fs.promises results, and fetch know about the window: what is started outside it and comes due
 *   while it is open waits until it closes, ref'd or not. A real timer function kept by reference
 *   and called inside the window goes to the window's fake loop, like the global one.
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
	/** Node sets it on a timeout or immediate once it ran or was cleared. */
	_destroyed?: boolean;
	/** A timeout or immediate: whether it keeps the process alive now. */
	hasRef?: () => boolean;
	/** A token: its callback ran or its promise settled. */
	done?: boolean;
	/** A token for a timers/promises sleep started with `{ ref: false }`: never waited for. */
	unref?: boolean;
}

interface Shared {
	/** Windows open now (any Determinism). */
	open: number;
	/** Callbacks that came due while a window was open, to run once it closes. */
	deferred: Array<() => void>;
	flush_queued: boolean;
	installed: boolean;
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
 * Whether one-shot outside work is still pending and ref'd, read now: a real timeout or immediate
 * that has not run, was not cleared and has `hasRef()` true at this moment (never a flag, so a
 * later `.ref()` or `.unref()` counts), or an fs callback, fs.promises result, fetch or ref'd
 * timers/promises sleep that has not ended. What ended leaves the list; unref'd items stay, since
 * a callback may mark them ref again.
 */
function pending_ref(): boolean {
	const list = shared.pending;
	let n = 0;
	let wait = false;
	for (let i = 0; i < list.length; i++) {
		const x = list[i];
		if (x.done === true || x._destroyed === true) continue;
		list[n++] = x;
		if (x.unref === true) continue;
		if (typeof x.hasRef === 'function' && !x.hasRef()) continue;
		wait = true;
	}
	list.length = n;
	return wait;
}

function track(x: Pending): void {
	const list = shared.pending;
	list[list.length] = x;
}

/**
 * How long a run waits for outside work before its window may open, on the real clock: the
 * owner's fixed value, no setting (formal/README.md, pr56_drain_unref).
 */
const SETTLE_LIMIT_MS = 5000;
const real_now = performance.now.bind(performance);

/**
 * Call right after setup returns, before `Determinism.open`, with no `await` before it. Null when
 * no ref'd one-shot outside work is pending: open the window now, in the same microtasks. Else a
 * promise that waits in real turns, checking again on each, and resolves true once nothing is
 * pending (open then, with no real turn in between), or false once 5 s have passed: the run never
 * finished and its window must not open. What is still pending stays on the list: the next run
 * waits for it too, as the model's process-wide pending list does.
 */
export function outside_settled(): Promise<boolean> | null {
	if (!pending_ref()) return null;
	const until = real_now() + SETTLE_LIMIT_MS;
	return new Promise((resolve) => {
		const turn = (): void => {
			if (!pending_ref()) resolve(true);
			else if (real_now() >= until) resolve(false);
			else real_set_immediate(turn);
		};
		real_set_immediate(turn);
	});
}

/** The run fails: outside work was still pending when the wait of `outside_settled` ran out. */
export function outside_unsettled_error(): Error {
	return new Error(
		`heisenbench: the case never finished: real work (a timer, an fs callback, a fetch) was still pending ${SETTLE_LIMIT_MS / 1000} s after setup returned, so the measuring window never opened. It may be this case's (from its setup, a teardown or a module's top level), or work an earlier case left running; await that work in setup, or stop it in teardown`
	);
}

/**
 * The run fails: the case waits on what the window never runs (a real socket, or an outside
 * callback held until the close, such as an unref'd timer the case awaits).
 */
export function outside_stuck_error(): Error {
	return new Error(
		"heisenbench: the case never finished (waits on real IO, or on a timer marked unref that setup or a module's top level started?); await that work in setup"
	);
}

/** A window opened. */
export function window_entered(): void {
	shared.open++;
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

const real_then = Promise.prototype.then;

/**
 * A promise that settles like `p`, but when `p` settles inside a window, only once it closes:
 * settling at once would let the case go on at a point the real clock picks. Its token is waited
 * for before a window opens, unless `unref` (a `{ ref: false }` sleep).
 */
function held<T>(p: Promise<T>, unref = false): Promise<T> {
	const token: Pending = { done: false, unref };
	track(token);
	return new Promise<T>((resolve, reject) => {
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
		// setTimeout(delay, value, options), setImmediate(value, options)
		const at = name === 'setTimeout' ? 2 : 1;
		const wrapper = like((...args: unknown[]) => {
			if (shared.open > 0) return Reflect.apply(orig, undefined, args);
			const options = args[at] as { ref?: unknown } | null | undefined;
			// read once, at the start: the sleep's ref state is fixed from then on
			const unref = typeof options === 'object' && options !== null && options.ref === false;
			return held(Reflect.apply(orig, undefined, args), unref);
		}, orig as Fn);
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
					try {
						return Reflect.apply(orig as Fn, this, args);
					} catch (e) {
						// @why a call that throws at once never calls back, so its token would wait forever (test: outside-callbacks.test.ts › an fs call that throws at once, …)
						token.done = true;
						throw e;
					}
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
	w.foreign = id <= w.start;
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
