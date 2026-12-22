/**
 * Heisenbench: a deterministic function-level benchmark engine.
 *
 * Public API (camelCase); the modules behind it use snake_case internally.
 */
export { bench } from './bench.ts';
export { define_config as defineConfig } from './config.ts';
export type { HeisenbenchConfig } from './config.ts';
export type { BenchCase, BenchOptions } from './bench.ts';
export { transform } from './transform/index.ts';
export type { TransformOptions, TransformResult } from './transform/index.ts';
export { heisenbench_plugin as heisenbench } from './plugin.ts';
export type { HeisenbenchPluginOptions } from './plugin.ts';
export { register_heisenbench as registerHeisenbench } from './loader/register.ts';
export type { LoaderConfig } from './loader/register.ts';
export { run } from './api/run.ts';
export type { RunCommandOptions } from './api/run.ts';
export { diff } from './api/diff.ts';
export type { DiffCommandOptions, DiffOutput } from './api/diff.ts';
export { affected } from './api/affected.ts';
export type { AffectedOptions } from './api/affected.ts';
export { AFFECTED_SCHEMA } from './affected/types.ts';
export type {
	AffectedBench,
	AffectedChange,
	AffectedChangeStatus,
	AffectedPackage,
	AffectedReason,
	AffectedResult,
	AffectedState,
	AffectedUnreached
} from './affected/types.ts';
export { gate } from './api/gate.ts';
export type { GateCommandOptions, GateEvent, GateOutput, GateStep } from './api/gate.ts';
export { GATE_SCHEMA } from './coverage/gate-report.ts';
export type { GateBase, GateFailureKind, GateReport, GateTests } from './coverage/gate-report.ts';
export { pr } from './api/pr.ts';
export type { PrCommandOptions, PrEvent, PrLayerName, PrOutput, PrStep } from './api/pr.ts';
export { DIFF_SCHEMA, PR_SCHEMA } from './pr/result.ts';
export type {
	PrBase,
	PrDiff,
	PrHead,
	PrLayer,
	PrResult,
	PrSectionInfo,
	PrSelection,
	PrSkipped
} from './pr/result.ts';
export type { FileEnd as PrFile, FileStatus as PrFileStatus, Side as PrSide } from './pr/merge.ts';
export { HeisenbenchError } from './api/errors.ts';
export type { HeisenbenchErrorCode } from './api/errors.ts';
export type { RunEvent } from './api/events.ts';
export { run_benches as runBenches } from './runner.ts';
export type { RunOptions } from './runner.ts';
export { diff_reports as diffReports } from './diff/index.ts';
export type { DiffResult, FeelOdds, Finding, FunctionChange } from './diff/index.ts';
export { render_markdown as renderMarkdown, SECTION_MARKER } from './diff/markdown.ts';
export {
	blame_regressions as blameRegressions,
	regressed_cases as regressedCases,
	BLAME_BUDGET_MS,
	BLAME_MAX_RECOUNTS
} from './blame/index.ts';
export type {
	BlameOptions,
	BlameResult,
	CaseBlame,
	RegressedCase as BlameCase
} from './blame/index.ts';
export { render_blame as renderBlame } from './blame/markdown.ts';
export { mutation_score as mutationScore, MUTATION_SCHEMA } from './mutation/index.ts';
export type {
	MutationOptions,
	MutationReport,
	MutantResult,
	FunctionResult as MutatedFunction
} from './mutation/index.ts';
export { render_mutation as renderMutation } from './mutation/markdown.ts';
export { upgrade_diff as upgradeDiff, find_bumps as findBumps } from './upgrade/index.ts';
export type {
	Bump,
	UpgradeCase,
	UpgradeFunction,
	UpgradeOptions,
	UpgradeResult
} from './upgrade/index.ts';
export { render_upgrade as renderUpgrade } from './upgrade/markdown.ts';
export { draft_upstream as draftUpstream } from './upstream/index.ts';
export type { Draft, DraftOptions } from './upstream/index.ts';
export { git_diff as gitDiff } from './diff/git.ts';
export { code as markdownCode, cell as markdownCell } from './md.ts';
export { env_mismatch as envMismatch, environment } from './report.ts';
export type { Environment, LoadError as ReportLoadError } from './report.ts';
export { private_dts as privateDts, write_private_dts as writePrivateDts } from './dts.ts';
export { REPORT_SCHEMA } from './report.ts';
export type { Report, CaseReport, FunctionReport } from './report.ts';
export { engine_health as engineHealth } from './engine/health.ts';
export type { HealthOptions } from './engine/health.ts';
export { diff_engine as diffEngine } from './engine/diff.ts';
export type { EngineDiff, EngineFinding } from './engine/diff.ts';
export type { EngineReport, EngineCase, EngineFunction, EngineSite } from './engine/types.ts';
export { run_growth as runGrowth, diff_growth as diffGrowth } from './growth/index.ts';
export type { GrowthReport, GrowthCase, GrowthOptions } from './growth/index.ts';
export { scale_input as scaleInput } from './growth/scale.ts';
export {
	run_recorded_growth as runRecordedGrowth,
	render_recorded_growth as renderRecordedGrowth,
	recorded_findings as recordedFindings
} from './growth/recorded.ts';
export type {
	RecordedGrowth,
	RecordedGrowthReport,
	RecordedGrowthOptions
} from './growth/recorded.ts';
export {
	run_search as runSearch,
	diff_search as diffSearch,
	render_search as renderSearch
} from './search/index.ts';
export {
	run_audit as runAudit,
	merge_audits as mergeAudits,
	locate_findings as locateAuditFindings
} from './audit/index.ts';
export type { AuditOptions } from './audit/index.ts';
export { analyze_audit as analyzeAudit } from './audit/fit.ts';
export type { AuditReport, AuditCase, AuditFinding, AuditInput } from './audit/fit.ts';
export { render_audit as renderAudit } from './audit/markdown.ts';
export type { SearchReport, SearchCase, SearchOptions } from './search/index.ts';
export { diff_sections as diffSections, render_sections as renderSections } from './sections.ts';
export {
	check_contracts as checkContracts,
	diff_contracts as diffContracts,
	render_contracts as renderContracts,
	render_contracts_diff as renderContractsDiff,
	CONTRACT_ODDS
} from './contracts/index.ts';
export type {
	ContractReport,
	ContractResult,
	ContractSource,
	ContractsDiff
} from './contracts/index.ts';
export { read_contracts as readContracts } from './contracts/declare.ts';
export type { Contract, ContractError } from './contracts/declare.ts';
export { measure_layers as measureLayers } from './measure/index.ts';
export type { Layer, MeasureOptions } from './measure/index.ts';
export type { CaseMeasure, Estimate, BytesMeasure } from './measure/types.ts';
export { render_time as renderTime } from './measure/markdown.ts';
export type { TimeComparison, TimeStats } from './measure/time.ts';
export type { LeakResult } from './measure/leak.ts';
export { recount, align_prices as alignPrices } from './recount.ts';
export { load_prices as loadPrices } from './prices.ts';
export type { Units } from './units.ts';
export {
	calibrate_prices as calibratePrices,
	calibrate_weights as calibrateWeights
} from './calibrate/index.ts';
export type { Weights } from './calibrate/weights.ts';
export { prune_cache as pruneCache, CACHE_SCHEMA } from './cache/index.ts';
export type { CacheSummary, PruneResult } from './cache/index.ts';
