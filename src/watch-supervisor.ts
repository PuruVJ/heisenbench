import { workerData } from 'node:worker_threads';
import { kill_process_tree } from './proc.ts';

/*
 * The thread proc.ts `watch_supervisor` starts in a supervised command: when the supervisor that
 * started the command is gone (its parent is no longer `parent`), the command is killed with its
 * whole tree. A thread, so a main thread that never yields cannot keep the command alive.
 */

const { parent } = workerData as { parent: number };

/** How often the parent is checked. */
const EVERY_MS = 200;

setInterval(() => {
	if (process.ppid !== parent) kill_process_tree(process.pid);
}, EVERY_MS);
