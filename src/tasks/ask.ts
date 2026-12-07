import { spawn, type ChildProcess } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { deliverBackgroundResult } from "./deliver.js";
import { backgroundRuns, MAX_CONCURRENT, type RunHandle } from "./registry.js";

export const ASK_TOOL_NAME = "ask_antigravity";

const MAX_CAPTURE_BYTES = 1_000_000;
const KILL_GRACE_MS = 5_000;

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

interface RunOutcome {
	status: "ok" | "error";
	text: string;
	durationMs: number;
}

function startAgy(input: {
	prompt: string;
	model?: string | undefined;
	cwd: string;
	signal?: AbortSignal | undefined;
}): { child: ChildProcess; done: Promise<RunOutcome>; handle: RunHandle } {
	const args = ["-p", input.prompt];
	if (input.model) args.push("--model", input.model);
	const startedMs = Date.now();
	const child = spawn(agyBinary(), args, {
		cwd: input.cwd,
		stdio: ["ignore", "pipe", "pipe"],
		detached: true,
		shell: false,
		env: { ...process.env, PI_ANTIGRAVITY_AGY_HEADLESS: "1" },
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
		const finish = (status: "ok" | "error", text: string) => {
			if (settled) return;
			settled = true;
			resolve({ status, text, durationMs: Date.now() - startedMs });
		};
		child.on("error", (error: Error) => finish("error", error.message));
		child.on("close", (code: number | null) => {
			const text = cap(stdout.trim() || stderr.trim());
			if (code === 0) finish("ok", text);
			else finish("error", text || `agy exited with code ${code ?? "unknown"}`);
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
			"Delegate a prompt to Antigravity (agy headless). With background=true the call returns a run id immediately and the answer arrives later as a message; otherwise it waits and returns the answer.",
		parameters: Type.Object({
			prompt: Type.String({ minLength: 1 }),
			model: Type.Optional(Type.String({ minLength: 1 })),
			cwd: Type.Optional(Type.String({ minLength: 1 })),
			background: Type.Optional(Type.Boolean()),
		}),
		async execute(
			_toolCallId: string,
			params: { prompt: string; model?: string; cwd?: string; background?: boolean },
			signal: AbortSignal,
			_onUpdate: (update: unknown) => void,
			ctx: { hasUI?: boolean; cwd?: string },
		) {
			const background = params.background === true;
			if (background && ctx.hasUI !== true) {
				return {
					content: [
						{
							type: "text" as const,
							text: "background is unavailable here: this mode cannot receive the answer later. Run it without background, or from an interactive session.",
						},
					],
					details: {},
					isError: true,
				};
			}
			const cwd = params.cwd?.trim() || ctx.cwd || process.cwd();
			const run = startAgy({
				prompt: params.prompt,
				model: params.model?.trim() || undefined,
				cwd,
				signal: background ? undefined : signal,
			});

			if (!background) {
				const outcome = await run.done;
				return {
					content: [{ type: "text" as const, text: outcome.text || "(no output)" }],
					details: {},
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
				const reason =
					started.reason === "concurrency"
						? `${MAX_CONCURRENT} background runs are already in flight. Stop one with /antigravity-acp stop <runId>, or call again without background.`
						: "background runs are shutting down; call again after the session settles.";
				return { content: [{ type: "text" as const, text: reason }], details: {}, isError: true };
			}

			void run.done.then((outcome) => {
				if (!backgroundRuns.settle(started.run.id)) return;
				deliverBackgroundResult(pi, {
					runId: started.run.id,
					prompt: params.prompt,
					status: outcome.status,
					text: outcome.text,
					durationMs: outcome.durationMs,
				});
			});

			return {
				content: [
					{
						type: "text" as const,
						text: `Started ${started.run.id} in the background (${backgroundRuns.activeCount()}/${MAX_CONCURRENT} running). The answer will arrive as a message; stop it with /antigravity-acp stop ${started.run.id}.`,
					},
				],
				details: {},
			};
		},
	});
}
