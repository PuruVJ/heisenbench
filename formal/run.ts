/**
 * `pnpm formal`: checks every model in formal/ with everystate (TLA+ in WebAssembly, no Java).
 *
 * Each check is one configuration of a model. What must hold is checked together and must pass,
 * at a pinned number of distinct states (a changed model changes it: update `states` on purpose).
 * What must fail (a planted bug, or a known bug of the design, with its issue) is checked alone,
 * one property at a time, and must fail with a trace. Any other outcome fails the run.
 *
 *   node formal/run.ts                 every check
 *   node formal/run.ts --only <text>   the checks whose name contains <text>
 *   node formal/run.ts --trace         print each expected failure's trace in full
 *
 * formal/README.md says what each model covers, its bounds and what it cannot see.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check } from 'everystate';
import type { CheckResult } from 'everystate';

const here = dirname(fileURLToPath(import.meta.url));

/** Every `.tla` module in formal/, by module name. */
function read_modules(): Record<string, string> {
	const out: Record<string, string> = {};
	for (const file of readdirSync(here).sort())
		if (file.endsWith('.tla'))
			out[file.slice(0, -'.tla'.length)] = readFileSync(join(here, file), 'utf8');
	return out;
}

interface Expected {
	/** The property (an operator of the model) that must fail. */
	readonly invariant: string;
	/** Why it fails: the planted bug, or the issue of a known bug. */
	readonly why: string;
}

interface Check {
	readonly name: string;
	/** The model's root module. */
	readonly model: string;
	/** Constants: TLA+ expressions, by name. `Work` may be any expression (it goes through a definition). */
	readonly constants: Readonly<Record<string, string>>;
	/** Properties that must hold, checked together with TypeOK. */
	readonly holds: readonly string[];
	/** Distinct states of the run of `holds`. */
	readonly states: number;
	/** Properties that must fail, each alone, with a trace. */
	readonly fails: readonly Expected[];
	/**
	 * A case can end `ok` with its own count (NoOwnOk fails). Default true for a check with
	 * `holds`: false says, and checks, that the passing properties hold only because no case is
	 * ever `ok` there.
	 */
	readonly own_ok?: boolean;
	/**
	 * Models other than the measuring window: in place of NoOwnOk, properties that must each fail
	 * (an outcome is reached), so what holds there does not hold only because it is never reached.
	 */
	readonly reach?: readonly string[];
}

// ---------------------------------------------------------------- the measuring window

interface More {
	/** false: the timer is marked unref (`timer.unref()`) when the code that started it returns */
	readonly ref?: boolean;
	/** what its callback does to the item whose ord is `arg`: start it, `.ref()` it, `.unref()` it */
	readonly act?: 'none' | 'start' | 'ref' | 'unref';
	readonly arg?: number;
	/** started by another item's callback (act "start"), not by the outside code itself */
	readonly kid?: boolean;
}

const tla = (b: boolean): string => (b ? 'TRUE' : 'FALSE');

/**
 * One piece of outside work. `res`: the promise its callback settles (0 none, 1 or 2). `ord`: its
 * place in the order the outside code starts things.
 */
const item = (
	kind: string,
	from: string,
	res: number,
	work: boolean,
	ord: number,
	{ ref = true, act = 'none', arg = 0, kid = false }: More = {}
): string =>
	`[kind |-> "${kind}", from |-> "${from}", res |-> ${res}, work |-> ${tla(work)}, ord |-> ${ord}, ref |-> ${tla(ref)}, act |-> "${act}", arg |-> ${arg}, kid |-> ${tla(kid)}]`;

const WORK = {
	none: '{}',
	/** setup leaves a real timer whose callback runs counted code (issue #41's repro) */
	setup_timer: `{${item('timer', 'setup', 0, true, 1)}}`,
	/** each place outside code runs, and both kinds: a top-level timer, a setup socket, a teardown timer */
	kinds: `{${item('timer', 'top', 0, true, 1)}, ${item('stream', 'setup', 0, true, 2)}, ${item('timer', 'teardown', 0, true, 3)}}`,
	/** setup leaves socket or zlib work only */
	stream: `{${item('stream', 'setup', 0, true, 1)}}`,
	/** setup starts a read the case awaits, with counted work chained on it (PR #56 test 71674c8) */
	awaited: `{${item('timer', 'setup', 1, true, 1)}}`,
	/** setup starts a socket read the case awaits, its callback running no counted code itself */
	awaited_stream: `{${item('stream', 'setup', 1, false, 1)}}`,
	/** the top level starts a read the case awaits (a fresh copy's import reads a file: real turns) */
	awaited_top: `{${item('timer', 'top', 1, true, 1)}}`,
	/**
	 * PR #56 round 2: setup returns p1 (a real setTimeout of 1 ms) and p2 (a real setTimeout of d
	 * ms); their own callbacks run no counted code
	 */
	two: `{${item('timer', 'setup', 1, false, 1)}, ${item('timer', 'setup', 2, false, 2)}}`,
	/**
	 * setup first starts work the case never awaits (a library's 30 s timer, a slow read), then a
	 * read the case awaits
	 */
	behind: `{${item('timer', 'setup', 0, true, 1)}, ${item('timer', 'setup', 1, true, 2)}}`,
	/** setup leaves an unref'd timer (a library's keep-alive) with counted work; the case never awaits it */
	unref_free: `{${item('timer', 'setup', 0, true, 1, { ref: false })}}`,
	/** setup starts an unref'd timer the case awaits (`sleep(10)` from a library that unrefs its timer) */
	unref_awaited: `{${item('timer', 'setup', 1, true, 1, { ref: false })}}`,
	/** the same, started by the top level */
	unref_awaited_top: `{${item('timer', 'top', 1, true, 1, { ref: false })}}`,
	/** setup starts ref'd work it does not use, then an unref'd timer the case awaits */
	unref_awaited_beside: `{${item('timer', 'setup', 0, true, 1)}, ${item('timer', 'setup', 1, true, 2, { ref: false })}}`,
	/** an unref'd timer whose callback starts a ref'd timer with counted work; nothing is awaited */
	unref_starts_ref: `{${item('timer', 'setup', 0, true, 1, { ref: false, act: 'start', arg: 2 })}, ${item('timer', 'setup', 0, true, 2, { kid: true })}}`,
	/** an unref'd timer whose callback starts the ref'd timer that settles what the case awaits */
	unref_starts_awaited: `{${item('timer', 'setup', 0, true, 1, { ref: false, act: 'start', arg: 2 })}, ${item('timer', 'setup', 1, true, 2, { kid: true })}}`,
	/** a ref'd timer whose callback starts the ref'd timer that settles what the case awaits */
	ref_starts_awaited: `{${item('timer', 'setup', 0, true, 1, { act: 'start', arg: 2 })}, ${item('timer', 'setup', 1, true, 2, { kid: true })}}`,
	/** a ref'd timer whose callback calls `.unref()` on the ref'd timer the case awaits */
	later_unref: `{${item('timer', 'setup', 0, true, 1, { act: 'unref', arg: 2 })}, ${item('timer', 'setup', 1, true, 2)}}`,
	/** a ref'd timer whose callback calls `.ref()` on the unref'd timer the case awaits */
	later_ref: `{${item('timer', 'setup', 0, true, 1, { act: 'ref', arg: 2 })}, ${item('timer', 'setup', 1, true, 2, { ref: false })}}`
};

/**
 * One call, three runs (record and two measured), no timeouts: every order of real callbacks.
 * `setup_awaits`: setup waits on a real event of its own after it starts its work.
 */
const window = (
	design: string,
	shape: string,
	work: string,
	bugs = '{}',
	setup_awaits = false,
	limit = false
): Record<string, string> => ({
	Design: `"${design}"`,
	Shape: `"${shape}"`,
	Work: work,
	Calls: '{e1}',
	Runs: '3',
	Timeouts: 'FALSE',
	SetupAwaits: setup_awaits ? 'TRUE' : 'FALSE',
	Throws: 'FALSE',
	AfterTimeout: '"release"',
	Limit: limit ? 'TRUE' : 'FALSE',
	Bugs: bugs
});

/** Two calls, one run each, a setup that awaits and may time out, a throw at the end. */
const guard = (design: string, bugs = '{}', after = 'release'): Record<string, string> => ({
	Design: `"${design}"`,
	Shape: '"timers"',
	Work: WORK.none,
	Calls: '{e1, e2}',
	Runs: '1',
	Timeouts: 'TRUE',
	SetupAwaits: 'TRUE',
	Throws: 'TRUE',
	AfterTimeout: `"${after}"`,
	Limit: 'FALSE',
	Bugs: bugs
});

const ALL = [
	'SameOnEveryRun',
	'OwnWorkOnly',
	'OneAtATime',
	'GuardReleased',
	'GlobalsComeBack',
	'NoStrayCode',
	'NoFalseStuck'
];
const but = (...out: string[]): string[] => ALL.filter((p) => !out.includes(p));

const I41 =
	'issue #41: a real callback left by code outside the window runs in a settle turn and is counted, at a point the real clock picks';
const I59 = 'issue #59: a setup that `within` gave up on keeps running after the guard is released';
const R1 =
	'PR #56 round 1: a held callback cannot resume the case that awaits it, so the case is failed as never finishing';

const R2 =
	'PR #56 round 2: the real clock picks which held items came due by the first idle point; released together the case counts small work, one at a time big work (162 or 6156)';
const BEFORE =
	'the awaited work lands before the window (the case goes on at once, before its fake timer) or is held and released at an idle point (after it), by the real clock';
const BEHIND =
	'the first item in order is work the case never awaits; past the 5 s limit on it the case is failed as never finishing while the work it awaits has come';
const HELD_UNREF =
	"rule 2: an unref'd timer the case awaits is held until the close, so the case is failed as never finishing while the timer is coming";
const CLOCK =
	'the real clock picks whether it runs before the window opens (ok, own count) or is held (never finished)';

const CHECKS: Check[] = [
	// main at 677f1de
	{
		name: 'window: setup leaves a real timer, main',
		model: 'MeasuringWindow',
		constants: window('main', 'timers', WORK.setup_timer),
		holds: but('SameOnEveryRun', 'OwnWorkOnly'),
		states: 273,
		fails: [
			{ invariant: 'SameOnEveryRun', why: I41 },
			{ invariant: 'OwnWorkOnly', why: I41 }
		]
	},
	{
		name: 'window: outside work of each kind and place, main',
		model: 'MeasuringWindow',
		constants: window('main', 'timers', WORK.kinds),
		holds: but('SameOnEveryRun', 'OwnWorkOnly'),
		states: 75832,
		fails: [
			{ invariant: 'SameOnEveryRun', why: I41 },
			{ invariant: 'OwnWorkOnly', why: I41 }
		]
	},
	{
		name: 'window: a kept setTimeout called in the case, main',
		model: 'MeasuringWindow',
		constants: window('main', 'kept', WORK.none),
		holds: but('SameOnEveryRun'),
		states: 229,
		fails: [
			{
				invariant: 'SameOnEveryRun',
				why: 'issue #41 (PR #56 test): a setTimeout kept by reference stays real inside the window, so its work is counted or not by the real clock'
			}
		]
	},
	{
		name: 'window: the case awaits work its setup started, main',
		model: 'MeasuringWindow',
		constants: window('main', 'awaits', WORK.awaited),
		holds: but('SameOnEveryRun', 'OwnWorkOnly'),
		states: 66,
		// setup returns with the read still pending, so the read always lands inside the window
		own_ok: false,
		fails: [
			{
				invariant: 'SameOnEveryRun',
				why: `${I41}; every ok count holds the work setup chained on the read, and the case's fake timer runs before or after the read by the real clock`
			},
			{
				invariant: 'OwnWorkOnly',
				why: `${I41}; the work setup chained on the read is counted (33008 on main, PR #56 test 71674c8)`
			}
		]
	},
	{
		name: 'window: the case awaits work its setup started, setup then waits on a real event, main',
		model: 'MeasuringWindow',
		constants: window('main', 'awaits', WORK.awaited, '{}', true),
		holds: but('SameOnEveryRun', 'OwnWorkOnly'),
		states: 198,
		fails: [
			{
				invariant: 'SameOnEveryRun',
				why: `${I41}; the read lands before the window (an ok count of the case's own work) or inside it (counted), by the real clock`
			},
			{
				invariant: 'OwnWorkOnly',
				why: `${I41}; the work setup chained on the read is counted when the read lands inside the window`
			}
		]
	},
	{
		name: 'guard: two calls, a setup that times out, a throw, main',
		model: 'MeasuringWindow',
		constants: guard('main'),
		holds: but('SameOnEveryRun', 'OwnWorkOnly', 'NoStrayCode'),
		states: 305,
		fails: [
			{ invariant: 'NoStrayCode', why: I59 },
			{
				invariant: 'SameOnEveryRun',
				why: `${I59}; the stray setup's work is counted in the next call's case`
			},
			{
				invariant: 'OwnWorkOnly',
				why: `${I59}; the stray setup's work is counted in the next call's case`
			}
		]
	},

	// PR #56 at 1fdf02e
	{
		name: 'window: setup leaves a real timer, PR #56',
		model: 'MeasuringWindow',
		constants: window('pr56', 'timers', WORK.setup_timer),
		holds: ALL,
		states: 74,
		fails: []
	},
	{
		name: 'window: outside work of each kind and place, PR #56',
		model: 'MeasuringWindow',
		constants: window('pr56', 'timers', WORK.kinds),
		holds: ALL,
		states: 18152,
		fails: []
	},
	{
		name: 'window: a kept setTimeout called in the case, PR #56',
		model: 'MeasuringWindow',
		constants: window('pr56', 'kept', WORK.none),
		holds: ALL,
		states: 18,
		fails: []
	},
	{
		name: 'window: the case awaits work its setup started, PR #56',
		model: 'MeasuringWindow',
		constants: window('pr56', 'awaits', WORK.awaited),
		holds: but('NoFalseStuck'),
		states: 10,
		// setup returns with the read still pending: it is held, so the case fails every time
		own_ok: false,
		fails: [{ invariant: 'NoFalseStuck', why: `${R1}, in every order` }]
	},
	{
		name: 'window: the case awaits work its setup started, setup then waits on a real event, PR #56',
		model: 'MeasuringWindow',
		constants: window('pr56', 'awaits', WORK.awaited, '{}', true),
		holds: but('NoFalseStuck'),
		states: 42,
		fails: [
			{
				invariant: 'NoFalseStuck',
				why: `${R1}, when the read lands after the window opens; before it, the case is ok: which one, by the real clock`
			}
		]
	},
	{
		name: 'window: the case awaits a socket read its setup started, PR #56',
		model: 'MeasuringWindow',
		constants: window('pr56', 'awaits', WORK.awaited_stream),
		holds: ALL,
		states: 30,
		// the read wakes the case, so the case's own steps run in the marked turn: the run fails
		own_ok: false,
		fails: []
	},
	{
		name: 'guard: two calls, a setup that times out, a throw, PR #56',
		model: 'MeasuringWindow',
		constants: guard('pr56'),
		holds: but('NoStrayCode'),
		states: 285,
		fails: [
			{ invariant: 'NoStrayCode', why: `${I59} (PR #56 holds its callback, so no count moves)` }
		]
	},

	// candidate fixes of PR #56's round 1 finding
	{
		name: 'window: the case awaits work its setup started, release held work into the window',
		model: 'MeasuringWindow',
		constants: window('pr56_release', 'awaits', WORK.awaited),
		holds: but('SameOnEveryRun'),
		states: 66,
		fails: [
			{
				invariant: 'SameOnEveryRun',
				why: "the candidate lets the read resume the case inside the window, so the case's fake timer runs before or after it by the real clock"
			}
		]
	},
	{
		name: 'window: outside work of each kind and place, release held work into the window',
		model: 'MeasuringWindow',
		constants: window('pr56_release', 'timers', WORK.kinds),
		holds: ALL,
		states: 18152,
		fails: []
	},
	{
		name: 'window: the case awaits work its setup started, drain before the window',
		model: 'MeasuringWindow',
		constants: window('pr56_drain', 'awaits', WORK.awaited),
		holds: ALL,
		states: 21,
		fails: []
	},
	{
		name: 'window: outside work of each kind and place, drain before the window',
		model: 'MeasuringWindow',
		constants: window('pr56_drain', 'timers', WORK.kinds),
		holds: ALL,
		states: 49,
		fails: []
	},

	// PR #56 at 9e1208d (round 2): held work is released at an idle point, all that came due
	{
		name: 'window: the case awaits two held items, the code after the first arms a fake timer, PR #56 round 2',
		model: 'MeasuringWindow',
		constants: window('pr56_r2', 'two', WORK.two),
		holds: but('SameOnEveryRun'),
		states: 129,
		fails: [{ invariant: 'SameOnEveryRun', why: R2 }]
	},
	{
		name: 'window: the case awaits work its setup started, PR #56 round 2',
		model: 'MeasuringWindow',
		constants: window('pr56_r2', 'awaits', WORK.awaited),
		holds: ALL,
		states: 27,
		fails: []
	},
	{
		name: 'window: the case awaits work its setup started, setup then waits on a real event, PR #56 round 2',
		model: 'MeasuringWindow',
		constants: window('pr56_r2', 'awaits', WORK.awaited, '{}', true),
		holds: but('SameOnEveryRun'),
		states: 101,
		fails: [{ invariant: 'SameOnEveryRun', why: BEFORE }]
	},
	{
		name: 'window: outside work of each kind and place, PR #56 round 2',
		model: 'MeasuringWindow',
		constants: window('pr56_r2', 'timers', WORK.kinds),
		holds: ALL,
		states: 27744,
		fails: []
	},

	// candidate fix of round 2: release one held item at a time, in start order, 5 s limit
	...(
		[
			['setup leaves a real timer', 'timers', WORK.setup_timer, 112],
			['outside work of each kind and place', 'timers', WORK.kinds, 27744],
			['a kept setTimeout called in the case', 'kept', WORK.none, 18],
			['the case awaits work its setup started', 'awaits', WORK.awaited, 39],
			['the case awaits a socket read its setup started', 'awaits', WORK.awaited_stream, 30],
			[
				'the case awaits two held items, the code after the first arms a fake timer',
				'two',
				WORK.two,
				63
			]
		] as const
	).map(([what, shape, work, states]): Check => ({
		name: `window: ${what}, ordered release`,
		model: 'MeasuringWindow',
		constants: window('pr56_ordered', shape, work, '{}', false, true),
		holds: ALL,
		states,
		...(work === WORK.awaited_stream ? { own_ok: false } : {}),
		fails: []
	})),
	{
		name: 'window: the case awaits work its setup started, setup then waits on a real event, ordered release',
		model: 'MeasuringWindow',
		constants: window('pr56_ordered', 'awaits', WORK.awaited, '{}', true, true),
		holds: but('SameOnEveryRun'),
		states: 129,
		fails: [{ invariant: 'SameOnEveryRun', why: BEFORE }]
	},
	{
		name: 'window: the case awaits two held items, setup then waits on a real event, ordered release',
		model: 'MeasuringWindow',
		constants: window('pr56_ordered', 'two', WORK.two, '{}', true, true),
		holds: but('SameOnEveryRun'),
		states: 262,
		fails: [{ invariant: 'SameOnEveryRun', why: BEFORE }]
	},
	{
		name: 'window: setup starts work the case never awaits, then work it awaits, ordered release',
		model: 'MeasuringWindow',
		constants: window('pr56_ordered', 'awaits', WORK.behind, '{}', false, true),
		holds: but('NoFalseStuck'),
		states: 81,
		fails: [{ invariant: 'NoFalseStuck', why: BEHIND }]
	},

	// the sound fix: drain before the window, held kinds only, 5 s limit, then never finished
	...(
		[
			['setup leaves a real timer', 'timers', WORK.setup_timer, false, 36],
			['outside work of each kind and place', 'timers', WORK.kinds, false, 810],
			['a kept setTimeout called in the case', 'kept', WORK.none, false, 21],
			['the case awaits work its setup started', 'awaits', WORK.awaited, false, 33],
			[
				'the case awaits work its setup started, setup then waits on a real event',
				'awaits',
				WORK.awaited,
				true,
				39
			],
			['the case awaits work its top level started', 'awaits', WORK.awaited_top, false, 36],
			['the case awaits a socket read its setup started', 'awaits', WORK.awaited_stream, false, 82],
			[
				'the case awaits two held items, the code after the first arms a fake timer',
				'two',
				WORK.two,
				false,
				54
			],
			[
				'the case awaits two held items, setup then waits on a real event',
				'two',
				WORK.two,
				true,
				66
			],
			[
				'setup starts work the case never awaits, then work it awaits',
				'awaits',
				WORK.behind,
				false,
				51
			]
		] as const
	).map(([what, shape, work, awaits, states]): Check => ({
		name: `window: ${what}, drain with the 5 s limit`,
		model: 'MeasuringWindow',
		constants: window('pr56_drain', shape, work, '{}', awaits, true),
		holds: ALL,
		states,
		fails: []
	})),

	// the owner's design for round 3: drain with the 5 s limit, unref'd timers held, not waited on
	...(
		[
			['setup leaves a real timer', 'timers', WORK.setup_timer, false, 39],
			['outside work of each kind and place', 'timers', WORK.kinds, false, 872],
			['a kept setTimeout called in the case', 'kept', WORK.none, false, 21],
			['the case awaits work its setup started', 'awaits', WORK.awaited, false, 36],
			[
				'the case awaits work its setup started, setup then waits on a real event',
				'awaits',
				WORK.awaited,
				true,
				45
			],
			['the case awaits work its top level started', 'awaits', WORK.awaited_top, false, 42],
			['the case awaits a socket read its setup started', 'awaits', WORK.awaited_stream, false, 33],
			[
				'the case awaits two held items, the code after the first arms a fake timer',
				'two',
				WORK.two,
				false,
				57
			],
			[
				'the case awaits two held items, setup then waits on a real event',
				'two',
				WORK.two,
				true,
				78
			],
			[
				'setup starts work the case never awaits, then work it awaits',
				'awaits',
				WORK.behind,
				false,
				54
			],
			[
				'a timer whose callback starts the timer the case awaits',
				'awaits',
				WORK.ref_starts_awaited,
				false,
				45
			],
			[
				"a timer whose callback calls .ref() on the unref'd timer the case awaits",
				'awaits',
				WORK.later_ref,
				false,
				54
			]
		] as const
	).map(([what, shape, work, awaits, states]): Check => ({
		name: `window: ${what}, drain unref`,
		model: 'MeasuringWindow',
		constants: window('pr56_drain_unref', shape, work, '{}', awaits, true),
		holds: ALL,
		states,
		// nothing ref'd is pending at the check, so the window opens at once and the read always
		// lands inside it: the hook flags it and the run fails, as on PR #56
		...(work === WORK.awaited_stream ? { own_ok: false } : {}),
		fails: []
	})),
	// (a) the case never awaits the unref'd timer: ok with its own count, every run
	...(
		[
			["setup leaves an unref'd timer the case does not await", WORK.unref_free, false, 83],
			[
				"setup leaves an unref'd timer the case does not await, setup then waits on a real event",
				WORK.unref_free,
				true,
				165
			]
		] as const
	).map(([what, work, awaits, states]): Check => ({
		name: `window: ${what}, drain unref`,
		model: 'MeasuringWindow',
		constants: window('pr56_drain_unref', 'timers', work, '{}', awaits, true),
		holds: [...ALL, 'NeverFails'],
		states,
		fails: []
	})),
	{
		name: "window: an unref'd timer starts a ref'd timer, nothing awaited, drain unref",
		model: 'MeasuringWindow',
		constants: window('pr56_drain_unref', 'timers', WORK.unref_starts_ref, '{}', false, true),
		holds: ALL,
		states: 297,
		fails: [
			{
				invariant: 'NeverFails',
				why: "the unref'd timer is held to run 1's close, then runs and starts a ref'd timer that run 2's drain waits for; past the limit run 2 never finished"
			}
		]
	},
	// (b) the case awaits the unref'd timer
	{
		name: "window: the case awaits an unref'd timer its setup started, drain unref",
		model: 'MeasuringWindow',
		constants: window('pr56_drain_unref', 'awaits', WORK.unref_awaited, '{}', false, true),
		holds: but('NoFalseStuck'),
		states: 11,
		// no real turn between setup's return and det.open: the timer is always held
		own_ok: false,
		fails: [{ invariant: 'NoFalseStuck', why: `${HELD_UNREF}, in every order` }]
	},
	...(
		[
			[
				"the case awaits an unref'd timer its setup started, setup then waits on a real event",
				WORK.unref_awaited,
				true,
				48
			],
			["the case awaits an unref'd timer its top level started", WORK.unref_awaited_top, false, 45],
			[
				"setup starts ref'd work it does not use, then an unref'd timer the case awaits",
				WORK.unref_awaited_beside,
				false,
				75
			],
			[
				"an unref'd timer starts the ref'd timer the case awaits, setup then waits on a real event",
				WORK.unref_starts_awaited,
				true,
				78
			],
			[
				'a timer whose callback calls .unref() on the timer the case awaits',
				WORK.later_unref,
				false,
				75
			]
		] as const
	).map(([what, work, awaits, states]): Check => ({
		name: `window: ${what}, drain unref`,
		model: 'MeasuringWindow',
		constants: window('pr56_drain_unref', 'awaits', work, '{}', awaits, true),
		holds: but('NoFalseStuck'),
		states,
		// ok is reachable too (NoOwnOk fails): which one, by the real clock
		fails: [{ invariant: 'NoFalseStuck', why: `${HELD_UNREF}; ${CLOCK}` }]
	})),
	{
		name: "window: an unref'd timer starts the ref'd timer the case awaits, drain unref",
		model: 'MeasuringWindow',
		constants: window('pr56_drain_unref', 'awaits', WORK.unref_starts_awaited, '{}', false, true),
		holds: but('NoFalseStuck'),
		states: 13,
		own_ok: false,
		fails: [
			{
				invariant: 'NoFalseStuck',
				why: `${HELD_UNREF} (its callback would start it), in every order`
			}
		]
	},

	// a sketch for issue #59
	{
		name: 'guard: a timed-out setup makes the process refuse later calls (sketch for #59)',
		model: 'MeasuringWindow',
		constants: guard('pr56', '{}', 'refuse_later_calls'),
		holds: ALL,
		states: 121,
		fails: []
	},

	// planted bugs, each on PR #56's design
	{
		name: 'planted root_only_guard: only another root is refused (before PR #54)',
		model: 'MeasuringWindow',
		// on main, where the bug was: PR #56 holds the second setup's real wait while the first
		// window is open, so there the two windows never overlap and the globals come back
		constants: guard('main', '{"root_only_guard"}'),
		holds: [],
		states: 0,
		fails: [
			{ invariant: 'OneAtATime', why: 'two calls on one root both measure' },
			{
				invariant: 'GlobalsComeBack',
				why: "the second window saves the first one's patched globals and puts them back last"
			}
		]
	},
	{
		name: 'planted check_then_await_set: an await between the busy check and the set',
		model: 'MeasuringWindow',
		constants: guard('pr56', '{"check_then_await_set"}'),
		holds: [],
		states: 0,
		fails: [
			{ invariant: 'OneAtATime', why: 'both calls pass the check before either sets the flag' }
		]
	},
	{
		name: 'planted release_not_in_finally: the guard is released only when the call returns',
		model: 'MeasuringWindow',
		constants: guard('pr56', '{"release_not_in_finally"}'),
		holds: [],
		states: 0,
		fails: [{ invariant: 'GuardReleased', why: 'a call that throws keeps the process held' }]
	},
	{
		name: 'planted kept_to_real: a kept setTimeout stays real inside the window',
		model: 'MeasuringWindow',
		constants: window('pr56', 'kept', WORK.none, '{"kept_to_real"}'),
		holds: [],
		states: 0,
		fails: [
			{
				invariant: 'SameOnEveryRun',
				why: 'its work lands inside or after the window by the real clock'
			}
		]
	},
	{
		name: 'planted stream_needs_work: the hook flags a socket callback only when its own callback works',
		model: 'MeasuringWindow',
		constants: window('pr56', 'awaits', WORK.awaited_stream, '{"stream_needs_work"}'),
		holds: [],
		states: 0,
		fails: [
			{
				invariant: 'SameOnEveryRun',
				why: "the read wakes the case before or after its fake timer by the real clock, and the case's steps in that turn go unflagged"
			}
		]
	},
	{
		name: "planted drain_setup_only: the drain waits for setup's work but not the top level's",
		model: 'MeasuringWindow',
		constants: window(
			'pr56_drain',
			'awaits',
			WORK.awaited_top,
			'{"drain_setup_only"}',
			false,
			true
		),
		holds: [],
		states: 0,
		fails: [
			{
				invariant: 'NoFalseStuck',
				why: 'a top-level read still pending at the open is held, so the case that awaits it is failed as never finishing'
			}
		]
	},
	{
		name: "planted unref_not_held: an unref'd timer is not held, so it runs inside the window",
		model: 'MeasuringWindow',
		constants: window(
			'pr56_drain_unref',
			'timers',
			WORK.unref_free,
			'{"unref_not_held"}',
			false,
			true
		),
		holds: [],
		states: 0,
		fails: [
			{
				invariant: 'OwnWorkOnly',
				why: "the unref'd timer's work is counted when it runs in a settle turn"
			},
			{ invariant: 'SameOnEveryRun', why: 'it runs in the window or after it, by the real clock' }
		]
	},
	{
		name: "planted drain_waits_unref: the drain waits for unref'd timers too",
		model: 'MeasuringWindow',
		constants: window(
			'pr56_drain_unref',
			'timers',
			WORK.unref_free,
			'{"drain_waits_unref"}',
			false,
			true
		),
		holds: [],
		states: 0,
		fails: [
			{
				invariant: 'NeverFails',
				why: "a case that never awaits the unref'd timer is failed as never finishing once the limit passes on it"
			}
		]
	},
	{
		name: "planted drain_skips_ref: the drain waits for no timer, ref'd or not",
		model: 'MeasuringWindow',
		constants: window(
			'pr56_drain_unref',
			'awaits',
			WORK.awaited,
			'{"drain_skips_ref"}',
			false,
			true
		),
		holds: [],
		states: 0,
		fails: [
			{
				invariant: 'NoFalseStuck',
				why: "the ref'd read the case awaits is held, so the case never finishes (round 1's finding)"
			}
		]
	},
	{
		name: "planted ref_flag_sticks: a timer once unref'd stays skipped after .ref()",
		model: 'MeasuringWindow',
		constants: window(
			'pr56_drain_unref',
			'awaits',
			WORK.later_ref,
			'{"ref_flag_sticks"}',
			false,
			true
		),
		holds: [],
		states: 0,
		fails: [
			{
				invariant: 'NoFalseStuck',
				why: "the awaited timer was ref'd again before the check, but the drain skips it, so it is held and the case never finishes"
			}
		]
	},
	{
		name: 'planted kids_untracked: the drain does not wait for work a callback starts',
		model: 'MeasuringWindow',
		constants: window(
			'pr56_drain_unref',
			'awaits',
			WORK.ref_starts_awaited,
			'{"kids_untracked"}',
			false,
			true
		),
		holds: [],
		states: 0,
		fails: [
			{
				invariant: 'NoFalseStuck',
				why: 'the timer a setup callback starts, which the case awaits, is held, so the case never finishes'
			}
		]
	},
	{
		name: 'planted drain_waits_turn: the drain awaits a real turn before its first check',
		model: 'MeasuringWindow',
		constants: window(
			'pr56_drain_unref',
			'awaits',
			WORK.unref_awaited,
			'{"drain_waits_turn"}',
			false,
			true
		),
		holds: [],
		states: 0,
		fails: [
			{
				invariant: 'NoOwnOk',
				why: "the unref'd timer the case awaits can run in that turn: ok on some runs, never finished on others, where the design always gives never finished"
			}
		]
	},
	{
		name: 'planted no_seen_layer: no async hook, so socket or zlib work from setup is counted',
		model: 'MeasuringWindow',
		constants: window('pr56', 'timers', WORK.stream, '{"no_seen_layer"}'),
		holds: [],
		states: 0,
		fails: [{ invariant: 'OwnWorkOnly', why: "outside work nobody holds is counted as the case's" }]
	}
];

// ---------------------------------------------------------------- process shutdown (run, diff)

/** A configuration of ProcessShutdown: the grandchildren, the outside events, planted bugs. */
const shutdown = (
	shape: readonly string[],
	events: readonly string[],
	{ pipe = false, bugs = [] as readonly string[] } = {}
): Record<string, string> => ({
	Shape: `{${shape.map((s) => `"${s}"`).join(', ')}}`,
	Events: `{${events.map((s) => `"${s}"`).join(', ')}}`,
	PipeHeld: pipe ? 'TRUE' : 'FALSE',
	Bugs: `{${bugs.map((s) => `"${s}"`).join(', ')}}`
});

const SHUTDOWN = ['Gone', 'AbortRejectsP', 'LimitRejectsP', 'NoResultUnsentP', 'CallerGone'];
const I43 =
	'issue #43: an orphan whose parent and group leader exited before the table is read is in no tree and no group a kill reaches';
const CRASH_BOUND =
	'bound: a child that dies with no handler run (out of memory, SIGKILL from outside) cannot kill what is below it; a detached grandchild is then in no tree and no group the caller can reach';

CHECKS.push(
	{
		name: 'shutdown: abort, limit and normal close, same-group and detached grandchildren',
		model: 'ProcessShutdown',
		constants: shutdown(['g', 'd'], ['abort', 'limit']),
		holds: SHUTDOWN,
		states: 260,
		reach: ['NeverResult', 'NeverAborted', 'NeverLimit'],
		fails: []
	},
	{
		name: 'shutdown: the same, the grandchildren holding the pipes',
		model: 'ProcessShutdown',
		constants: shutdown(['g', 'd'], ['abort', 'limit'], { pipe: true }),
		holds: SHUTDOWN,
		states: 260,
		reach: ['NeverResult', 'NeverAborted', 'NeverLimit'],
		fails: []
	},
	{
		name: 'shutdown: the caller exits or is killed',
		model: 'ProcessShutdown',
		constants: shutdown(['g', 'd'], ['exit', 'sigkill']),
		holds: SHUTDOWN,
		states: 200,
		reach: ['NeverResult', 'NeverCallerGone'],
		fails: []
	},
	{
		name: 'shutdown: the child crashes, a grandchild in its group',
		model: 'ProcessShutdown',
		constants: shutdown(['g'], ['crash', 'abort', 'exit']),
		holds: SHUTDOWN,
		states: 208,
		reach: ['NeverResult', 'NeverExited', 'NeverAborted'],
		fails: []
	},
	{
		name: 'shutdown planted settle_on_exit: the promise settles on exit, not on close',
		model: 'ProcessShutdown',
		constants: shutdown(['g'], ['crash'], { bugs: ['settle_on_exit'] }),
		holds: [],
		states: 0,
		fails: [{ invariant: 'Gone', why: 'it settles while a process of the group still runs' }]
	},
	{
		name: 'shutdown planted kill_child_only: abort kills the child, not its tree',
		model: 'ProcessShutdown',
		constants: shutdown(['d'], ['abort'], { bugs: ['kill_child_only'] }),
		holds: [],
		states: 0,
		fails: [{ invariant: 'Gone', why: 'the detached grandchild outlives the abort' }]
	},
	{
		name: "shutdown planted kill_group_only: abort kills the child's group, not its tree",
		model: 'ProcessShutdown',
		constants: shutdown(['d'], ['abort'], { bugs: ['kill_group_only'] }),
		holds: [],
		states: 0,
		fails: [{ invariant: 'Gone', why: 'a grandchild in a group of its own outlives the abort' }]
	},
	{
		name: 'shutdown planted no_self_kill: the child exits without killing what is below it',
		model: 'ProcessShutdown',
		constants: shutdown(['d'], [], { bugs: ['no_self_kill'] }),
		holds: [],
		states: 0,
		fails: [{ invariant: 'Gone', why: 'the detached grandchild is orphaned and outlives the call' }]
	},
	{
		name: "shutdown planted kill_in_first_listener: the child's kill runs before the bench's exit listeners",
		model: 'ProcessShutdown',
		constants: shutdown(['d'], [], { bugs: ['kill_in_first_listener'] }),
		holds: [],
		states: 0,
		fails: [
			{
				invariant: 'Gone',
				why: 'a detached process an exit listener starts after the kill outlives the call'
			}
		]
	},
	{
		name: 'shutdown: code under test emits exit by hand, before the real exit or inside its listeners',
		model: 'ProcessShutdown',
		constants: shutdown(['g', 'd'], ['emit']),
		holds: SHUTDOWN,
		states: 68,
		reach: ['NeverResult'],
		fails: []
	},
	{
		name: 'shutdown planted kill_on_any_emit: a hand-made exit emit runs the kill and closes the channel',
		model: 'ProcessShutdown',
		constants: shutdown(['d'], ['emit'], { bugs: ['kill_on_any_emit'] }),
		holds: [],
		states: 0,
		fails: [
			{
				invariant: 'Gone',
				why: 'a detached process started after the hand-made emit outlives the call: the real exit kills nothing'
			}
		]
	},
	{
		name: 'shutdown planted kill_on_nested_emit: a hand-made exit emit inside a real exit listener runs the kill',
		model: 'ProcessShutdown',
		constants: shutdown(['d'], ['emit'], { bugs: ['kill_on_nested_emit'] }),
		holds: [],
		states: 0,
		fails: [
			{
				invariant: 'Gone',
				why: 'a detached process a later exit listener starts outlives the call'
			}
		]
	},
	{
		name: "shutdown planted no_exit_group_kill: the caller does not kill the child's group on exit",
		model: 'ProcessShutdown',
		constants: shutdown(['g'], ['crash'], { bugs: ['no_exit_group_kill'] }),
		holds: [],
		states: 0,
		fails: [{ invariant: 'Gone', why: 'a crashed child leaves its group behind' }]
	},
	{
		name: 'shutdown planted first_cause_wins: a result sent before the abort wins',
		model: 'ProcessShutdown',
		constants: shutdown([], ['abort'], { bugs: ['first_cause_wins'] }),
		holds: [],
		states: 0,
		fails: [{ invariant: 'AbortRejectsP', why: 'an abort before the promise settles resolves it' }]
	},
	{
		name: 'shutdown planted crash_resolves: an exit with no result is read as one',
		model: 'ProcessShutdown',
		constants: shutdown([], ['crash'], { bugs: ['crash_resolves'] }),
		holds: [],
		states: 0,
		fails: [{ invariant: 'NoResultUnsentP', why: 'an exit with no result settles as a result' }]
	},
	{
		name: 'shutdown planted watch_kills_self_only: the watch thread kills the child alone',
		model: 'ProcessShutdown',
		constants: shutdown(['g', 'd'], ['sigkill'], { bugs: ['watch_kills_self_only'] }),
		holds: [],
		states: 0,
		fails: [{ invariant: 'CallerGone', why: 'the grandchildren outlive a killed caller' }]
	},
	{
		name: 'shutdown bound #43: an orphan whose group leader exited',
		model: 'ProcessShutdown',
		constants: shutdown(['o'], ['abort']),
		holds: [],
		states: 0,
		fails: [{ invariant: 'Gone', why: I43 }]
	},
	{
		name: 'shutdown bound: the child crashes, a detached grandchild',
		model: 'ProcessShutdown',
		constants: shutdown(['d'], ['crash']),
		holds: [],
		states: 0,
		fails: [{ invariant: 'Gone', why: CRASH_BOUND }]
	}
);

// ---------------------------------------------------------------- gate steps

/** A configuration of GateSteps: the steps in order, what each may start, planted bugs. */
const steps = (
	kinds: readonly string[],
	shape: readonly string[],
	{ detach = false, bugs = [] as readonly string[] } = {}
): Record<string, string> => ({
	Kinds: `<<${kinds.map((k) => `"${k}"`).join(', ')}>>`,
	Shape: `{${shape.map((s) => `"${s}"`).join(', ')}}`,
	TestsDetach: detach ? 'TRUE' : 'FALSE',
	Bugs: `{${bugs.map((s) => `"${s}"`).join(', ')}}`
});

const GATE = ['Gone', 'NoLateStep', 'StopRejectsP'];
const GATE_STEPS = ['cli', 'tests', 'cli'];

CHECKS.push(
	{
		name: 'gate steps: a stop at any point, children in the group and detached',
		model: 'GateSteps',
		constants: steps(GATE_STEPS, ['g', 'd']),
		holds: GATE,
		states: 120,
		reach: ['NeverResult', 'NeverAborted'],
		fails: []
	},
	{
		name: 'gate steps planted no_stop_check: start_child spawns a step after a stop in its start event',
		model: 'GateSteps',
		constants: steps(GATE_STEPS, ['g'], { bugs: ['no_stop_check'] }),
		holds: [],
		states: 0,
		fails: [{ invariant: 'NoLateStep', why: 'a step starts after the signal aborted' }]
	},
	{
		name: "gate steps planted kill_leader_only: a stop kills the step's own process, not its tree",
		model: 'GateSteps',
		constants: steps(GATE_STEPS, ['g', 'd'], { bugs: ['kill_leader_only'] }),
		holds: [],
		states: 0,
		fails: [{ invariant: 'Gone', why: 'a process the step started outlives the stop' }]
	},
	{
		name: "gate steps planted no_group_kill: the test command's group is not killed when it exits",
		model: 'GateSteps',
		constants: steps(GATE_STEPS, ['g'], { bugs: ['no_group_kill'] }),
		holds: [],
		states: 0,
		fails: [{ invariant: 'Gone', why: "a test runner's worker outlives the test command" }]
	},
	{
		name: 'gate steps planted settle_on_exit: a step is over on exit, before its group is killed',
		model: 'GateSteps',
		constants: steps(GATE_STEPS, ['g'], { bugs: ['settle_on_exit'] }),
		holds: [],
		states: 0,
		fails: [{ invariant: 'Gone', why: 'the promise settles while a worker of a step still runs' }]
	},
	{
		name: 'gate steps bound: the test command leaves a detached process when it exits',
		model: 'GateSteps',
		constants: steps(GATE_STEPS, ['g', 'd'], { detach: true }),
		holds: [],
		states: 0,
		fails: [
			{
				invariant: 'Gone',
				why: 'bound: a detached process the test command leaves running when it exits by itself is in no tree and no group the call reaches'
			}
		]
	}
);

// ---------------------------------------------------------------- the pr pool

/** A configuration of PrPool: how many jobs, how many at once, the outside events, planted bugs. */
const pool = (
	jobs: number,
	slots: number,
	events: readonly string[],
	bugs: readonly string[] = []
): Record<string, string> => ({
	Jobs: `{${Array.from({ length: jobs }, (_, i) => i + 1).join(', ')}}`,
	Slots: String(slots),
	Events: `{${events.map((s) => `"${s}"`).join(', ')}}`,
	Bugs: `{${bugs.map((s) => `"${s}"`).join(', ')}}`
});

const POOL = [
	'Gone',
	'RemovedAfterGoneP',
	'NoLateStart',
	'AtMostJobsP',
	'EveryJobEndedP',
	'OkInTime',
	'MergeAfterEndP',
	'AbortRejectsP',
	'LimitRejectsP'
];

/** A planted bug of the pool, with 2 jobs run 1 at a time: one property must fail. */
const pool_bug = (
	name: string,
	bug: string,
	events: readonly string[],
	invariant: string,
	why: string
): Check => ({
	name: `pr pool planted ${bug}: ${name}`,
	model: 'PrPool',
	constants: pool(2, 1, events, [bug]),
	holds: [],
	states: 0,
	fails: [{ invariant, why }]
});

CHECKS.push(
	{
		name: 'pr pool: 2 jobs, 1 at a time; abort, limits.pr and the budget',
		model: 'PrPool',
		constants: pool(2, 1, ['abort', 'limit', 'budget']),
		holds: POOL,
		states: 756,
		reach: [
			'NeverResult',
			'NeverAborted',
			'NeverLimit',
			'NeverOk',
			'NeverFailed',
			'NeverStopped',
			'NeverBudget',
			'NeverFull'
		],
		fails: []
	},
	{
		name: 'pr pool: 2 jobs, 2 at once; abort and the budget',
		model: 'PrPool',
		constants: pool(2, 2, ['abort', 'budget']),
		holds: POOL,
		states: 725,
		reach: ['NeverResult', 'NeverAborted', 'NeverOk', 'NeverStopped', 'NeverFull'],
		fails: []
	},
	{
		name: 'pr pool: 2 jobs, 1 at a time; a file past its own limit, onEvent throws on a start',
		model: 'PrPool',
		constants: pool(2, 1, ['filelimit', 'throw']),
		holds: POOL,
		states: 205,
		reach: ['NeverResult', 'NeverAborted', 'NeverOk', 'NeverFailed', 'NeverStopped', 'NeverFull'],
		fails: []
	},
	pool_bug(
		'no stop check before a job starts',
		'no_stop_check',
		['budget'],
		'NoLateStart',
		'a job starts after the budget ran out'
	),
	pool_bug(
		'onEvent throws on a start, and the job starts anyway',
		'no_stop_check',
		['throw'],
		'NoLateStart',
		'the job whose start event threw starts after the stop'
	),
	pool_bug(
		"a file's limit writes its status and frees its slot before its tree is gone",
		'record_on_timer',
		['filelimit'],
		'AtMostJobsP',
		'the next job starts while the killed one still runs: two at once with jobs 1'
	),
	pool_bug(
		'the pool resolves at once on a stop',
		'settle_on_stop',
		['abort'],
		'RemovedAfterGoneP',
		'the base tree is removed while a job still reads it'
	),
	pool_bug(
		'the merge runs once every job has started',
		'merge_early',
		[],
		'MergeAfterEndP',
		'the merge reads a job that is still running'
	),
	pool_bug(
		'a report sent by a job its limit killed is ok',
		'timeout_reads_sent',
		['filelimit'],
		'OkInTime',
		'a job killed by its limit is ok'
	),
	pool_bug(
		'jobs the budget kept from starting are left out',
		'drop_unstarted',
		['budget'],
		'EveryJobEndedP',
		'a picked file has no status in the result'
	),
	pool_bug(
		'the base tree is removed only after a merge',
		'no_finally',
		['abort'],
		'Gone',
		'an aborted call settles with the base tree still there'
	),
	pool_bug(
		'a call whose budget ran out resolves even if aborted after',
		'budget_wins',
		['budget', 'abort'],
		'AbortRejectsP',
		'an abort before the promise settles resolves it'
	),
	pool_bug(
		'a call whose budget ran out resolves even if limits.pr passed after',
		'budget_beats_limit',
		['budget', 'limit'],
		'LimitRejectsP',
		'limits.pr passed before the promise settled, and it resolved'
	)
);

// ---------------------------------------------------------------- running

/** A root module MC that fixes `Work` (records cannot be written in a .cfg), and the .cfg. */
function configure(c: Check, invariants: readonly string[]): { root: string; config: string } {
	const work = c.constants.Work === undefined ? '' : `MC_Work == ${c.constants.Work}\n`;
	// a sequence cannot be written in a .cfg either: through a definition, as Work is
	const kinds = c.constants.Kinds === undefined ? '' : `MC_Kinds == ${c.constants.Kinds}\n`;
	const root = `---- MODULE MC ----\nEXTENDS ${c.model}\n${work}${kinds}====\n`;
	const lines = ['INIT Init', 'NEXT Next', 'CHECK_DEADLOCK FALSE', 'CONSTANTS'];
	for (const [k, v] of Object.entries(c.constants)) {
		if (k === 'Work') lines.push('    Work <- MC_Work');
		else if (k === 'Kinds') lines.push('    Kinds <- MC_Kinds');
		else if (k === 'Calls')
			lines.push(
				`    ${v
					.replace(/[{}\s]/g, '')
					.split(',')
					.map((m) => `${m} = ${m}`)
					.join('\n    ')}\n    Calls = ${v}`
			);
		else lines.push(`    ${k} = ${v}`);
	}
	for (const inv of invariants) lines.push(`INVARIANT ${inv}`);
	return { root, config: lines.join('\n') + '\n' };
}

function run_one(
	c: Check,
	invariants: readonly string[],
	modules: Record<string, string>
): { result: CheckResult; vars: string[]; ms: number } {
	const { root, config } = configure(c, invariants);
	const start = performance.now();
	const { result, model } = check({ root: 'MC', modules: { ...modules, MC: root }, config });
	return { result, vars: model.vars.map((v) => v.name), ms: performance.now() - start };
}

function trace_text(result: CheckResult, vars: string[], full: boolean): string {
	const steps = result.trace ?? [];
	const names = steps.map((s) => s.action?.name ?? 'Init');
	let out = `${steps.length} states: ${names.join(' > ')}`;
	if (full)
		for (const [i, s] of steps.entries())
			out +=
				`\n      ${i}. ${names[i]}\n` +
				vars.map((v, j) => `         ${v} = ${s.state[j]}`).join('\n');
	else if (steps.length > 0) {
		const last = steps[steps.length - 1].state;
		const show = [
			'result',
			'snap',
			'busy',
			'globals',
			'stray',
			'falsestuck',
			'pc',
			'live',
			'settled',
			'caller'
		];
		out +=
			'\n      last: ' +
			show
				.filter((v) => vars.includes(v))
				.map((v) => `${v} = ${last[vars.indexOf(v)]}`)
				.join('; ');
	}
	return out;
}

const args = process.argv.slice(2);
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null;
if (args.includes('--only') && (!only || only.startsWith('--'))) {
	console.error('formal: --only needs a value, a piece of a check name');
	process.exit(2);
}
const full = args.includes('--trace');
const modules = read_modules();
let bad = 0;
let total_ms = 0;
for (const c of CHECKS) {
	if (only && !c.name.includes(only)) continue;
	if (c.holds.length > 0) {
		const { result, vars, ms } = run_one(c, ['TypeOK', ...c.holds], modules);
		total_ms += ms;
		const ok = result.status === 'ok' && result.distinct === c.states;
		if (!ok) bad++;
		const what =
			result.status !== 'ok'
				? `FAILED ${result.status} ${result.name ?? ''} ${result.message ?? ''}`
				: c.states !== result.distinct
					? `states ${result.distinct}, pinned ${c.states}: update \`states\` if the model changed on purpose`
					: 'holds';
		console.log(
			`${ok ? 'ok  ' : 'BAD '} ${c.name}\n      ${what}: ${c.holds.join(', ')} (${result.distinct} states, ${Math.round(ms)} ms)`
		);
		if (result.status !== 'ok' && result.trace)
			console.log('      ' + trace_text(result, vars, full));
	}
	for (const r of c.holds.length > 0 ? (c.reach ?? []) : []) {
		const { result, ms } = run_one(c, [r], modules);
		total_ms += ms;
		const ok = result.status === 'invariant' && result.name === r;
		if (!ok) bad++;
		console.log(
			`${ok ? 'ok  ' : 'BAD '} ${c.name}\n      ${ok ? `reachable: ${r} fails` : `${r}: expected to fail, got ${result.status} ${result.message ?? ''}`} (${Math.round(ms)} ms)`
		);
	}
	if (c.holds.length > 0 && c.reach === undefined) {
		const want = c.own_ok ?? true;
		const { result, ms } = run_one(c, ['NoOwnOk'], modules);
		total_ms += ms;
		const reached = result.status === 'invariant' && result.name === 'NoOwnOk';
		const ok = reached === want && (reached || result.status === 'ok');
		if (!ok) bad++;
		console.log(
			`${ok ? 'ok  ' : 'BAD '} ${c.name}\n      ${reached ? 'an ok count of its own work is reachable' : result.status === 'ok' ? 'no case is ever ok here, so what holds holds vacuously' : `NoOwnOk: ${result.status} ${result.message ?? ''}`}${ok ? '' : `, expected ${want ? 'reachable' : 'never'}`} (${Math.round(ms)} ms)`
		);
	}
	for (const f of c.fails) {
		const { result, vars, ms } = run_one(c, [f.invariant], modules);
		total_ms += ms;
		const ok =
			result.status === 'invariant' &&
			result.name === f.invariant &&
			(result.trace?.length ?? 0) > 0;
		if (!ok) bad++;
		console.log(
			`${ok ? 'ok  ' : 'BAD '} ${c.name}\n      ${ok ? 'fails as expected' : `expected to fail, got ${result.status} ${result.message ?? ''}`}: ${f.invariant} (${f.why}) (${Math.round(ms)} ms)`
		);
		if (result.trace) console.log('      ' + trace_text(result, vars, full));
	}
}
console.log(
	`\n${bad === 0 ? 'formal: every check as expected' : `formal: ${bad} check(s) not as expected`} (${Math.round(total_ms)} ms checking)`
);
process.exit(bad === 0 ? 0 : 1);
