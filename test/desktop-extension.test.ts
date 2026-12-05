import { normalizeContext, type Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAntigravityAcp } from "../extensions/index.js";
import { AntigravityAcpConnection, type AntigravityConnectionOptions } from "../src/acp/connection.js";
import { AcpSessionStore } from "../src/acp/session-store.js";
import { newGoogleLoginMarker } from "../src/auth.js";
import { FALLBACK_MODELS, PROVIDER_ID } from "../src/models.js";
import { createFakeContext, createFakeExtensionApi } from "./helpers/fake-extension-api.js";

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const neon = FALLBACK_MODELS.find((model) => model.id === "gemini-4-neon")!;
const desktopProviderId = "extension-agent:" + encodeURIComponent("fixture-entry:" + PROVIDER_ID);
const context = normalizeContext({ messages: [{ role: "user", content: "Which account?", timestamp: 1 }] });

let root: string;
let profile: string;
const shutdown: Array<() => Promise<void>> = [];

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-desktop-"));
	profile = path.join(root, "profile");
	fs.mkdirSync(profile);
	vi.stubEnv("PI_CODING_AGENT_DIR", profile);
	vi.spyOn(os, "homedir").mockReturnValue(root);
	vi.stubEnv("GEMINI_API_KEY", "foreign-test-key");
});

afterEach(async () => {
	try {
		for (const close of shutdown.splice(0).reverse()) await close();
	} finally {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		fs.rmSync(root, { recursive: true, force: true });
	}
});

function signIn() {
	const marker = newGoogleLoginMarker();
	const credentials = path.join(profile, "antigravity-acp-provider", "gemini", "antigravity-acp");
	fs.mkdirSync(credentials, { recursive: true });
	fs.writeFileSync(path.join(credentials, "acp_token.json"), JSON.stringify({ refresh_token: "fake-refresh" }));
	fs.writeFileSync(path.join(profile, "auth.json"), JSON.stringify({ [PROVIDER_ID]: { type: "oauth", access: marker } }));
	return marker;
}

function registerRunner(sessionId: string, remoteWorkspace = false) {
	const pi = createFakeExtensionApi(new Map());
	const cwd = path.join(root, sessionId);
	fs.mkdirSync(cwd);
	const exec = vi.fn<ExtensionAPI["exec"]>(async (_command, _args, options) => {
		if (remoteWorkspace && (!options?.cwd || options.cwd === cwd)) {
			throw Object.assign(new Error("extension workspace exec is unavailable for a remote workspace"),
				{ errorCode: "CAPABILITY_UNAVAILABLE" });
		}
		return { code: 0, stdout: process.version, stderr: "", killed: false, truncated: false };
	});
	const setModel = vi.fn(async (_model: Model<string>) => true);
	// PI-Desktop exposes its agent registration pair and assigns a session-local provider ID.
	Object.assign(pi.api, {
		registerAgent: vi.fn(), unregisterAgent: vi.fn(), setModel, exec,
		getCommands: () => [...pi.commands.keys()].map((name) => ({ name, source: "extension", location: "fixture-entry" })),
	});
	const log = path.join(cwd, "acp.jsonl");
	const factory = vi.fn((options: AntigravityConnectionOptions) =>
		new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent, "headless-auth"],
			env: { ...options.env, FAKE_AGENT_LOG_FILE: log } }));
	registerAntigravityAcp(pi.api, factory);
	const provider = pi.providers[0]!;
	const desktopModels = provider.getModels().map(({ thinkingLevelMap: _map, ...model }) => ({ ...model, provider: desktopProviderId }));
	const otherPluginModel = { ...neon, provider: "extension-agent:" + encodeURIComponent("other-entry:" + PROVIDER_ID) };
	const ctx = createFakeContext({ cwd, sessionId });
	Reflect.deleteProperty(ctx.modelRegistry, "getApiKeyForProvider");
	Object.assign(ctx.modelRegistry, { getAvailable: () => [otherPluginModel, ...desktopModels] });
	const close = () => pi.emit("session_shutdown", { reason: "quit" }, ctx);
	shutdown.push(close);
	const start = () => pi.emit("session_start", { reason: "startup" }, ctx);
	const model = desktopModels.find((candidate) => candidate.id === neon.id)!;
	const send = async () => {
		const stream = await provider.streamSimple(model, context, { reasoning: "high", sessionId: "host-placeholder",
			apiKey: "pi-desktop-no-auth" });
		const reply = await stream.result();
		if (reply.stopReason === "error") throw new Error(reply.errorMessage);
		return reply;
	};
	const calls = () => fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as {
		method: string; params?: { cwd?: string }; mode?: string;
	});
	return { pi, provider, ctx, factory, cwd, calls, send, setModel, model, start, close };
}

async function openRunner(sessionId: string) {
	const runner = registerRunner(sessionId);
	await runner.start();
	return runner;
}

describe("PI-Desktop trusted extension", () => {
	it("registers the account catalog synchronously and selects the extension's model over a namesake", async () => {
		signIn();
		fs.writeFileSync(path.join(profile, "models-store.json"), JSON.stringify({ [PROVIDER_ID]: { models: [
			neon, { ...neon, id: "foreign-model", provider: "other" },
		] } }));
		const { pi, provider, ctx, setModel, model, factory } = await openRunner("catalog");
		expect(provider.getModels().map(({ id }) => id)).toEqual([neon.id]);
		expect(provider.auth).toBeUndefined();
		expect(provider.refreshModels).toBeUndefined();
		const command = pi.commands.get("antigravity-model");
		expect(command).toBeDefined();
		await command!.handler(neon.id, ctx as never);
		expect(setModel).toHaveBeenCalledWith(model);
		setModel.mockClear();
		ctx.ui.select.mockResolvedValueOnce(undefined);
		await command!.handler("", ctx as never);
		expect(ctx.ui.select).toHaveBeenCalledOnce();
		expect(setModel).not.toHaveBeenCalled();
		expect(factory).not.toHaveBeenCalled();
	});

	it("uses the saved Google profile and each session's workspace without forwarding the host key", async () => {
		const marker = signIn();
		// The terminal preference must not authorize Desktop actions.
		fs.writeFileSync(path.join(profile, "antigravity-acp-provider", "config.json"), JSON.stringify({ permissions: "yolo" }));
		const first = await openRunner("first-project");
		const second = await openRunner("second-project");
		const replies = await Promise.all([first.send(), second.send()]);
		const store = new AcpSessionStore(path.join(profile, "antigravity-acp-provider", "desktop-sessions.json"));
		for (const [index, runner] of [first, second].entries()) {
			expect(replies[index]).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Google account" }] });
			const calls = runner.calls();
			expect(calls.find(({ method }) => method === "session/new")?.params?.cwd).toBe(runner.cwd);
			expect(calls.find(({ method }) => method === "session/prompt")?.mode).toBe("default");
			expect(calls.some(({ method }) => method === "authenticate")).toBe(false);
			expect(store.get("desktop:" + runner.ctx.sessionManager.getSessionId())).toMatchObject({
				cwd: runner.cwd, acpModelId: "gemini-4-neon-high", credentialId: marker,
			});
		}
		expect(fs.existsSync(path.join(profile, "antigravity-acp-provider", "sessions.json"))).toBe(false);
	});

	it("cannot send before session_start or reuse a closed session's ACP workspace", async () => {
		signIn();
		const runner = registerRunner("lifecycle");
		await expect(runner.send()).rejects.toThrow(/session|workspace/i);
		expect(runner.factory).not.toHaveBeenCalled();

		await runner.start();
		expect((await runner.send()).stopReason).toBe("stop");
		expect(runner.factory).toHaveBeenCalledOnce();
		await runner.close();

		const callsAfterClose = runner.calls();
		await expect(runner.send()).rejects.toThrow(/session|workspace|closed/i);
		expect(runner.calls()).toEqual(callsAfterClose);
		expect(runner.factory).toHaveBeenCalledOnce();
	});

	it("refuses a remote workspace even when its path is also a local directory", async () => {
		signIn();
		const runner = registerRunner("same-local-path", true);
		expect(fs.statSync(runner.cwd).isDirectory()).toBe(true);
		await runner.start();
		await runner.pi.commands.get("antigravity-model")!.handler(neon.id, runner.ctx as never);
		expect(runner.setModel).not.toHaveBeenCalled();
		await expect(runner.send()).rejects.toThrow(/remote|local.*workspace|working directory/i);
		await runner.pi.commands.get("antigravity-acp")!.handler("quota", runner.ctx as never);
		expect(runner.factory).not.toHaveBeenCalled();
	});

	it("leaves account switching and logout to the Pi CLI that owns the login", async () => {
		signIn();
		const authFile = path.join(profile, "auth.json");
		const tokenFile = path.join(profile, "antigravity-acp-provider", "gemini", "antigravity-acp", "acp_token.json");
		const auth = fs.readFileSync(authFile, "utf8");
		const token = fs.readFileSync(tokenFile, "utf8");
		const desktop = await openRunner("accounts");
		const command = desktop.pi.commands.get("antigravity-acp")!;
		for (const alias of ["logout", "account", "switch-account"]) {
			await command.handler(alias, desktop.ctx as never);
			expect(fs.readFileSync(authFile, "utf8")).toBe(auth);
			expect(fs.readFileSync(tokenFile, "utf8")).toBe(token);
			expect(desktop.ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringMatching(/CLI|terminal/i), expect.any(String));
		}
		expect(desktop.factory).not.toHaveBeenCalled();

		const cli = createFakeExtensionApi(new Map());
		registerAntigravityAcp(cli.api);
		const cliContext = createFakeContext({ cwd: root, sessionId: "cli" });
		shutdown.push(() => cli.emit("session_shutdown", { reason: "quit" }, cliContext));
		await cli.commands.get("antigravity-acp")!.handler("logout", cliContext as never);
		expect(fs.existsSync(tokenFile)).toBe(false);
	});

	it("persists the Desktop permission choice independently of CLI permissions and tool activity", async () => {
		signIn();
		const cliFile = path.join(profile, "antigravity-acp-provider", "config.json");
		const cliSettings = { permissions: "yolo", runtimeUpdates: "manual", toolActivity: "full" };
		fs.writeFileSync(cliFile, JSON.stringify(cliSettings));
		const settings = await openRunner("settings");
		const command = settings.pi.commands.get("antigravity-acp")!;
		await command.handler("permissions auto-edit", settings.ctx as never);
		expect(JSON.parse(fs.readFileSync(cliFile, "utf8"))).toEqual(cliSettings);

		await command.handler("tool-activity off", settings.ctx as never);
		expect(JSON.parse(fs.readFileSync(cliFile, "utf8"))).toMatchObject({ ...cliSettings, toolActivity: "off" });
		const reopened = await openRunner("new-session");
		expect((await reopened.send()).stopReason).toBe("stop");
		expect(reopened.calls().find(({ method }) => method === "session/prompt")?.mode).toBe("auto_edit");
	});

	it.each(["missing Pi login", "missing Google profile"])("fails before spawning ACP with %s", async (scenario) => {
		signIn();
		const missing = scenario === "missing Pi login" ? path.join(profile, "auth.json")
			: path.join(profile, "antigravity-acp-provider", "gemini", "antigravity-acp", "acp_token.json");
		fs.unlinkSync(missing);
		const { factory, send } = await openRunner("no-auth");
		await expect(send()).rejects.toThrow(/login|sign in|authenticate/i);
		expect(factory).not.toHaveBeenCalled();
	});
});
