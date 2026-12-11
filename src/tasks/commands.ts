import { listArtifacts, listTaskLogs, openPath, tailTaskLog } from "./paths.js";
import { backgroundRuns, MAX_CONCURRENT } from "./registry.js";
import { listRunRecords } from "./ledger.js";

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatAge(modifiedMs: number): string {
	const minutes = Math.max(0, Math.round((Date.now() - modifiedMs) / 60_000));
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	return `${Math.round(hours / 24)}d ago`;
}

/** In-flight background runs. */
export function renderRuns(): string {
	const interrupted = listRunRecords().filter((record) => record.status === "interrupted");
	const tail = interrupted.length
		? [
				"",
				`Interrupted by a restart (${interrupted.length}):`,
				...interrupted.slice(0, 5).map((record) => `• ${record.id}: ${record.prompt.slice(0, 70)}`),
			]
		: [];
	const runs = backgroundRuns.list().filter((run) => !run.settled);
	if (runs.length === 0) {
		return [`No background runs. Capacity ${MAX_CONCURRENT}.`, ...tail].join("\n");
	}
	const lines = runs.map((run) => {
		const seconds = Math.max(0, Math.round((Date.now() - run.startedMs) / 1000));
		const model = run.model ? ` model=${run.model}` : "";
		const prompt = run.prompt.length > 60 ? `${run.prompt.slice(0, 60)}…` : run.prompt;
		return `• ${run.id} (${seconds}s)${model} — ${prompt}`;
	});
	return [`Background runs (${runs.length}/${MAX_CONCURRENT}):`, ...lines, ...tail].join("\n");
}

/** Stops one background run, or all of them when no id is given. */
export function stopRuns(runId?: string): string {
	const id = runId?.trim();
	if (id) {
		return backgroundRuns.stop(id) ? `Stopped ${id}.` : `No running background run matches ${id}.`;
	}
	const stopped = backgroundRuns.disposeAll();
	backgroundRuns.reset();
	return stopped === 0 ? "No background runs to stop." : `Stopped ${stopped} background run(s).`;
}

/** Antigravity's own background task logs, newest first. */
export async function renderTaskLogs(): Promise<string> {
	const logs = await listTaskLogs();
	if (logs.length === 0) return "No Antigravity task logs found for this account.";
	const lines = logs.slice(0, 20).map((log) => {
		const state = log.livenessKnown ? (log.active ? "active" : "idle") : "liveness unknown";
		return `• task-${log.id}.log  ${formatBytes(log.bytes)}  ${formatAge(log.modifiedMs)}  ${state}`;
	});
	return [
		`Antigravity task logs (${logs.length}):`,
		...lines,
		"",
		"Tail one with /antigravity-acp tasks tail <id>",
	].join("\n");
}

/** Tail of one task log. */
export async function renderTaskTail(taskId: number): Promise<string> {
	const text = await tailTaskLog(taskId);
	if (text === undefined) return `No task log task-${taskId}.log found.`;
	return [`task-${taskId}.log (last lines):`, "", text].join("\n");
}

/** Files Antigravity produced for a conversation. */
export async function renderArtifacts(conversationId?: string): Promise<string> {
	const artifacts = await listArtifacts(conversationId);
	if (artifacts.length === 0) {
		return conversationId
			? `No artifacts found for conversation ${conversationId}.`
			: "No artifacts found for the most recent conversation.";
	}
	const lines = artifacts.slice(0, 30).map((artifact) => {
		const size = artifact.kind === "directory" ? "dir" : formatBytes(artifact.bytes);
		return `• ${artifact.name}  ${size}  ${formatAge(artifact.modifiedMs)}  ${artifact.media}`;
	});
	return [
		`Artifacts (${artifacts.length}):`,
		...lines,
		"",
		"Open one with /antigravity-acp artifacts open <n>",
	].join("\n");
}

/** Opens the nth artifact of a conversation with the platform handler. */
export async function openArtifact(index: number, conversationId?: string): Promise<string> {
	const artifacts = await listArtifacts(conversationId);
	const target = artifacts[index - 1];
	if (!target) return `No artifact at position ${index}.`;
	await openPath(target.path);
	return `Opened ${target.path}`;
}
