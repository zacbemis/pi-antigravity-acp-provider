import type { Tool } from "@earendil-works/pi-ai";
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import net from "node:net";
import os from "node:os";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";

import {
	EAGER_BRIDGE_BUDGET_BYTES,
	MAX_MCP_TOOL_NAME_LENGTH,
	PI_BASH_MAX_TIMEOUT_SECONDS,
	PiMcpBridge,
	type PiToolInvocation,
} from "../src/mcp/bridge.js";
import { projectToolSchema } from "../src/mcp/schema.js";

const tools: Tool[] = [
	{
		name: "echo",
		description: "Echo text",
		parameters: Type.Object({ text: Type.String() }),
	},
];

describe("PiMcpBridge", () => {
	it("authenticates, lists namespaced tools, and revalidates arguments", async () => {
		const onCall = vi.fn(async ({ arguments: args }) => ({
			content: [{ type: "text" as const, text: String(args.text) }],
		}));
		const bridge = new PiMcpBridge({ tools, onCall });
		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
		const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
		const client = new Client({ name: "bridge-test", version: "1" }, { capabilities: {} });
		const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), {
			requestInit: { headers },
		});
		try {
			await client.connect(transport as Parameters<typeof client.connect>[0]);
			const catalog = await client.listTools();
			expect(catalog.tools.map((tool) => tool.name)).toEqual(["pi_echo"]);
			const invalid = await client.callTool({ name: "pi_echo", arguments: { text: 7 } });
			expect(invalid.isError).toBe(true);
			const invalidText = (invalid.content as { type: string; text: string }[])[0]?.text ?? "";
			expect(invalidText).toContain("pi_echo");
			expect(invalidText).toContain("/text:");
			expect(invalidText).toContain("Expected arguments: {text: string}");
			expect(onCall).not.toHaveBeenCalled();
			const valid = await client.callTool({ name: "pi_echo", arguments: { text: "hello" } });
			expect(valid.content).toEqual([{ type: "text", text: "hello" }]);
			expect(onCall).toHaveBeenCalledOnce();
			const unauthorized = await fetch(descriptor.url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			});
			expect(unauthorized.status).toBe(401);
		} finally {
			await client.close();
			await bridge.close();
		}
	});

	it("closes promptly even with an open HTTP keep-alive socket", async () => {
		const bridge = new PiMcpBridge({
			tools,
			onCall: async () => ({ content: [{ type: "text", text: "ok" }] }),
		});
		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
		const parsed = new URL(descriptor.url);
		const socket = net.createConnection({ host: parsed.hostname, port: Number(parsed.port) });
		try {
			await new Promise<void>((resolve, reject) => {
				socket.once("connect", resolve);
				socket.once("error", reject);
			});
			socket.write(`POST ${parsed.pathname} HTTP/1.1\r\nHost: ${parsed.host}\r\nConnection: keep-alive\r\nContent-Length: 2\r\n\r\n{}`);
			await new Promise<void>((resolve) => socket.once("data", () => resolve()));

			const started = Date.now();
			await Promise.race([
				bridge.close(),
				new Promise<never>((_, reject) => setTimeout(() => reject(new Error("bridge.close() hung on keep-alive socket")), 1_000)),
			]);
			expect(Date.now() - started).toBeLessThan(1_000);
		} finally {
			socket.destroy();
			await bridge.close();
		}
	});

	it("projects more than 64 tools without silent truncation", async () => {
		const manyTools: Tool[] = Array.from({ length: 96 }, (_, index) => ({
			name: `tool_${index}`,
			description: `Tool ${index}`,
			parameters: Type.Object({ value: Type.String() }),
		}));
		const onCall = vi.fn(async ({ name, arguments: args }) => ({
			content: [{ type: "text" as const, text: `${name}:${String(args.value)}` }],
		}));
		const bridge = new PiMcpBridge({ tools: manyTools, onCall });
		expect(bridge.omissions).toEqual([]);
		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
		const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
		const client = new Client({ name: "many-tools-test", version: "1" }, { capabilities: {} });
		const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), {
			requestInit: { headers },
		});
		try {
			await client.connect(transport as Parameters<typeof client.connect>[0]);
			const catalog = await client.listTools();
			expect(catalog.tools).toHaveLength(96);
			expect(catalog.tools.at(-1)?.name).toBe("pi_tool_95");
			const result = await client.callTool({ name: "pi_tool_95", arguments: { value: "ok" } });
			expect(result.content).toEqual([{ type: "text", text: "tool_95:ok" }]);
		} finally {
			await client.close();
			await bridge.close();
		}
	});

	describe("bash timeout cap", () => {
		const bashTools: Tool[] = [{
			name: "bash",
			description: "Run a command",
			parameters: Type.Object({ command: Type.String(), timeout: Type.Optional(Type.Number()) }),
		}, {
			name: "wait",
			description: "Wait in milliseconds",
			parameters: Type.Object({ timeout: Type.Number() }),
		}];

		async function callBridge(isBuiltinTool: ((name: string) => boolean) | undefined, name: string, args: Record<string, unknown>) {
			const onCall = vi.fn(async (_invocation: PiToolInvocation) => ({ content: [{ type: "text" as const, text: "done" }] }));
			const bridge = new PiMcpBridge({ tools: bashTools, onCall, ...(isBuiltinTool ? { isBuiltinTool } : {}) });
			const descriptor = await bridge.start();
			if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
			const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
			const client = new Client({ name: "bridge-test", version: "1" }, { capabilities: {} });
			const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), { requestInit: { headers } });
			try {
				await client.connect(transport as Parameters<typeof client.connect>[0]);
				const result = await client.callTool({ name, arguments: args });
				return { sent: onCall.mock.calls[0]![0].arguments, content: result.content as { type: string; text: string }[] };
			} finally {
				await client.close();
				await bridge.close();
			}
		}

		const builtin = (name: string) => name === "bash";

		it("caps a valid long timeout on Pi's built-in bash and says so", async () => {
			const capped = await callBridge(builtin, "pi_bash", { command: "make test", timeout: 900 });
			expect(capped.sent).toEqual({ command: "make test", timeout: 150 });
			expect(capped.content[0]!.text).toContain("timeout 900 s lowered to 150 s");
			expect(capped.content[1]).toEqual({ type: "text", text: "done" });

			const kept = await callBridge(builtin, "pi_bash", { command: "ls", timeout: 150 });
			expect(kept).toEqual({ sent: { command: "ls", timeout: 150 }, content: [{ type: "text", text: "done" }] });

			const other = await callBridge(() => true, "pi_wait", { timeout: 900 });
			expect(other).toEqual({ sent: { timeout: 900 }, content: [{ type: "text", text: "done" }] });
		});

		it("passes a timeout Pi's built-in bash rejects through unchanged", async () => {
			// Pi's bash accepts finite seconds above 0 up to 2147483.647 (setTimeout's limit).
			for (const timeout of [3_000_000, 2_147_484, 0, -5]) {
				const call = await callBridge(builtin, "pi_bash", { command: "printf ok", timeout });
				expect(call).toEqual({ sent: { command: "printf ok", timeout }, content: [{ type: "text", text: "done" }] });
			}
			const largestValid = await callBridge(builtin, "pi_bash", { command: "printf ok", timeout: 2_147_483.647 });
			expect(largestValid.sent).toEqual({ command: "printf ok", timeout: 150 });
		});

		it("leaves a bash that is not Pi's built-in uncapped", async () => {
			for (const isBuiltinTool of [undefined, () => false]) {
				const call = await callBridge(isBuiltinTool, "pi_bash", { command: "make test", timeout: 900 });
				expect(call).toEqual({ sent: { command: "make test", timeout: 900 }, content: [{ type: "text", text: "done" }] });
			}
		});

		it("defaults an omitted timeout on Pi's built-in bash to 150 s and notes only if it times out", async () => {
			const call = await callBridge(builtin, "pi_bash", { command: "make test" });
			expect(call).toEqual({ sent: { command: "make test", timeout: 150 }, content: [{ type: "text", text: "done" }] });

			const nonBuiltin = await callBridge(() => false, "pi_bash", { command: "make test" });
			expect(nonBuiltin).toEqual({ sent: { command: "make test" }, content: [{ type: "text", text: "done" }] });

			const onTimeout = vi.fn(async (_invocation: PiToolInvocation) => ({
				content: [{ type: "text" as const, text: "Command timed out after 150 seconds" }],
				isError: true,
			}));
			const bridge = new PiMcpBridge({ tools: bashTools, onCall: onTimeout, isBuiltinTool: builtin });
			const descriptor = await bridge.start();
			if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
			const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
			const client = new Client({ name: "timeout-note-test", version: "1" }, { capabilities: {} });
			const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), { requestInit: { headers } });
			try {
				await client.connect(transport as Parameters<typeof client.connect>[0]);
				const result = await client.callTool({ name: "pi_bash", arguments: { command: "sleep 300" } });
				expect(result.isError).toBe(true);
				const content = result.content as { type: string; text: string }[];
				expect(content[0]!.text).toContain("default bash timeout was capped at 150 s");
				expect(content[1]!.text).toContain("timed out");
			} finally {
				await client.close();
				await bridge.close();
			}
		});
	});

	it("reports actionable schema errors and builds a compact parameter summary for lazy tools", async () => {
		const complexTools: Tool[] = [
			{
				name: "edit",
				description: "Edit a file",
				parameters: Type.Object({
					path: Type.String(),
					edits: Type.Array(Type.Object({ oldText: Type.String(), newText: Type.String() })),
				}),
			},
			{
				name: "explore",
				description: "Explore codebase",
				parameters: Type.Object({
					task: Type.String(),
					path: Type.Optional(Type.String()),
				}),
			},
			{
				name: "fetch_content",
				description: "Fetch web content",
				parameters: Type.Object({
					url: Type.Optional(Type.String()),
					mode: Type.Optional(Type.Union([Type.Literal("readable"), Type.Literal("raw")])),
					prompt: Type.Optional(Type.String()),
				}),
			},
		];
		const onCall = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
		const bridge = new PiMcpBridge({ tools: complexTools, onCall });
		const summary = bridge.toolParameterSummary();
		expect(summary).toContain("- pi_edit: {path: string, edits: {oldText: string, newText: string}[]}");
		expect(summary).toContain("- pi_explore: {task: string, path?: string}");
		expect(summary).toContain('- pi_fetch_content: {url?: string, mode?: "readable"|"raw", prompt?: string}');
		const bounded = bridge.toolParameterSummary(300);
		expect(bounded).toContain("pi_edit");
		expect(bounded).not.toContain("pi_fetch_content");
		expect(bounded).toContain("more tool");
		expect(Buffer.byteLength(bounded, "utf8")).toBeLessThanOrEqual(300);

		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
		const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
		const client = new Client({ name: "schema-err-test", version: "1" }, { capabilities: {} });
		const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), { requestInit: { headers } });
		try {
			await client.connect(transport as Parameters<typeof client.connect>[0]);
			const invalid = await client.callTool({
				name: "pi_edit",
				arguments: { path: "a.rs", oldText: "x", newText: "y" },
			});
			expect(invalid.isError).toBe(true);
			const text = (invalid.content as { type: string; text: string }[])[0]?.text ?? "";
			expect(text).toContain("edits");
			expect(text).toContain("{path: string, edits: {oldText: string, newText: string}[]}");
			expect(onCall).not.toHaveBeenCalled();
		} finally {
			await client.close();
			await bridge.close();
		}
	});

	it("keeps a pending tool alive past the client timeout with increasing progress", async () => {
		let releaseCall!: () => void;
		const bridge = new PiMcpBridge({
			tools,
			progressKeepaliveMs: 25,
			onCall: () =>
				new Promise((resolve) => {
					releaseCall = () => resolve({ content: [{ type: "text", text: "finished" }] });
				}),
		});
		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
		const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
		const client = new Client({ name: "progress-test", version: "1" }, { capabilities: {} });
		const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), {
			requestInit: { headers },
		});
		const progressEvents: Array<{ progress: number; message?: string }> = [];
		try {
			await client.connect(transport as Parameters<typeof client.connect>[0]);
			const pending = client.callTool(
				{ name: "pi_echo", arguments: { text: "slow" } },
				undefined,
				{
					timeout: 500,
					maxTotalTimeout: 5_000,
					resetTimeoutOnProgress: true,
					onprogress: (progress) => {
						progressEvents.push({
							progress: progress.progress,
							...(progress.message !== undefined ? { message: progress.message } : {}),
						});
					},
				},
			);
			pending.catch(() => undefined);
			await vi.waitFor(() => expect(progressEvents.length).toBeGreaterThanOrEqual(3));
			// Without resetTimeoutOnProgress or keepalives, this exceeds timeout: 500.
			await new Promise((resolve) => setTimeout(resolve, 650));
			expect(progressEvents.every((entry, index) => index === 0 || entry.progress > progressEvents[index - 1]!.progress)).toBe(true);
			releaseCall();
			const result = await pending;
			expect(result.content).toEqual([{ type: "text", text: "finished" }]);
			const countAtCompletion = progressEvents.length;
			await new Promise((resolve) => setTimeout(resolve, 75));
			expect(progressEvents).toHaveLength(countAtCompletion);
		} finally {
			releaseCall?.();
			await client.close();
			await bridge.close();
		}
	});
});

describe("Pi bash timeout bounds", () => {
	// The bridge copies Pi's largest accepted timeout; a Pi upgrade that lowers it must fail here.
	it("matches the largest timeout Pi's built-in bash accepts", async () => {
		const bash = createBashToolDefinition(os.tmpdir());
		const run = (timeout: number) => bash.execute("bounds", { command: "true", timeout }, undefined, undefined, undefined as never);
		await expect(run(PI_BASH_MAX_TIMEOUT_SECONDS)).resolves.toBeDefined();
		await expect(run(PI_BASH_MAX_TIMEOUT_SECONDS + 0.001)).rejects.toThrow(/Invalid timeout/u);
	});
});

describe("eager pi-bridge and lazy pi-ext split", () => {
	function makeTool(name: string, descriptionChars = 24, parameters = Type.Object({ value: Type.Optional(Type.String()) })): Tool {
		return { name, description: `${name} ${"d".repeat(descriptionChars)}`, parameters };
	}

	function projectedToolBytes(tool: Tool): number {
		const projected = projectToolSchema(tool.parameters);
		if ("reason" in projected) throw new Error(projected.reason);
		const raw = `pi_${tool.name}`.replace(/[^a-zA-Z0-9_-]/gu, "_");
		const mcpName = raw.length <= MAX_MCP_TOOL_NAME_LENGTH ? raw : raw.slice(0, MAX_MCP_TOOL_NAME_LENGTH - 9);
		return Buffer.byteLength(
			JSON.stringify({ name: mcpName, description: tool.description, inputSchema: projected.schema }),
			"utf8",
		);
	}

	function sizedTool(name: string, targetBytes: number): Tool {
		const padding = targetBytes - projectedToolBytes(makeTool(name, 0));
		if (padding < 0) throw new Error(`target size too small for ${name}`);
		return makeTool(name, padding);
	}

	function httpServer(servers: Awaited<ReturnType<PiMcpBridge["startAll"]>>, name: string) {
		const server = servers.find((candidate) => candidate.name === name);
		if (!server || !("url" in server)) throw new Error(`missing ${name} server`);
		return server;
	}

	async function connect(server: { url: string; headers: Array<{ name: string; value: string }> }, label: string) {
		const client = new Client({ name: label, version: "1" }, { capabilities: {} });
		const headers = Object.fromEntries(server.headers.map(({ name, value }) => [name, value]));
		await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }) as Parameters<typeof client.connect>[0]);
		return client;
	}

	async function expectClosed(url: string) {
		const parsed = new URL(url);
		await new Promise<void>((resolve, reject) => {
			const socket = net.createConnection({ host: parsed.hostname, port: Number(parsed.port) });
			socket.once("connect", () => {
				socket.destroy();
				reject(new Error(`listener still open on ${parsed.port}`));
			});
			socket.once("error", () => {
				socket.destroy();
				resolve();
			});
		});
	}

	const onCall = vi.fn(async (invocation: PiToolInvocation) => ({
		content: [{ type: "text" as const, text: `called:${invocation.name}` }],
	}));

	it("caps long projected names deterministically at 50 chars without changing shorter names", async () => {
		const longName = "mcp__very_long_server_name__very_long_tool_operation";
		const siblingA = `${longName}_alpha`;
		const siblingB = `${longName}_beta`;
		const exact = "x".repeat(MAX_MCP_TOOL_NAME_LENGTH - "pi_".length);
		const over = "y".repeat(MAX_MCP_TOOL_NAME_LENGTH - "pi_".length + 1);
		const originals = [longName, siblingA, siblingB, exact, over];
		const build = () => new PiMcpBridge({ tools: originals.map((name) => makeTool(name, 0)), onCall });
		const bridge = build();
		const again = build();
		expect(bridge.fingerprint).toBe(again.fingerprint);
		const servers = await bridge.startAll();
		expect(servers.map((server) => server.name)).toEqual(["pi-bridge"]);
		const client = await connect(httpServer(servers, "pi-bridge"), "long-name-test");
		try {
			const names = (await client.listTools()).tools.map((tool) => tool.name);
			expect(names).toHaveLength(5);
			const [projectedLong, projectedA, projectedB, projectedExact, projectedOver] = names as [string, string, string, string, string];
			expect(projectedExact).toBe(`pi_${exact}`);
			for (const projected of [projectedLong, projectedA, projectedB, projectedOver]) {
				expect(projected).toHaveLength(MAX_MCP_TOOL_NAME_LENGTH);
				expect(projected).toMatch(/_[0-9a-f]{8}$/u);
				expect(`mcp_pi-bridge_${projected}`).toHaveLength(64);
			}
			expect(projectedA).not.toBe(projectedB);
			expect(projectedA.slice(0, MAX_MCP_TOOL_NAME_LENGTH - 9)).toBe(projectedB.slice(0, MAX_MCP_TOOL_NAME_LENGTH - 9));
			for (const [index, original] of originals.entries()) {
				const result = await client.callTool({ name: names[index]!, arguments: {} });
				expect(result.content).toEqual([{ type: "text", text: `called:${original}` }]);
			}
			expect(onCall).toHaveBeenCalledTimes(5);
		} finally {
			await client.close();
			await bridge.close();
		}
	});

	it("keeps a small toolset on a single eager pi-bridge server without pi-ext", async () => {
		const bridge = new PiMcpBridge({ tools: [makeTool("read"), makeTool("custom_tool")], onCall });
		try {
			const servers = await bridge.startAll();
			expect(servers.map((server) => server.name)).toEqual(["pi-bridge"]);
			expect(new URL(httpServer(servers, "pi-bridge").url).pathname).toBe("/mcp");
			expect((await bridge.start())?.name).toBe("pi-bridge");
		} finally {
			await bridge.close();
		}
	});

	it("packs generic Pi priority tiers before third-party mcp tools", async () => {
		const tools: Tool[] = [
			sizedTool("mcp__docs__search", 2_000),
			sizedTool("custom_tool", 16_400),
			sizedTool("todo", 500),
			sizedTool("ask_user_question", 300),
			sizedTool("read", 30_000),
		];
		const bridge = new PiMcpBridge({ tools, onCall, isBuiltinTool: (name) => name === "read" });
		const servers = await bridge.startAll();
		expect(servers.map((server) => server.name)).toEqual(["pi-bridge", "pi-ext"]);
		const eagerClient = await connect(httpServer(servers, "pi-bridge"), "priority-eager");
		const extraClient = await connect(httpServer(servers, "pi-ext"), "priority-extra");
		try {
			expect((await eagerClient.listTools()).tools.map((tool) => tool.name)).toEqual([
				"pi_read", "pi_todo", "pi_ask_user_question", "pi_custom_tool",
			]);
			expect((await extraClient.listTools()).tools.map((tool) => tool.name)).toEqual(["pi_mcp__docs__search"]);
		} finally {
			await eagerClient.close();
			await extraClient.close();
			await bridge.close();
		}
	});

	it("uses isBuiltinTool to prioritize built-in Pi tools over extension tools", async () => {
		const bridge = new PiMcpBridge({
			tools: [sizedTool("custom_tool", 30_000), sizedTool("bash", 30_000)],
			onCall,
			isBuiltinTool: (name) => name === "bash",
		});
		const servers = await bridge.startAll();
		expect(servers.map((server) => server.name)).toEqual(["pi-bridge", "pi-ext"]);
		const eagerClient = await connect(httpServer(servers, "pi-bridge"), "builtin-eager");
		const extraClient = await connect(httpServer(servers, "pi-ext"), "builtin-extra");
		try {
			expect((await eagerClient.listTools()).tools.map((tool) => tool.name)).toEqual(["pi_bash"]);
			expect((await extraClient.listTools()).tools.map((tool) => tool.name)).toEqual(["pi_custom_tool"]);
		} finally {
			await eagerClient.close();
			await extraClient.close();
			await bridge.close();
		}
	});

	it("splits >48 KB tools onto lazy pi-ext over one HTTP server and rejects cross-route calls", async () => {
		const tools: Tool[] = [
			sizedTool("read", 2_000),
			sizedTool("todo", 1_000),
			sizedTool("custom_tool", 1_000),
			sizedTool("mcp__docs__search", 1_000),
			...Array.from({ length: 30 }, (_, index) => sizedTool(`mcp__example__heavy_${index}`, 2_000)),
		];
		const bridge = new PiMcpBridge({ tools, onCall });
		const servers = await bridge.startAll();
		expect(servers.map((server) => server.name)).toEqual(["pi-bridge", "pi-ext"]);
		const eagerServer = httpServer(servers, "pi-bridge");
		const extraServer = httpServer(servers, "pi-ext");
		expect(new URL(eagerServer.url).origin).toBe(new URL(extraServer.url).origin);
		expect(new URL(eagerServer.url).pathname).toBe("/mcp");
		expect(new URL(extraServer.url).pathname).toBe("/mcp-ext");
		const eagerClient = await connect(eagerServer, "split-eager");
		const extraClient = await connect(extraServer, "split-extra");
		try {
			const eagerCatalog = await eagerClient.listTools();
			const extraCatalog = await extraClient.listTools();
			const eagerNames = eagerCatalog.tools.map((tool) => tool.name);
			const extraNames = extraCatalog.tools.map((tool) => tool.name);
			expect(eagerNames).toContain("pi_read");
			expect(eagerNames).toContain("pi_todo");
			expect(eagerNames).toContain("pi_custom_tool");
			expect(extraNames.length).toBeGreaterThan(0);
			expect(new Set([...eagerNames, ...extraNames]).size).toBe(tools.length);
			expect(Buffer.byteLength(JSON.stringify(eagerCatalog), "utf8")).toBeLessThanOrEqual(EAGER_BRIDGE_BUDGET_BYTES);
			const eagerResult = await eagerClient.callTool({ name: "pi_read", arguments: {} });
			expect(eagerResult.content).toEqual([{ type: "text", text: "called:read" }]);
			const extraResult = await extraClient.callTool({ name: extraNames[0]!, arguments: {} });
			expect((extraResult.content as { text?: string }[])[0]?.text).toMatch(/^called:mcp__example__heavy_/u);
			expect(await eagerClient.callTool({ name: extraNames[0]!, arguments: {} })).toMatchObject({
				isError: true,
				content: [{ text: expect.stringContaining("Unknown or inactive Pi tool") }],
			});
			expect(await extraClient.callTool({ name: "pi_read", arguments: {} })).toMatchObject({
				isError: true,
				content: [{ text: expect.stringContaining("Unknown or inactive Pi tool") }],
			});
		} finally {
			await eagerClient.close();
			await extraClient.close();
			await bridge.close();
		}
	});

	it("keeps exactly 48 KB eager and moves a single high-priority tool one byte over to pi-ext", async () => {
		const exact = sizedTool("read", EAGER_BRIDGE_BUDGET_BYTES);
		expect(projectedToolBytes(exact)).toBe(EAGER_BRIDGE_BUDGET_BYTES);
		const atBudget = new PiMcpBridge({ tools: [exact], onCall, isBuiltinTool: (name) => name === "read" });
		try {
			const servers = await atBudget.startAll();
			expect(servers.map((server) => server.name)).toEqual(["pi-bridge"]);
		} finally {
			await atBudget.close();
		}
		const over = sizedTool("read", EAGER_BRIDGE_BUDGET_BYTES + 1);
		expect(projectedToolBytes(over)).toBe(EAGER_BRIDGE_BUDGET_BYTES + 1);
		const overBudget = new PiMcpBridge({ tools: [over], onCall, isBuiltinTool: (name) => name === "read" });
		const servers = await overBudget.startAll();
		expect(servers.map((server) => server.name)).toEqual(["pi-bridge", "pi-ext"]);
		const eagerClient = await connect(httpServer(servers, "pi-bridge"), "boundary-eager");
		const extraClient = await connect(httpServer(servers, "pi-ext"), "boundary-extra");
		try {
			expect((await eagerClient.listTools()).tools).toEqual([]);
			expect((await extraClient.listTools()).tools.map((tool) => tool.name)).toEqual(["pi_read"]);
			const result = await extraClient.callTool({ name: "pi_read", arguments: {} });
			expect(result.content).toEqual([{ type: "text", text: "called:read" }]);
		} finally {
			await eagerClient.close();
			await extraClient.close();
			await overBudget.close();
		}
	});

	it("reports pi-bridge and pi-ext ownership in toolParameterSummary with bounded output", () => {
		const bridge = new PiMcpBridge({
			tools: [
				sizedTool("read", 1_000),
				sizedTool("custom_tool", 48_000),
				sizedTool("mcp__docs__search", 2_000),
				sizedTool("mcp__metrics__query", 1_000),
			],
			onCall,
		});
		const summary = bridge.toolParameterSummary();
		expect(summary).toContain("For lazy-loaded tools on MCP servers `pi-bridge` and `pi-ext`");
		const bridgeSection = summary.slice(summary.indexOf("## pi-bridge"), summary.indexOf("## pi-ext"));
		expect(bridgeSection).toContain("- pi_read:");
		expect(bridgeSection).toContain("- pi_custom_tool:");
		expect(bridgeSection).not.toContain("pi_mcp__");
		const extraSection = summary.slice(summary.indexOf("## pi-ext"));
		expect(extraSection).toContain("- pi_mcp__docs__search:");
		expect(extraSection).toContain("- pi_mcp__metrics__query:");
		expect(extraSection).not.toContain("- pi_read:");
		const fullBytes = Buffer.byteLength(summary, "utf8");
		const budget = fullBytes - 10;
		const constrained = bridge.toolParameterSummary(budget);
		expect(Buffer.byteLength(constrained, "utf8")).toBeLessThanOrEqual(budget);
		expect(constrained).toContain("- pi_read:");
		expect(constrained).not.toContain("- pi_mcp__metrics__query:");
		expect(constrained).toContain("inspect mcp/pi-ext/*.json");
		expect(constrained).not.toContain("inspect mcp/pi-bridge/*.json / mcp/pi-ext/*.json");
		const legacy = new PiMcpBridge({ tools: [makeTool("read"), makeTool("echo")], onCall });
		expect(legacy.toolParameterSummary()).toContain("For lazy-loaded tools on MCP server `pi-bridge`");
		expect(legacy.toolParameterSummary()).not.toContain("pi-ext");
	});

	it("closes both MCP routes on teardown and is idempotent", async () => {
		const tools = [
			sizedTool("read", 2_000),
			...Array.from({ length: 25 }, (_, index) => sizedTool(`mcp__example__heavy_${index}`, 2_000)),
		];
		const bridge = new PiMcpBridge({ tools, onCall });
		const servers = await bridge.startAll();
		expect(servers.map((server) => server.name)).toEqual(["pi-bridge", "pi-ext"]);
		const eagerUrl = httpServer(servers, "pi-bridge").url;
		const extraUrl = httpServer(servers, "pi-ext").url;
		const client = await connect(httpServer(servers, "pi-bridge"), "teardown-test");
		try {
			expect((await client.listTools()).tools.length).toBeGreaterThan(0);
		} finally {
			await client.close();
		}
		await bridge.close();
		await bridge.close();
		await expectClosed(eagerUrl);
		await expectClosed(extraUrl);
	});

	it("resets bridge state and closes any listener when server startup fails", async () => {
		const bridge = new PiMcpBridge({ tools: [sizedTool("read", 2_000), sizedTool("mcp__docs__search", 2_000)], onCall });
		const listenSpy = vi.spyOn(net.Server.prototype, "listen").mockImplementationOnce(function (this: net.Server) {
			queueMicrotask(() => this.emit("error", new Error("bind failed")));
			return this;
		} as unknown as typeof net.Server.prototype.listen);
		try {
			await expect(bridge.startAll()).rejects.toThrow("bind failed");
		} finally {
			listenSpy.mockRestore();
		}
		expect((bridge as unknown as { server?: unknown }).server).toBeUndefined();
		expect((bridge as unknown as { url?: unknown }).url).toBeUndefined();
		const servers = await bridge.startAll();
		expect(servers.map((server) => server.name)).toEqual(["pi-bridge"]);
		await bridge.close();
	});

	it("cleans up the started listener when building the lazy server descriptor fails", async () => {
		const tools = [sizedTool("read", 2_000), sizedTool("mcp__example__heavy", 50_000)];
		const bridge = new PiMcpBridge({ tools, onCall });
		let startedPort: number | undefined;
		const descriptorSpy = vi.spyOn(
			PiMcpBridge.prototype as unknown as { extraDescriptor: () => unknown },
			"extraDescriptor",
		).mockImplementation(() => {
			const server = (bridge as unknown as { server?: { address: () => unknown } }).server;
			const address = server?.address();
			if (address && typeof address === "object" && "port" in address) startedPort = (address as { port: number }).port;
			throw new Error("extra descriptor failed");
		});
		try {
			await expect(bridge.startAll()).rejects.toThrow("extra descriptor failed");
		} finally {
			descriptorSpy.mockRestore();
		}
		expect((bridge as unknown as { server?: unknown }).server).toBeUndefined();
		expect(startedPort).toBeDefined();
		await expectClosed(`http://127.0.0.1:${startedPort}/mcp`);
		const servers = await bridge.startAll();
		expect(servers.map((server) => server.name)).toEqual(["pi-bridge", "pi-ext"]);
		await bridge.close();
	});
});
