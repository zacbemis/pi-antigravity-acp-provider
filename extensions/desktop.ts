import { readFileSync } from "node:fs";
import path from "node:path";
import type { Provider } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { AcpSessionStore } from "../src/acp/session-store.js";
import { errorMessage } from "../src/acp/errors.js";
import { loadConfig, resolveConfigRoot, resolvePiAgentDir } from "../src/config.js";
import { API_ID, PROVIDER_ID, restoreModels } from "../src/models.js";
import { createAntigravityProvider, savedGoogleLogin } from "../src/provider.js";
import { AntigravityRuntime, type AntigravityConnectionFactory } from "../src/runtime.js";

const MODEL_COMMAND = "antigravity-model";

// Desktop awaits its plugin-owned stream factory and never resolves transport credentials.
type PiStream = Provider<typeof API_ID>["streamSimple"];
type DesktopStream = (...args: Parameters<PiStream>) => Promise<ReturnType<PiStream>>;
type DesktopProvider = Pick<Provider<typeof API_ID>, "id" | "name" | "getModels"> & {
	stream: DesktopStream;
	streamSimple: DesktopStream;
};
type DesktopExtension = ExtensionAPI & { registerProvider(provider: DesktopProvider): void };

/** PI-Desktop's trusted-extension API adds plugin-owned agents. Native Pi uses registerProvider. */
export function isDesktopExtension(pi: ExtensionAPI): pi is DesktopExtension {
	return "registerAgent" in pi && typeof pi.registerAgent === "function" &&
		"unregisterAgent" in pi && typeof pi.unregisterAgent === "function";
}

function profileEntry(file: string): Record<string, unknown> | undefined {
	try {
		const entry: unknown = JSON.parse(readFileSync(path.join(resolvePiAgentDir(), file), "utf8"))[PROVIDER_ID];
		if (entry && typeof entry === "object" && !Array.isArray(entry)) return entry as Record<string, unknown>;
	} catch {
		// Missing or malformed credentials and catalogs are handled independently.
	}
	return undefined;
}

export function desktopGoogleLogin(): string {
	const record = profileEntry("auth.json");
	if (record?.type !== "oauth" || typeof record.access !== "string") {
		throw new Error("Sign in with /login antigravity-acp in your local Pi CLI first.");
	}
	return savedGoogleLogin(record.access);
}

export function createDesktopBinding(pi: DesktopExtension, connectionFactory?: AntigravityConnectionFactory) {
	let session: { cwd: string; id: string; localCheck?: Promise<void> } | undefined;
	function currentSession() {
		if (!session) throw new Error("PI-Desktop has not supplied a local session working directory.");
		return session;
	}
	async function localSession() {
		const active = currentSession();
		// A remote path may also exist on the local machine. Desktop rejects a
		// workspace-scoped pi.exec for remote sessions before spawning a child.
		// Use the runtime's own executable, never a command from the project.
		try {
			active.localCheck ??= pi.exec(process.execPath, ["--version"], {
				cwd: active.cwd, timeout: 5_000, maxBuffer: 4096,
			}).then(({ code, killed, truncated }) => {
				if (code !== 0 || killed || truncated) throw new Error("Working directory check failed");
			});
			await active.localCheck;
		} catch {
			delete active.localCheck;
			throw new Error("Antigravity ACP requires a local PI-Desktop workspace with a usable working directory.");
		}
		if (session !== active) throw new Error("The PI-Desktop session changed before ACP could start.");
		return active;
	}

	const root = resolveConfigRoot();
	const permissionFile = path.join(root, "desktop-config.json");
	// The host shares a sidecar process across workspaces. Scope each runtime, its
	// permission requests, and the ACP process working directory to its own runner.
	const runtime = new AntigravityRuntime(connectionFactory, loadConfig(permissionFile, "default").permissions,
		new AcpSessionStore(path.join(root, "desktop-sessions.json")), {
			toolActivityMode: loadConfig().toolActivity,
			resolveBindingCwd: () => currentSession().cwd,
		});
	const cached = profileEntry("models-store.json")?.models;
	const models = Array.isArray(cached) ? restoreModels(cached) : [];
	const { provider } = createAntigravityProvider(runtime, models.length ? models : undefined);

	pi.on("session_start", (_event, ctx) => {
		session = undefined;
		const id = ctx.sessionManager?.getSessionId?.();
		if (typeof id === "string" && id.trim() && typeof ctx.cwd === "string" && path.isAbsolute(ctx.cwd)) {
			session = { id: `desktop:${id}`, cwd: ctx.cwd };
		}
	});
	pi.on("session_shutdown", async () => {
		const previous = session;
		session = undefined;
		try {
			if (previous) await runtime.closeSession(previous.id);
		} finally {
			await runtime.close();
		}
	});

	pi.registerCommand(MODEL_COMMAND, {
		description: "Use an Antigravity ACP model for this PI-Desktop session",
		async handler(args, ctx) {
			try {
				// Desktop namespaces agent models with the registering extension's id.
				// Its command metadata carries the same id in 'location'.
				const ownCommands = pi.getCommands().filter((cmd) => cmd.source === "extension" && cmd.name === MODEL_COMMAND);
				const command = ownCommands.length === 1 ? ownCommands[0] : undefined;
				if (!command || !("location" in command) || typeof command.location !== "string") {
					throw new Error("Cannot identify this PI-Desktop extension's model catalog.");
				}
				const owner = `extension-agent:${encodeURIComponent(`${command.location}:${PROVIDER_ID}`)}`;
				const available = ctx.modelRegistry.getAvailable().filter((model) => model.provider === owner && model.api === API_ID);
				if (!available.length) throw new Error("No Antigravity ACP models are available in this session.");
				const selected = args.trim() || await ctx.ui.select("Antigravity ACP model", available.map((model) => model.id));
				if (!selected) return;
				const model = available.find((candidate) => candidate.id === selected);
				if (!model) throw new Error(`Unknown Antigravity ACP model: ${selected}`);
				await localSession();
				desktopGoogleLogin();
				if (!await pi.setModel(model)) throw new Error("Wait until this session is idle before switching its model.");
				ctx.ui.notify(`Using ${model.name} through Antigravity ACP.`, "info");
			} catch (error) {
				ctx.ui.notify(errorMessage(error), "error");
			}
		},
	});

	const stream: DesktopStream = async (model, context, options = {}) => {
		if (model.api !== API_ID || !provider.getModels().some((entry) => entry.id === model.id)) {
			throw new Error("Unknown Antigravity ACP model.");
		}
		const desktop = await localSession();
		// Desktop supplies a placeholder (or the previous model's credentials).
		// Forward only ACP options and use the same validated Google login as Pi.
		return provider.streamSimple(model, context, {
			apiKey: desktopGoogleLogin(),
			sessionId: desktop.id,
			...(options.signal && { signal: options.signal }),
			...(options.reasoning && { reasoning: options.reasoning }),
			...(options.cacheRetention && { cacheRetention: options.cacheRetention }),
		});
	};
	const desktopProvider: DesktopProvider = {
		id: provider.id,
		name: provider.name,
		getModels: () => provider.getModels(),
		stream,
		streamSimple: stream,
	};
	pi.registerProvider(desktopProvider);
	return { runtime, permissionFile, localSession };
}
