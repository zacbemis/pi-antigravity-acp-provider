import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAntigravityAcp } from "../extensions/index.js";
import { NATIVE_AUTH_GUIDANCE, NATIVE_PROVIDER_ID } from "../src/acp/native-cli.js";
import { createAntigravityProvider } from "../src/provider.js";
import { projectModels } from "../src/models.js";
import { AntigravityRuntime } from "../src/runtime.js";
import { runSetupWizard } from "../src/wizard.js";

const model = { ...projectModels([{ modelId: "gemini-test", name: "Gemini Test" }])[0]!, provider: "antigravity-acp-cli" };
const fixture = new URL("./fixtures/fake-agent.mjs", import.meta.url).href;
let root: string;
let callsFile: string;
let argvFile: string;
let runtime: AntigravityRuntime | undefined;

beforeEach(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "native-agy-")));
	callsFile = path.join(root, "calls.jsonl");
	argvFile = path.join(root, "argv.jsonl");
	vi.stubEnv("PI_CODING_AGENT_DIR", path.join(root, "pi"));
	vi.stubEnv("GEMINI_HOME", path.join(root, "cli-home"));
	vi.stubEnv("AGY_ACP_FORCE_FILE_STORAGE", undefined);
	vi.stubEnv("FAKE_AGENT_LOG_FILE", callsFile);
	vi.stubEnv("FAKE_AGENT_MODE_IDS", "default,accept-edits,auto,plan");
	vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("No registry requests expected")));
});

afterEach(async () => {
	await runtime?.close();
	runtime = undefined;
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

function installFakeCli(): string {
	const executable = path.join(root, "agy with spaces");
	fs.writeFileSync(executable, `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(argvFile)}, JSON.stringify({
	args: process.argv.slice(2), cwd: process.cwd(), home: process.env.GEMINI_HOME,
	forceStorage: process.env.AGY_ACP_FORCE_FILE_STORAGE
}) + "\\n");
if (process.argv.slice(2).join(" ") !== "acp") process.exit(1);
process.argv[2] = "native-cli";
import(${JSON.stringify(fixture)});
`, { mode: 0o700 });
	return executable;
}

function records(file: string) {
	return fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

describe("explicit native agy ACP", () => {
	it.skipIf(process.platform === "win32")("uses host auth and the Pi workspace and confirms the advertised default mode", async () => {
		vi.stubEnv("AGY_ACP_CLI", installFakeCli());
		vi.stubEnv("AGY_ACP_BIN", fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url)));
		runtime = new AntigravityRuntime(undefined, "yolo");
		const { provider } = createAntigravityProvider(runtime);
		expect(provider.id).toBe(model.provider);
		expect(provider.getModels().every((entry) => entry.provider === model.provider)).toBe(true);
		const auth = await provider.auth?.apiKey?.resolve({
			ctx: { env: async () => undefined, fileExists: async () => false }, signal: new AbortController().signal,
		});
		expect(auth).toEqual({ auth: {}, source: "agy CLI" });
		await expect(runtime.discoverModels(undefined)).resolves.toContainEqual(expect.objectContaining({ modelId: model.id }));

		const workspace = path.join(root, "workspace");
		fs.mkdirSync(workspace);
		runtime.setSessionCwd("native-session", workspace);
		const result = await runtime.stream(model, {
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
			tools: [{ name: "read", description: "Read", parameters: Type.Object({ path: Type.String() }) }],
		}, { sessionId: "native-session", apiKey: "stale-Pi-key" }).stream.result();
		expect(result.stopReason).toBe("stop");
		expect((await runtime.snapshot()).processes[0]).toMatchObject({
			modelId: model.id, confirmedAcpModeId: "default", mcpHttp: false,
			omittedTools: [{ name: "read", reason: "Agent did not advertise MCP over HTTP" }],
		});
		expect(records(argvFile).at(-1)).toEqual({ args: ["acp"], cwd: workspace, home: path.join(root, "cli-home") });
		const calls = records(callsFile);
		expect(calls.map((call) => call.method)).not.toContain("authenticate");
		expect(calls.filter((call) => call.method === "session/new").at(-1)).toMatchObject({ params: { cwd: workspace, mcpServers: [] } });
		expect(calls.find((call) => call.method === "session/prompt")?.mode).toBe("default");
		expect(fetch).not.toHaveBeenCalled();
		await expect(runtime.setPermissionMode("yolo")).rejects.toThrow("only the default permission mode");
		await expect(runtime.logout()).rejects.toThrow("Sign in or switch accounts in agy");
	});

	it.skipIf(process.platform === "win32")("refuses to prompt when the native server does not offer default permission mode", async () => {
		vi.stubEnv("AGY_ACP_CLI", installFakeCli());
		vi.stubEnv("FAKE_AGENT_MODE_IDS", "auto,plan");
		runtime = new AntigravityRuntime();
		const result = await runtime.stream(model, { messages: [{ role: "user", content: "hello", timestamp: 1 }] }).stream.result();
		expect(result.errorMessage).toMatch(/did not advertise permission mode 'default'/u);
		expect(records(callsFile).map((call) => call.method)).not.toContain("session/prompt");
	});

	it.skipIf(process.platform === "win32").each([false, true])("opens and prompts through Pi without a Pi API key (stale OAuth record: %s)", async (staleOAuth) => {
		vi.stubEnv("AGY_ACP_CLI", installFakeCli());
		vi.stubEnv("GEMINI_API_KEY", undefined);
		const agentDir = path.join(root, "pi");
		fs.mkdirSync(agentDir);
		if (staleOAuth) {
			fs.writeFileSync(path.join(agentDir, "auth.json"), JSON.stringify({
				"antigravity-acp": { type: "oauth", access: "stale-marker", refresh: "stale-marker", expires: 1 },
			}));
		}
		const settingsManager = SettingsManager.inMemory();
		const resourceLoader = new DefaultResourceLoader({
			cwd: root, agentDir, settingsManager, noExtensions: true, noSkills: true,
			extensionFactories: [(pi) => registerAntigravityAcp(pi)],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			model, cwd: root, agentDir, resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(root),
		});
		try {
			await session.bindExtensions({});
			await session.setModel(model);
			await session.prompt("hello");
			expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			expect(records(callsFile).map((call) => call.method)).not.toContain("authenticate");
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		}
	});

	it("does not fall back to the standalone or managed runtime if the explicit CLI path is invalid", async () => {
		vi.stubEnv("AGY_ACP_CLI", "");
		vi.stubEnv("AGY_ACP_BIN", process.execPath);
		runtime = new AntigravityRuntime();
		const result = await runtime.stream(model, { messages: [{ role: "user", content: "hello", timestamp: 1 }] }).stream.result();
		expect(result.errorMessage).toContain("AGY_ACP_CLI must be the absolute path");
		expect(fetch).not.toHaveBeenCalled();
		expect(fs.existsSync(path.join(root, "pi", "antigravity-acp-provider", "gemini"))).toBe(false);
	});

	it.skipIf(process.platform === "win32")("refreshes Pi's model catalog on native CLI setup and omits auth guidance on spawn errors", async () => {
		vi.stubEnv("AGY_ACP_CLI", installFakeCli());
		runtime = new AntigravityRuntime();
		const notify = vi.fn();
		const refresh = vi.fn().mockResolvedValue({ aborted: false, errors: new Map() });
		await runSetupWizard({ ui: { notify }, modelRegistry: { refresh } } as never, runtime);
		expect(refresh).toHaveBeenCalledWith({ allowNetwork: true, providers: [NATIVE_PROVIDER_ID], force: true });
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("Models discovered:"), "info");

		await runtime.close();
		vi.stubEnv("AGY_ACP_CLI", "/nonexistent/agy");
		runtime = new AntigravityRuntime();
		notify.mockClear();
		await runSetupWizard({ ui: { notify }, modelRegistry: { refresh } } as never, runtime);
		expect(notify).toHaveBeenLastCalledWith(
			expect.stringContaining("AGY_ACP_CLI must be the absolute path"),
			"error",
		);
		expect(notify.mock.calls.at(-1)?.[0]).not.toContain(NATIVE_AUTH_GUIDANCE);
	});
});
