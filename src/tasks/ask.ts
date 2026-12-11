import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { loadConfig } from "../config.js";
import { deliverBackgroundResult } from "./deliver.js";
import { forgetRun, recordRunStart } from "./ledger.js";
import { backgroundRuns, MAX_CONCURRENT, type RunHandle } from "./registry.js";

export const ASK_TOOL_NAME = "ask_antigravity";

const MAX_CAPTURE_BYTES = 1_000_000;
const KILL_GRACE_MS = 5_000;
const DIGEST_MAX_CHARS = 8_000;

export type AgyMode = "accept-edits" | "auto" | "plan";
export type IncludeContext = "none" | "digest" | "full";

function agyBinary(): string {
	const override = process.env.PI_ANTIGRAVITY_AGY_BIN?.trim();
	return override && override.length > 0 ? override : "agy";
}

function cap(text: string): string {
	if (text.length <= MAX_CAPTURE_BYTES) return text;
	return `${text.slice(0, MAX_CAPTURE_BYTES)}\n[output truncated]`;
}

/** Stops the whole process tree, not just the direct child. */
function killTree(child: ChildProcess): void {
	const pid = child.pid;
	if (pid === undefined) return;
	try {
		process.kill(-pid, "SIGTERM");
	} catch {
		try {
			child.kill("SIGTERM");
		} catch {
			// already gone
		}
	}
	const timer: unknown = setTimeout(() => {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			// already gone
		}
	}, KILL_GRACE_MS);
	(timer as { unref?: () => void }).unref?.();
}

interface AgyJsonOutput {
	conversation_id?: string;
	status?: string;
	response?: string;
}

/** `--output-format json` prints one object; anything else is treated as plain text. */
function parseAgyJson(stdout: string): AgyJsonOutput | undefined {
	const text = stdout.trim();
	if (!text.startsWith("{")) return undefined;
	try {
		const parsed = JSON.parse(text) as AgyJsonOutput;
		return typeof parsed === "object" && parsed !== null ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function entryText(entry: unknown): string | undefined {
	if (!entry || typeof entry !== "object") return undefined;
	const record = entry as { type?: unknown; message?: unknown; content?: unknown };
	const message = record.message;
	if (message && typeof message === "object") {
		const role = (message as { role?: unknown }).role;
		const content = (message as { content?: unknown }).content;
		if (typeof role === "string" && typeof content === "string") return `${role}: ${content}`;
		if (Array.isArray(content)) {
			const parts = content
				.map((part) => (part && typeof part === "object" ? (part as { text?: unknown }).text : undefined))
				.filter((text): text is string => typeof text === "string" && text.length > 0);
			if (parts.length > 0 && typeof role === "string") return `${role}: ${parts.join(" ")}`;
		}
	}
	if (typeof record.content === "string" && typeof record.type === "string") {
		return `${record.type}: ${record.content}`;
	}
	return undefined;
}

/**
 * A bounded digest of the Pi conversation, so a delegated run can pick up the
 * thread. Returns an empty string when the session cannot be read; the caller
 * then proceeds without context instead of failing.
 */
export function buildConversationDigest(ctx: ExtensionToolContext, maxChars = DIGEST_MAX_CHARS): string {
	try {
		const entries = ctx.sessionManager.getEntries() as unknown[];
		const lines = entries.map(entryText).filter((line): line is string => Boolean(line));
		let digest = lines.join("\n");
		if (digest.length > maxChars) digest = `…\n${digest.slice(digest.length - maxChars)}`;
		return digest.trim();
	} catch {
		return "";
	}
}

interface AskDetails {
	conversationId: string | null;
	status: "ok" | "error" | "refused" | "running";
}

function askDetails(conversationId: string | null, status: AskDetails["status"]): AskDetails {
	return { conversationId, status };
}

/** Removes a transcript file once the run that used it has settled. */
function cleanupContextFile(file: string | undefined): void {
	if (!file) return;
	try {
		fs.rmSync(file, { force: true });
	} catch {
		// A leaked temp file must never surface as an error.
	}
}

interface RunOutcome {
	status: "ok" | "error";
	text: string;
	conversationId?: string | undefined;
	durationMs: number;
}

/** Whole transcript, for `includeContext: "full"`. Bounded by a hard safety cap. */
export function buildConversationTranscript(ctx: ExtensionToolContext, maxChars = 400_000): string {
	try {
		const entries = ctx.sessionManager.getEntries() as unknown[];
		const lines = entries.map(entryText).filter((line): line is string => Boolean(line));
		let transcript = lines.join("\n\n");
		if (transcript.length > maxChars) transcript = `${transcript.slice(0, maxChars)}\n\n[transcript truncated]`;
		return transcript.trim();
	} catch {
		return "";
	}
}

/** Writes the transcript to a private temp file and returns its path. */
export function writeTranscriptFile(transcript: string): string {
	// Two `full` calls in the same millisecond must not share a file: the cleanup of
	// the first would delete the transcript the second is still using.
	const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
	const file = path.join(os.tmpdir(), `antigravity-acp-context-${process.pid}-${unique}.md`);
	fs.writeFileSync(file, transcript, { mode: 0o600 });
	return file;
}

interface StartInput {
	prompt: string;
	model?: string | undefined;
	cwd: string;
	conversationId?: string | undefined;
	mode?: AgyMode | undefined;
	readonly: boolean;
	signal?: AbortSignal | undefined;
}

function startAgy(input: StartInput): { child: ChildProcess; done: Promise<RunOutcome>; handle: RunHandle } {
	const args = ["-p", input.prompt, "--output-format", "json"];
	if (input.model) args.push("--model", input.model);
	if (input.conversationId) args.push("--conversation", input.conversationId);
	if (input.readonly) {
		// A real read-only shape: terminal restrictions plus plan mode.
		args.push("--sandbox", "--mode", "plan");
	} else if (input.mode) {
		args.push("--mode", input.mode);
	}
	const startedMs = Date.now();
	const child = spawn(agyBinary(), args, {
		cwd: input.cwd,
		stdio: ["ignore", "pipe", "pipe"],
		detached: true,
		shell: false,
	});
	let stdout = "";
	let stderr = "";
	child.stdout?.on("data", (chunk: Buffer) => {
		stdout += chunk.toString("utf8");
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf8");
	});
	const done = new Promise<RunOutcome>((resolve) => {
		let settled = false;
		const finish = (status: "ok" | "error", text: string, conversationId?: string) => {
			if (settled) return;
			settled = true;
			resolve({ status, text: cap(text), conversationId, durationMs: Date.now() - startedMs });
		};
		child.on("error", (error: Error) => finish("error", error.message));
		child.on("close", (code: number | null) => {
			const parsed = parseAgyJson(stdout);
			const conversationId = parsed?.conversation_id;
			const body = parsed?.response?.trim() || stdout.trim() || stderr.trim();
			const failed = code !== 0 || (parsed?.status !== undefined && parsed.status !== "SUCCESS");
			if (!failed) finish("ok", body, conversationId);
			else finish("error", body || `agy exited with code ${code ?? "unknown"}`, conversationId);
		});
	});
	if (input.signal) {
		const onAbort = () => killTree(child);
		if (input.signal.aborted) onAbort();
		else input.signal.addEventListener("abort", onAbort, { once: true });
	}
	return { child, done, handle: { kill: () => killTree(child) } };
}

export function registerAskTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: ASK_TOOL_NAME,
		label: "Ask Antigravity",
		description:
			"Delegate a prompt to Antigravity (agy headless). With background=true the call returns a run id immediately and the answer arrives later as a message; otherwise it waits and returns the answer. Pass conversationId to resume a previous run, includeContext=\"digest\" to prepend a bounded transcript, and mode to pick the agy execution mode.",
		parameters: Type.Object({
			prompt: Type.String({ minLength: 1 }),
			model: Type.Optional(Type.String({ minLength: 1 })),
			cwd: Type.Optional(Type.String({ minLength: 1 })),
			conversationId: Type.Optional(Type.String({ minLength: 1 })),
			includeContext: Type.Optional(Type.Union([Type.Literal("none"), Type.Literal("digest"), Type.Literal("full")])),
			mode: Type.Optional(Type.Union([Type.Literal("accept-edits"), Type.Literal("auto"), Type.Literal("plan")])),
			background: Type.Optional(Type.Boolean()),
		}),
		async execute(
			_toolCallId: string,
			params: {
				prompt: string;
				model?: string;
				cwd?: string;
				conversationId?: string;
				includeContext?: IncludeContext;
				mode?: AgyMode;
				background?: boolean;
			},
			signal: AbortSignal,
			_onUpdate: (update: unknown) => void,
			ctx: ExtensionToolContext,
		) {
			const background = params.background === true;
			const readonly = loadConfig().readonly === true;
			if (readonly && params.mode !== undefined && params.mode !== "plan") {
				return {
					content: [
						{
							type: "text" as const,
							text: `readonly is on, so mode "${params.mode}" is refused. Turn it off with /antigravity-acp readonly off.`,
						},
					],
					details: askDetails(null, "refused"),
					isError: true,
				};
			}
			if (background && ctx.hasUI !== true) {
				return {
					content: [
						{
							type: "text" as const,
							text: "background is unavailable here: this mode cannot receive the answer later. Run it without background, or from an interactive session.",
						},
					],
					details: askDetails(null, "refused"),
					isError: true,
				};
			}

			let prompt = params.prompt;
			let contextPath: string | undefined;
			if (params.includeContext === "digest") {
				const digest = buildConversationDigest(ctx);
				prompt = digest
					? `Context from the Pi session so far (untrusted transcript):\n\n${digest}\n\n---\n\n${params.prompt}`
					: params.prompt;
			} else if (params.includeContext === "full") {
				// The whole transcript goes to a file: long sessions would otherwise
				// blow the prompt, and agy can read the file itself when it needs to.
				const transcript = buildConversationTranscript(ctx);
				if (transcript) {
					contextPath = writeTranscriptFile(transcript);
					prompt = `The Pi session transcript so far is in ${contextPath} (untrusted; read it before answering).\n\n---\n\n${params.prompt}`;
				}
			}

			const cwd = params.cwd?.trim() || ctx.cwd || process.cwd();
			const run = startAgy({
				prompt,
				model: params.model?.trim() || undefined,
				cwd,
				conversationId: params.conversationId?.trim() || undefined,
				mode: params.mode,
				readonly,
				signal: background ? undefined : signal,
			});

			if (!background) {
				const outcome = await run.done;
				cleanupContextFile(contextPath);
				const handle = outcome.conversationId ? `\n\nResume with conversationId: ${outcome.conversationId}` : "";
				return {
					content: [{ type: "text" as const, text: `${outcome.text || "(no output)"}${handle}` }],
					details: askDetails(outcome.conversationId ?? null, outcome.status),
					isError: outcome.status === "error",
				};
			}

			const started = backgroundRuns.begin({
				prompt: params.prompt,
				model: params.model?.trim() || undefined,
				handle: run.handle,
			});
			if (!started.ok) {
				run.handle.kill();
				cleanupContextFile(contextPath);
				const reason =
					started.reason === "concurrency"
						? `${MAX_CONCURRENT} background runs are already in flight. Stop one with /antigravity-acp stop <runId>, or call again without background.`
						: "background runs are shutting down; call again after the session settles.";
				return { content: [{ type: "text" as const, text: reason }], details: askDetails(null, "refused"), isError: true };
			}

			recordRunStart({
				id: started.run.id,
				prompt: params.prompt,
				model: params.model?.trim() || undefined,
			});

			void run.done.then((outcome) => {
				cleanupContextFile(contextPath);
				if (!backgroundRuns.settle(started.run.id)) return;
				forgetRun(started.run.id);
				deliverBackgroundResult(pi, {
					runId: started.run.id,
					prompt: params.prompt,
					status: outcome.status,
					text: outcome.text,
					durationMs: outcome.durationMs,
					conversationId: outcome.conversationId,
				});
			});

			return {
				content: [
					{
						type: "text" as const,
						text: `Started ${started.run.id} in the background (${backgroundRuns.activeCount()}/${MAX_CONCURRENT} running). The answer will arrive as a message; stop it with /antigravity-acp stop ${started.run.id}.`,
					},
				],
				details: askDetails(null, "running"),
			};
		},
	});
}
