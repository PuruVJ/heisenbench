/** A command line Heisenbench cannot run: the CLI prints the message in one line and exits 2. */
export class UsageError extends Error {}

/** A `heisenbench.config.ts` that cannot be read: a {@link UsageError} (exit 2); `INVALID_CONFIG` from `run` and `diff`. */
export class ConfigError extends UsageError {}

/** A file given as a report that is not one: a {@link UsageError} (exit 2); `INVALID_REPORT` from `run` and `diff`. */
export class ReportError extends UsageError {}
