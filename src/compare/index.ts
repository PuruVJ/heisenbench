// The noise rule, verdict formatting, result shards and results-branch GC. They came from
// ogygia bench's @bench/compare package when Heisenbench moved to its own repository.
export { MIN_REPEATS, floorOf, judge, median, spreadOf } from './noise.ts';
export type { Rule, Verdict } from './noise.ts';
export { markOf, range, signed } from './format.ts';
export type { Format } from './format.ts';
export {
	SHARDS_DIR,
	SHARDS_FORMAT,
	SHARD_LIMITS,
	SHARD_NAME,
	ShardError,
	check_manifest,
	dir_reader,
	is_manifest,
	join_shards,
	load_result,
	load_result_file,
	shards_dir_of,
	split_result
} from './shards.ts';
export type {
	Joined,
	ShardEntry,
	ShardLimits,
	ShardManifest,
	ShardOf,
	ShardReader,
	Split
} from './shards.ts';
export { GcError, apply_gc, parse_drops, plan_gc, render_gc, scan_results } from './gc.ts';
export type { Drop, GcPlan, RunFile, Scan } from './gc.ts';
