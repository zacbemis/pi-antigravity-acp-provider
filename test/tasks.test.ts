import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { formatBackgroundResult, MAX_DELIVERY_CHARS } from "../src/tasks/deliver.js";
import { buildConversationDigest, writeTranscriptFile } from "../src/tasks/ask.js";
import {
	forgetRun,
	listRunRecords,
	markInterruptedRuns,
	recordRunFinished,
	recordRunStart,
} from "../src/tasks/ledger.js";
import { listArtifacts, listTaskLogs, probeLiveness, resolveAgyStateRoot } from "../src/tasks/paths.js";
import { BackgroundRegistry, MAX_CONCURRENT } from "../src/tasks/registry.js";

function handle() {
	let killed = 0;
	return { killed: () => killed, handle: { kill: () => (killed += 1) } };
}

describe("BackgroundRegistry", () => {
	it("refuses a run past the concurrency cap", () => {
		const registry = new BackgroundRegistry();
		for (let index = 0; index < MAX_CONCURRENT; index += 1) {
			const started = registry.begin({ prompt: `p${index}`, handle: handle().handle });
			expect(started.ok).toBe(true);
		}
		const refused = registry.begin({ prompt: "one too many", handle: handle().handle });
		expect(refused.ok).toBe(false);
		if (!refused.ok) expect(refused.reason).toBe("concurrency");
		expect(registry.activeCount()).toBe(MAX_CONCURRENT);
	});

	it("settles a run exactly once", () => {
		const registry = new BackgroundRegistry();
		const started = registry.begin({ prompt: "once", handle: handle().handle });
		expect(started.ok).toBe(true);
		if (!started.ok) return;
		expect(registry.settle(started.run.id)).toBe(true);
		expect(registry.settle(started.run.id)).toBe(false);
		expect(registry.activeCount()).toBe(0);
	});

	it("kills running children and blocks later settles on dispose", () => {
		const registry = new BackgroundRegistry();
		const first = handle();
		const second = handle();
		const a = registry.begin({ prompt: "a", handle: first.handle });
		registry.begin({ prompt: "b", handle: second.handle });
		expect(a.ok).toBe(true);
		expect(registry.disposeAll()).toBe(2);
		expect(first.killed()).toBe(1);
		expect(second.killed()).toBe(1);
		if (a.ok) expect(registry.settle(a.run.id)).toBe(false);
		const refused = registry.begin({ prompt: "after dispose", handle: handle().handle });
		expect(refused.ok).toBe(false);
		if (!refused.ok) expect(refused.reason).toBe("disposed");
	});

	it("stops one run without touching the others", () => {
		const registry = new BackgroundRegistry();
		const a = handle();
		const b = handle();
		const first = registry.begin({ prompt: "a", handle: a.handle });
		registry.begin({ prompt: "b", handle: b.handle });
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		expect(registry.stop(first.run.id)).toBe(true);
		expect(a.killed()).toBe(1);
		expect(b.killed()).toBe(0);
		expect(registry.stop("bg_missing")).toBe(false);
	});
});

describe("formatBackgroundResult", () => {
	it("marks the body untrusted and reports the run", () => {
		const body = formatBackgroundResult({
			runId: "bg_abc123",
			prompt: "do the thing",
			status: "ok",
			text: "the answer",
			durationMs: 12_000,
		});
		expect(body).toContain("bg_abc123");
		expect(body).toContain("12s");
		expect(body).toContain("UNTRUSTED CONTENT");
		expect(body).toContain("the answer");
	});

	it("caps a runaway answer", () => {
		const body = formatBackgroundResult({
			runId: "bg_big",
			prompt: "p",
			status: "ok",
			text: "x".repeat(MAX_DELIVERY_CHARS + 500),
			durationMs: 1,
		});
		expect(body.length).toBeLessThan(MAX_DELIVERY_CHARS + 2_000);
		expect(body).toContain("truncated");
	});
});

describe("paths", () => {
	let root: string;
	const previous = process.env.PI_ANTIGRAVITY_ACP_STATE_DIR;

	beforeEach(async () => {
		root = await mkdtemp(path.join(os.tmpdir(), "acp-tasks-"));
		process.env.PI_ANTIGRAVITY_ACP_STATE_DIR = root;
	});

	afterEach(async () => {
		if (previous === undefined) delete process.env.PI_ANTIGRAVITY_ACP_STATE_DIR;
		else process.env.PI_ANTIGRAVITY_ACP_STATE_DIR = previous;
		await rm(root, { recursive: true, force: true });
	});

	it("honours the state-dir override", () => {
		expect(resolveAgyStateRoot()).toBe(path.resolve(root));
	});

	it("lists conversation files and drops symlinks that escape the conversation", async () => {
		const conversation = path.join(root, "brain", "conv-1");
		await mkdir(conversation, { recursive: true });
		await writeFile(path.join(conversation, "chart.png"), "x");
		await writeFile(path.join(conversation, "notes.metadata.json"), "{}");
		await writeFile(path.join(conversation, ".hidden"), "x");
		await symlink("/etc/hosts", path.join(conversation, "escape.txt"));

		const artifacts = await listArtifacts();
		const names = artifacts.map((entry) => entry.name);
		expect(names).toContain("chart.png");
		expect(names).not.toContain("notes.metadata.json");
		expect(names).not.toContain(".hidden");
		expect(names).not.toContain("escape.txt");
		expect(artifacts.find((entry) => entry.name === "chart.png")?.media).toBe("image/png");
	});

	it("returns nothing when the state root does not exist", async () => {
		expect(await listArtifacts()).toEqual([]);
		expect(await listTaskLogs()).toEqual([]);
	});

	it("parses task logs newest first and reports liveness unknown without lsof data", async () => {
		const tasks = path.join(root, "brain", "conv-2", ".system_generated", "tasks");
		await mkdir(tasks, { recursive: true });
		await writeFile(path.join(tasks, "task-7.log"), "seven\n");
		await writeFile(path.join(tasks, "task-12.log"), "twelve\n");
		await writeFile(path.join(tasks, "not-a-task.log"), "x");

		const logs = await listTaskLogs();
		expect(logs.map((entry) => entry.id)).toEqual([12, 7]);
		expect(logs.every((entry) => entry.file.endsWith(".log"))).toBe(true);
	});

	it("probeLiveness returns an empty set for no files", async () => {
		const active = await probeLiveness([]);
		expect(active?.size).toBe(0);
	});
});

describe("buildConversationDigest", () => {
	function ctxWith(entries: unknown[] | (() => unknown[])) {
		return {
			sessionManager: {
				getEntries: typeof entries === "function" ? entries : () => entries,
			},
		} as unknown as Parameters<typeof buildConversationDigest>[0];
	}

	it("keeps only the tail and bounds the size", () => {
		const entries = Array.from({ length: 50 }, (_value, index) => ({
			type: "message",
			message: { role: "user", content: `line ${index} ${"x".repeat(200)}` },
		}));
		const digest = buildConversationDigest(ctxWith(entries), 500);
		expect(digest.length).toBeLessThanOrEqual(502);
		expect(digest).toContain("line 49");
		expect(digest).not.toContain("line 0 ");
	});

	it("returns an empty string when the session cannot be read", () => {
		const digest = buildConversationDigest(
			ctxWith(() => {
				throw new Error("stale session");
			}),
		);
		expect(digest).toBe("");
	});
});

describe("writeTranscriptFile", () => {
	it("gives two transcripts written in the same millisecond distinct files", async () => {
		const first = writeTranscriptFile("first transcript");
		const second = writeTranscriptFile("second transcript");
		try {
			expect(first).not.toBe(second);
			expect(await readFile(first, "utf8")).toBe("first transcript");
			expect(await readFile(second, "utf8")).toBe("second transcript");
		} finally {
			await rm(first, { force: true });
			await rm(second, { force: true });
		}
	});
});


describe("background run ledger", () => {
	let ledger: string;

	beforeEach(async () => {
		const root = await mkdtemp(path.join(os.tmpdir(), "acp-ledger-"));
		ledger = path.join(root, "background-runs.json");
	});

	it("records a run as running and forgets it on request", () => {
		recordRunStart({ id: "bg_1", prompt: "do the thing" }, ledger);
		expect(listRunRecords(ledger).map((record) => record.id)).toEqual(["bg_1"]);
		expect(listRunRecords(ledger)[0]?.status).toBe("running");
		expect(forgetRun("bg_1", ledger)).toBe(true);
		expect(listRunRecords(ledger)).toEqual([]);
	});

	it("marks only runs left running by a dead process as interrupted", () => {
		recordRunStart({ id: "bg_dead", prompt: "lost one" }, ledger);
		recordRunStart({ id: "bg_done", prompt: "finished one" }, ledger);
		recordRunFinished("bg_done", ledger);

		const interrupted = markInterruptedRuns(ledger);
		expect(interrupted.map((record) => record.id)).toEqual(["bg_dead"]);

		const after = listRunRecords(ledger);
		expect(after.find((record) => record.id === "bg_dead")?.status).toBe("interrupted");
		expect(after.find((record) => record.id === "bg_done")?.status).toBe("done");
		expect(markInterruptedRuns(ledger)).toEqual([]);
	});

	it("keeps the prompt so an interrupted run can be re-run", () => {
		recordRunStart({ id: "bg_x", prompt: "crea el informe", model: "gemini-4-neon" }, ledger);
		markInterruptedRuns(ledger);
		const [record] = listRunRecords(ledger);
		expect(record?.prompt).toBe("crea el informe");
		expect(record?.model).toBe("gemini-4-neon");
	});

	it("tolerates a malformed ledger", async () => {
		await writeFile(ledger, "not json");
		expect(listRunRecords(ledger)).toEqual([]);
		recordRunStart({ id: "bg_ok", prompt: "p" }, ledger);
		expect(listRunRecords(ledger).map((record) => record.id)).toEqual(["bg_ok"]);
	});
});
