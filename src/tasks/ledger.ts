import fs from "node:fs";
import path from "node:path";

import { resolveConfigRoot } from "../config.js";

/**
 * A background delegation outlives the turn that started it, but not the Pi
 * process: `/new`, `/fork`, `/reload` and a restart wipe module state and the
 * child is stopped. The ledger keeps what the run was asked to do, so the next
 * session can say what was lost instead of silently forgetting it.
 *
 * The answer itself is deliberately NOT recovered by keeping an orphan `agy`
 * process alive: an agent nobody watches would keep spending the user's quota
 * with no way to see or stop it.
 */

export type RunStatus = "running" | "done" | "interrupted";

export interface RunRecord {
	id: string;
	prompt: string;
	model?: string | undefined;
	startedAt: number;
	status: RunStatus;
}

interface LedgerFile {
	runs: RunRecord[];
}

const MAX_RECORDS = 32;

export function resolveLedgerPath(): string {
	return path.join(resolveConfigRoot(), "background-runs.json");
}

function readLedger(file: string): LedgerFile {
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
		if (parsed && typeof parsed === "object" && Array.isArray((parsed as LedgerFile).runs)) {
			return { runs: (parsed as LedgerFile).runs.filter(isRecord) };
		}
	} catch {
		// A missing or malformed ledger starts empty; it is advisory state only.
	}
	return { runs: [] };
}

function isRecord(value: unknown): value is RunRecord {
	if (!value || typeof value !== "object") return false;
	const record = value as Partial<RunRecord>;
	return (
		typeof record.id === "string" &&
		typeof record.prompt === "string" &&
		typeof record.startedAt === "number" &&
		(record.status === "running" || record.status === "done" || record.status === "interrupted")
	);
}

function writeLedger(file: string, ledger: LedgerFile): void {
	const dir = path.dirname(file);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	const runs = ledger.runs.slice(-MAX_RECORDS);
	try {
		fs.writeFileSync(tmp, `${JSON.stringify({ runs }, null, 2)}\n`, { mode: 0o600 });
		fs.renameSync(tmp, file);
	} catch {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			// Best effort: the ledger must never fail a run.
		}
	}
}

export function listRunRecords(file = resolveLedgerPath()): RunRecord[] {
	return readLedger(file).runs.slice().sort((left, right) => right.startedAt - left.startedAt);
}

export function recordRunStart(
	record: { id: string; prompt: string; model?: string | undefined },
	file = resolveLedgerPath(),
): void {
	const ledger = readLedger(file);
	ledger.runs = ledger.runs.filter((entry) => entry.id !== record.id);
	ledger.runs.push({
		id: record.id,
		prompt: record.prompt,
		model: record.model,
		startedAt: Date.now(),
		status: "running",
	});
	writeLedger(file, ledger);
}

export function recordRunFinished(id: string, file = resolveLedgerPath()): void {
	const ledger = readLedger(file);
	const entry = ledger.runs.find((run) => run.id === id);
	if (!entry) return;
	entry.status = "done";
	writeLedger(file, ledger);
}

/**
 * Marks runs left "running" by a previous process as interrupted. Returns the
 * records that were interrupted, newest first, so the caller can report them.
 */
export function markInterruptedRuns(file = resolveLedgerPath()): RunRecord[] {
	const ledger = readLedger(file);
	const interrupted: RunRecord[] = [];
	for (const run of ledger.runs) {
		if (run.status !== "running") continue;
		run.status = "interrupted";
		interrupted.push(run);
	}
	if (interrupted.length > 0) writeLedger(file, ledger);
	return interrupted.sort((left, right) => right.startedAt - left.startedAt);
}

export function forgetRun(id: string, file = resolveLedgerPath()): boolean {
	const ledger = readLedger(file);
	const before = ledger.runs.length;
	ledger.runs = ledger.runs.filter((run) => run.id !== id);
	if (ledger.runs.length === before) return false;
	writeLedger(file, ledger);
	return true;
}
