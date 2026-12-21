// A module of its own, so the CLI prints its errors without loading report.ts (cli.ts).

/** An error as one line for a report or a log (the first line of its message). */
export function one_line(e: unknown): string {
	const msg = e instanceof Error ? e.message : String(e);
	const first = msg.split('\n').find((l) => l.trim() !== '') ?? msg;
	return first.trim().slice(0, 500);
}
