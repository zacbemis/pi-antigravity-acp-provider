import { Buffer } from "node:buffer";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Files and directories Antigravity produced for a conversation. */
export interface ArtifactEntry {
	name: string;
	path: string;
	kind: "file" | "directory";
	bytes: number;
	modifiedMs: number;
	media: string;
}

/** A `task-<N>.log` written by the Antigravity CLI for a conversation. */
export interface TaskLogEntry {
	id: number;
	file: string;
	bytes: number;
	modifiedMs: number;
	active: boolean;
	/** False when liveness could not be determined (for example `lsof` is missing). */
	livenessKnown: boolean;
}

export interface ConversationDir {
	id: string;
	dir: string;
	modifiedMs: number;
}

const MEDIA_BY_EXTENSION: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
	".pdf": "application/pdf",
	".json": "application/json",
	".md": "text/markdown",
	".txt": "text/plain",
	".log": "text/plain",
	".csv": "text/csv",
	".html": "text/html",
	".zip": "application/zip",
	".mp4": "video/mp4",
	".mp3": "audio/mpeg",
};

const TASK_LOG_PATTERN = /^task-(\d+)\.log$/;
const MAX_TASK_LOGS = 128;

/** Root of the Antigravity CLI state for this account. */
export function resolveAgyStateRoot(): string {
	const override = process.env.PI_ANTIGRAVITY_ACP_STATE_DIR;
	if (override && override.trim()) return path.resolve(override.trim());
	return path.join(os.homedir(), ".gemini", "antigravity-acp");
}

function brainRoot(): string {
	return path.join(resolveAgyStateRoot(), "brain");
}

async function statOrUndefined(file: string) {
	try {
		return await fs.stat(file);
	} catch {
		return undefined;
	}
}

/** Conversation directories, newest first. */
export async function listConversationDirs(): Promise<ConversationDir[]> {
	const root = brainRoot();
	let names: string[];
	try {
		names = await fs.readdir(root);
	} catch {
		return [];
	}
	const entries: ConversationDir[] = [];
	for (const name of names) {
		if (name.startsWith(".")) continue;
		const dir = path.join(root, name);
		const stat = await statOrUndefined(dir);
		if (!stat?.isDirectory()) continue;
		entries.push({ id: name, dir, modifiedMs: stat.mtimeMs });
	}
	entries.sort((left, right) => right.modifiedMs - left.modifiedMs);
	return entries;
}

/** The requested conversation directory, or the most recently modified one. */
export async function resolveConversationDir(conversationId?: string): Promise<ConversationDir | undefined> {
	const trimmed = conversationId?.trim();
	if (trimmed) {
		const dir = path.join(brainRoot(), trimmed);
		const stat = await statOrUndefined(dir);
		if (!stat?.isDirectory()) return undefined;
		return { id: trimmed, dir, modifiedMs: stat.mtimeMs };
	}
	const [newest] = await listConversationDirs();
	return newest;
}

function mediaFor(file: string): string {
	return MEDIA_BY_EXTENSION[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

async function isContained(candidate: string, root: string): Promise<boolean> {
	try {
		const [realCandidate, realRoot] = await Promise.all([fs.realpath(candidate), fs.realpath(root)]);
		return realCandidate === realRoot || realCandidate.startsWith(`${realRoot}${path.sep}`);
	} catch {
		return false;
	}
}

/**
 * Files Antigravity produced for a conversation. Read-only: nothing is created
 * or modified. Symlinks that resolve outside the conversation directory are
 * dropped rather than reported.
 */
export async function listArtifacts(conversationId?: string, limit = 50): Promise<ArtifactEntry[]> {
	const conversation = await resolveConversationDir(conversationId);
	if (!conversation) return [];
	let names: string[];
	try {
		names = await fs.readdir(conversation.dir);
	} catch {
		return [];
	}
	const entries: ArtifactEntry[] = [];
	for (const name of names) {
		if (name.startsWith(".") || name.endsWith(".metadata.json")) continue;
		const file = path.join(conversation.dir, name);
		const stat = await statOrUndefined(file);
		if (!stat) continue;
		if (!(await isContained(file, conversation.dir))) continue;
		entries.push({
			name,
			path: file,
			kind: stat.isDirectory() ? "directory" : "file",
			bytes: stat.isFile() ? stat.size : 0,
			modifiedMs: stat.mtimeMs,
			media: stat.isFile() ? mediaFor(name) : "inode/directory",
		});
	}
	entries.sort((left, right) => right.modifiedMs - left.modifiedMs);
	return entries.slice(0, Math.max(1, limit));
}

async function taskDirs(): Promise<string[]> {
	const conversations = await listConversationDirs();
	return conversations.map((conversation) => path.join(conversation.dir, ".system_generated", "tasks"));
}

/**
 * Liveness for a set of open files, from one batched `lsof` call. Returns
 * `undefined` when `lsof` cannot be run, so callers can report "unknown"
 * instead of inventing an answer.
 */
export async function probeLiveness(files: string[]): Promise<Set<string> | undefined> {
	if (files.length === 0) return new Set();
	const { spawn } = await import("node:child_process");
	return new Promise<Set<string> | undefined>((resolve) => {
		let child;
		try {
			child = spawn("lsof", ["-nP", "-Fpn", "--", ...files], { stdio: ["ignore", "pipe", "ignore"] });
		} catch {
			resolve(undefined);
			return;
		}
		let output = "";
		let failed = false;
		child.on("error", () => {
			failed = true;
			resolve(undefined);
		});
		child.stdout?.on("data", (chunk: Buffer) => {
			output += chunk.toString("utf8");
		});
		child.on("close", () => {
			if (failed) return;
			const active = new Set<string>();
			for (const line of output.split("\n")) {
				if (line.startsWith("n")) active.add(line.slice(1));
			}
			resolve(active);
		});
	});
}

/** `task-<N>.log` files across conversations, newest first. */
export async function listTaskLogs(limit = MAX_TASK_LOGS): Promise<TaskLogEntry[]> {
	const files: { id: number; file: string; bytes: number; modifiedMs: number }[] = [];
	for (const dir of await taskDirs()) {
		let names: string[];
		try {
			names = await fs.readdir(dir);
		} catch {
			continue;
		}
		for (const name of names) {
			const match = TASK_LOG_PATTERN.exec(name);
			if (!match) continue;
			const file = path.join(dir, name);
			const stat = await statOrUndefined(file);
			if (!stat?.isFile()) continue;
			files.push({ id: Number(match[1]), file, bytes: stat.size, modifiedMs: stat.mtimeMs });
		}
	}
	files.sort((left, right) => right.modifiedMs - left.modifiedMs);
	const capped = files.slice(0, Math.max(1, limit));
	const active = await probeLiveness(capped.map((entry) => entry.file));
	return capped.map((entry) => ({
		...entry,
		active: active ? active.has(entry.file) : false,
		livenessKnown: active !== undefined,
	}));
}

/** Last `lines` lines of a task log, capped so a huge log cannot flood a turn. */
export async function tailTaskLog(id: number, lines = 40, maxBytes = 2048): Promise<string | undefined> {
	const logs = await listTaskLogs(MAX_TASK_LOGS);
	const entry = logs.find((candidate) => candidate.id === id);
	if (!entry) return undefined;
	let text: string;
	try {
		const handle = await fs.open(entry.file, "r");
		try {
			const start = Math.max(0, entry.bytes - maxBytes);
			const length = entry.bytes - start;
			const slice = Buffer.alloc(length);
			await handle.read(slice, 0, length, start);
			text = slice.toString("utf8");
		} finally {
			await handle.close();
		}
	} catch {
		return undefined;
	}
	const trimmed = text.split("\n");
	return trimmed.slice(Math.max(0, trimmed.length - lines)).join("\n");
}

/** Open a path with the platform handler. */
export async function openPath(target: string): Promise<void> {
	const { spawn } = await import("node:child_process");
	const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
	spawn(command, [target], { detached: true, stdio: "ignore" }).unref();
}
