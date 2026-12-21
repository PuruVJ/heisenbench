/**
 * What `run` reports while it works, through `onEvent`:
 *
 * - `start`: once, after the config is read and the files are found, before any file loads.
 * - `file`: once per bench file: it loaded, called no `bench()`, failed to load, had every case
 *   reused from the cache, or was stopped (with `isolate`: past its limit, or its process died).
 * - `case`: once per case, when its counts are done. `steps` is null when it failed.
 * - `output`: text the child wrote, Heisenbench's own lines and whatever the bench code prints,
 *   as it came. Nothing is parsed or dropped.
 *
 * Order is exact within `output`, and within the other kinds; between `output` and the others it
 * is not (they come on separate pipes).
 */
export type RunEvent =
	| {
			readonly type: 'start';
			/** The directory measured. */
			readonly root: string;
			/** The config file read, or null when there is none. */
			readonly config: string | null;
			/** The bench files, as the child is given them. */
			readonly files: readonly string[];
			/** Each file counts in a process of its own. */
			readonly isolate: boolean;
	  }
	| {
			readonly type: 'file';
			/** Relative to the root, with `/`. */
			readonly file: string;
			readonly status: 'loaded' | 'no-cases' | 'failed' | 'reused' | 'stopped';
			readonly error?: string;
	  }
	| {
			readonly type: 'case';
			readonly name: string;
			readonly file: string;
			readonly status: 'ok' | 'unstable' | 'failed' | 'reused';
			readonly steps: number | null;
			readonly error?: string;
	  }
	| {
			readonly type: 'output';
			readonly stream: 'stdout' | 'stderr';
			readonly text: string;
	  };
