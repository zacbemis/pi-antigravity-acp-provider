import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolvePiAgentDir } from "../config.js";

const MAX_SPILL_FILES = 64;
const MAX_SPILL_AGE_MS = 7 * 24 * 60 * 60_000;
const SPILL_FILE_PATTERN = /^[0-9a-f]{32}\.md$/u;

export function resolveContextSpillDir(): string {
	return path.join(resolvePiAgentDir(), "antigravity-acp-provider", "context-spill");
}

function spillFileName(sessionKey: string): string {
	return `${createHash("sha256").update(sessionKey).digest("hex").slice(0, 32)}.md`;
}

export function resolveContextSpillPath(sessionKey: string, dir = resolveContextSpillDir()): string {
	return path.join(dir, spillFileName(sessionKey));
}

export function writeContextSpillFile(sessionKey: string, content: string, dir = resolveContextSpillDir()): string {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const target = resolveContextSpillPath(sessionKey, dir);
	const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temporary, content, { mode: 0o600 });
		fs.chmodSync(temporary, 0o600);
		fs.renameSync(temporary, target);
	} catch (error) {
		try {
			fs.rmSync(temporary, { force: true });
		} catch { /* ignore cleanup failure */ }
		throw error;
	}
	pruneSpillFiles(dir, target);
	return target;
}

export function removeContextSpillFile(sessionKey: string, dir = resolveContextSpillDir()): void {
	try {
		fs.rmSync(resolveContextSpillPath(sessionKey, dir), { force: true });
	} catch { /* best-effort cleanup */ }
}

function pruneSpillFiles(dir: string, target: string): void {
	try {
		const now = Date.now();
		const targetPath = path.resolve(target);
		let targetPresent = false;
		const kept: Array<{ file: string; mtimeMs: number }> = [];
		for (const name of fs.readdirSync(dir)) {
			if (!SPILL_FILE_PATTERN.test(name)) continue;
			const file = path.join(dir, name);
			try {
				const stat = fs.statSync(file);
				if (!stat.isFile()) continue;
				if (path.resolve(file) === targetPath) {
					targetPresent = true;
					continue;
				}
				if (now - stat.mtimeMs > MAX_SPILL_AGE_MS) {
					try {
						fs.rmSync(file, { force: true });
					} catch { /* ignore concurrent removal */ }
					continue;
				}
				kept.push({ file, mtimeMs: stat.mtimeMs });
			} catch { /* ignore vanishing entries */ }
		}
		kept.sort((left, right) => right.mtimeMs - left.mtimeMs);
		const limit = targetPresent ? Math.max(0, MAX_SPILL_FILES - 1) : MAX_SPILL_FILES;
		for (const stale of kept.slice(limit)) {
			try {
				fs.rmSync(stale.file, { force: true });
			} catch { /* ignore concurrent removal */ }
		}
	} catch { /* best-effort pruning */ }
}
