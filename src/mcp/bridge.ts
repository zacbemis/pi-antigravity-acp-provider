import type { McpServer as AcpMcpServer } from "@agentclientprotocol/sdk/unstable";
import type { Tool } from "@earendil-works/pi-ai";
import {
	CallToolRequestSchema,
	ListToolsRequestSchema,
	type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Value } from "typebox/value";

import { AntigravityAcpError } from "../acp/errors.js";
import { PACKAGE_VERSION, PERMISSION_TOOL_NAME, QUESTION_TOOL_NAME } from "../constants.js";
import { projectToolSchema } from "./schema.js";

const BODY_LIMIT = 1024 * 1024;
const DEFAULT_PROGRESS_KEEPALIVE_MS = 15_000;
const MAX_VALIDATION_ERRORS = 6;
const MAX_EXPECTED_SCHEMA_CHARS = 1_500;
const DEFAULT_TOOL_SUMMARY_MAX_BYTES = 8_192;
// Antigravity's MCP client ends every tool call after 180 s ("MCP tool call to server ... timed out
// after 3m0s"), and ACP offers no way to raise it. A longer or omitted bash `timeout` only loses
// the output and strands the Pi turn, so the bridge caps it to leave room for returning the result.
// Progress keepalives are not known to reset that deadline.
export const BASH_TIMEOUT_CAP_SECONDS = 150;
// Pi's built-in bash takes seconds and rejects a timeout whose milliseconds exceed setTimeout's limit.
export const PI_BASH_MAX_TIMEOUT_SECONDS = 2_147_483_647 / 1000;
/** Eager pi-bridge stays well below agy's ~64 KB eager MCP schema budget. */
export const EAGER_BRIDGE_BUDGET_BYTES = 48 * 1024;
/** agy rejects mcp_<server>_<tool> names longer than 64 chars; 14-char prefix leaves 50. */
export const MAX_MCP_TOOL_NAME_LENGTH = 50;

interface BridgeTool {
	mcpName: string;
	piName: string;
	description: string;
	inputSchema: Record<string, unknown>;
	originalSchema: Tool["parameters"];
}

type BridgeToolListing = {
	tools: Array<{
		name: string;
		description: string;
		inputSchema: { type: "object"; properties?: Record<string, object> };
	}>;
};

export interface PiToolInvocation {
	id: string;
	name: string;
	arguments: Record<string, unknown>;
}

export interface PiMcpBridgeOptions {
	tools: readonly Tool[];
	onCall: (invocation: PiToolInvocation) => Promise<CallToolResult>;
	progressKeepaliveMs?: number;
	/** Whether Pi's own implementation backs this tool name. Only Pi's built-in bash gets the timeout cap. */
	isBuiltinTool?: (name: string) => boolean;
}

export interface ToolOmission {
	name: string;
	reason: string;
}

export function piToolFingerprint(tools: readonly Tool[]): string {
	const omissions: ToolOmission[] = [];
	const projected = projectTools(tools, omissions);
	return projectionFingerprint(projected, omissions);
}

function projectionFingerprint(tools: BridgeTool[], omissions: ToolOmission[]): string {
	return JSON.stringify([tools.map((tool) => [tool.mcpName, tool.description, tool.inputSchema]), omissions]);
}

export function planToolProjection(tools: readonly Tool[]): ToolOmission[] {
	const omissions: ToolOmission[] = [];
	projectTools(tools, omissions);
	return omissions;
}

export class PiMcpBridge {
	readonly fingerprint: string;
	readonly omissions: ToolOmission[] = [];
	private readonly token = crypto.randomUUID().replaceAll("-", "");
	private readonly expectedBearer: Buffer;
	private readonly tools: BridgeTool[];
	private readonly eagerTools: BridgeTool[];
	private readonly extraTools: BridgeTool[];
	private readonly eagerByName: Map<string, BridgeTool>;
	private readonly extraByName: Map<string, BridgeTool>;
	private readonly eagerListing: BridgeToolListing;
	private readonly extraListing: BridgeToolListing;
	private server: ReturnType<typeof createServer> | undefined;
	private url: string | undefined;
	private extraUrl: string | undefined;

	constructor(private readonly options: PiMcpBridgeOptions) {
		this.expectedBearer = Buffer.from(`Bearer ${this.token}`);
		this.tools = projectTools(options.tools, this.omissions);
		const { eager, extra } = partitionTools(this.tools, options.isBuiltinTool);
		this.eagerTools = eager;
		this.extraTools = extra;
		this.eagerByName = new Map(this.eagerTools.map((tool) => [tool.mcpName, tool]));
		this.extraByName = new Map(this.extraTools.map((tool) => [tool.mcpName, tool]));
		this.eagerListing = listingFor(this.eagerTools);
		this.extraListing = listingFor(this.extraTools);
		this.fingerprint = projectionFingerprint(this.tools, this.omissions);
	}

	get empty(): boolean {
		return this.tools.length === 0;
	}

	/** Compact parameter reference for lazy-loaded MCP tools so models do not guess schemas blind. */
	toolParameterSummary(maxBytes = DEFAULT_TOOL_SUMMARY_MAX_BYTES): string {
		if (this.tools.length === 0) return "";
		if (this.extraTools.length > 0) return this.splitToolParameterSummary(maxBytes);
		const header =
			"# Pi bridged MCP tool parameters\n\nFor lazy-loaded tools on MCP server `pi-bridge`, pass these exact `Arguments` shapes to `call_mcp_tool`:";
		const lines = [header];
		let bytes = Buffer.byteLength(header, "utf8");
		for (let index = 0; index < this.tools.length; index++) {
			const tool = this.tools[index]!;
			const line = `- ${tool.mcpName}: ${formatCompactSchema(tool.inputSchema)}`;
			const remainingAfter = this.tools.length - index - 1;
			const nextTrailer = remainingAfter > 0
				? `\n- ... (+${remainingAfter} more ${remainingAfter === 1 ? "tool" : "tools"}; inspect mcp/pi-bridge/*.json)`
				: "";
			const lineBytes = Buffer.byteLength(line, "utf8") + 1;
			if (bytes + lineBytes + Buffer.byteLength(nextTrailer, "utf8") > maxBytes) {
				if (lines.length === 1) return "";
				const omitted = this.tools.length - index;
				lines.push(`- ... (+${omitted} more ${omitted === 1 ? "tool" : "tools"}; inspect mcp/pi-bridge/*.json)`);
				break;
			}
			lines.push(line);
			bytes += lineBytes;
		}
		return lines.join("\n");
	}

	private splitToolParameterSummary(maxBytes: number): string {
		const groups = [
			{ server: "pi-bridge", path: "mcp/pi-bridge/*.json", tools: this.eagerTools },
			{ server: "pi-ext", path: "mcp/pi-ext/*.json", tools: this.extraTools },
		].filter((group) => group.tools.length > 0);
		const servers = groups.map((group) => `\`${group.server}\``).join(" and ");
		const header =
			`# Pi bridged MCP tool parameters\n\nFor lazy-loaded tools on MCP server${groups.length === 1 ? "" : "s"} ${servers}, pass these exact \`Arguments\` shapes to \`call_mcp_tool\`:`;
		const entries = groups.flatMap((group) => group.tools.map((tool, index) => ({
			tool,
			heading: index === 0 ? `## ${group.server}` : undefined,
			path: group.path,
		})));
		const lines = [header];
		let bytes = Buffer.byteLength(header, "utf8");
		let listed = 0;
		let truncatedAt: number | undefined;
		for (let index = 0; index < entries.length; index++) {
			const entry = entries[index]!;
			const toolLine = `- ${entry.tool.mcpName}: ${formatCompactSchema(entry.tool.inputSchema)}`;
			const addition = `${entry.heading !== undefined ? `${entry.heading}\n` : ""}${toolLine}`;
			const additionBytes = Buffer.byteLength(addition, "utf8") + 1;
			const remainingAfter = entries.length - index - 1;
			const nextTrailer = remainingAfter > 0
				? `\n${summaryTrailer(entries.slice(index + 1), remainingAfter)}`
				: "";
			if (bytes + additionBytes + Buffer.byteLength(nextTrailer, "utf8") > maxBytes) {
				if (listed === 0) return "";
				truncatedAt = index;
				break;
			}
			if (entry.heading !== undefined) lines.push(entry.heading);
			lines.push(toolLine);
			bytes += additionBytes;
			listed++;
		}
		if (truncatedAt !== undefined) {
			const omitted = entries.length - truncatedAt;
			lines.push(summaryTrailer(entries.slice(truncatedAt), omitted));
		}
		return lines.join("\n");
	}

	/** Starts the loopback server and returns both descriptors: eager pi-bridge plus lazy pi-ext when it has tools. */
	async startAll(): Promise<AcpMcpServer[]> {
		if (this.empty) return [];
		try {
			if (!this.server || !this.url || !this.extraUrl) {
				if (!this.server) {
					this.server = createServer((request, response) => {
						void this.handle(request, response).catch(() => {
							if (!response.headersSent) response.writeHead(500, { "content-type": "application/json" });
							response.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "MCP bridge error" } }));
						});
					});
					this.server.maxConnections = 64;
					await new Promise<void>((resolve, reject) => {
						this.server?.once("error", reject);
						this.server?.listen(0, "127.0.0.1", resolve);
					});
				}
				const address = this.server.address();
				if (!address || typeof address === "string") throw new AntigravityAcpError("spawn", "MCP bridge failed to bind");
				const base = `http://127.0.0.1:${address.port}`;
				this.url = `${base}/mcp`;
				this.extraUrl = `${base}/mcp-ext`;
			}
			const servers: AcpMcpServer[] = [this.descriptor()];
			if (this.extraTools.length > 0) servers.push(this.extraDescriptor());
			return servers;
		} catch (error) {
			await this.close().catch(() => undefined);
			throw error;
		}
	}

	/** Primary eager pi-bridge descriptor; backward-compatible for callers that only need the eager server. */
	async start(): Promise<AcpMcpServer | undefined> {
		const servers = await this.startAll();
		return servers[0];
	}

	async close(): Promise<void> {
		const server = this.server;
		this.server = undefined;
		this.url = undefined;
		this.extraUrl = undefined;
		if (!server) return;
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
			server.closeAllConnections?.();
		});
	}

	private descriptor(): AcpMcpServer {
		if (!this.url) throw new AntigravityAcpError("spawn", "MCP bridge is not listening");
		return {
			type: "http",
			name: "pi-bridge",
			url: this.url,
			headers: [{ name: "Authorization", value: `Bearer ${this.token}` }],
		};
	}

	private extraDescriptor(): AcpMcpServer {
		if (!this.extraUrl) throw new AntigravityAcpError("spawn", "MCP bridge is not listening");
		return {
			type: "http",
			name: "pi-ext",
			url: this.extraUrl,
			headers: [{ name: "Authorization", value: `Bearer ${this.token}` }],
		};
	}

	private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const route = request.url === "/mcp" ? "eager" : request.url === "/mcp-ext" ? "extra" : undefined;
		if (!route || request.method !== "POST") {
			response.writeHead(405).end();
			return;
		}
		if (!validBearerToken(request.headers.authorization, this.expectedBearer)) {
			response.writeHead(401).end();
			return;
		}
		const body = await readJson(request);
		const byName = route === "eager" ? this.eagerByName : this.extraByName;
		const listing = route === "eager" ? this.eagerListing : this.extraListing;
		const protocol = new Server(
			{ name: "pi-antigravity-acp-tools", version: PACKAGE_VERSION },
			{ capabilities: { tools: {} } },
		);
		protocol.setRequestHandler(ListToolsRequestSchema, () => listing);
		protocol.setRequestHandler(CallToolRequestSchema, async (call, extra) => {
			const tool = byName.get(call.params.name);
			if (!tool) return toolError("Unknown or inactive Pi tool");
			const args = call.params.arguments ?? {};
			try {
				if (!Value.Check(tool.originalSchema, args)) {
					return toolError(formatSchemaValidationError(tool, args));
				}
			} catch {
				return toolError("The original Pi tool schema could not validate these arguments");
			}
			const progressToken = extra._meta?.progressToken;
			let keepalive: ReturnType<typeof setInterval> | undefined;
			const stopKeepalive = () => {
				if (!keepalive) return;
				clearInterval(keepalive);
				keepalive = undefined;
			};
			if (typeof progressToken === "string" || typeof progressToken === "number") {
				// Count wait intervals, not a percentage of tool completion. MCP requires
				// strictly increasing progress even when the total is unknown.
				let progress = 0;
				const sendProgress = () => {
					if (extra.signal.aborted) {
						stopKeepalive();
						return;
					}
					void extra.sendNotification({
						method: "notifications/progress",
						params: {
							progressToken,
							progress: progress++,
							message: "Waiting for Pi tool execution",
						},
					}).catch(() => undefined);
				};
				sendProgress();
				const intervalMs = Math.max(10, this.options.progressKeepaliveMs ?? DEFAULT_PROGRESS_KEEPALIVE_MS);
				keepalive = setInterval(sendProgress, intervalMs);
				keepalive.unref?.();
				extra.signal.addEventListener("abort", stopKeepalive, { once: true });
			}
			try {
				// Values Pi's bash rejects pass through unchanged, so Pi still rejects them.
				// Omitted or >150 s timeouts on Pi's built-in bash are capped at 150 s so Pi finishes
				// before Antigravity's 180 s MCP deadline strands the turn.
				const isBuiltinBash = tool.piName === "bash" && this.options.isBuiltinTool?.("bash") === true;
				const requested = isBuiltinBash ? args.timeout : undefined;
				const omittedTimeout = isBuiltinBash && requested === undefined;
				const oversizedTimeout = isBuiltinBash && typeof requested === "number" &&
					requested > BASH_TIMEOUT_CAP_SECONDS && requested <= PI_BASH_MAX_TIMEOUT_SECONDS;
				if (!omittedTimeout && !oversizedTimeout) {
					return await this.options.onCall({ id: crypto.randomUUID(), name: tool.piName, arguments: args });
				}
				const result = await this.options.onCall({
					id: crypto.randomUUID(),
					name: tool.piName,
					arguments: { ...args, timeout: BASH_TIMEOUT_CAP_SECONDS },
				});
				if (oversizedTimeout) {
					const note = `Bridge note: timeout ${requested} s lowered to ${BASH_TIMEOUT_CAP_SECONDS} s, because Antigravity ends a tool call after 180 s. Run longer work in the background with a log file and read it back.`;
					return { ...result, content: [{ type: "text", text: note }, ...result.content] };
				}
				if (result.isError && resultTimedOut(result)) {
					const note = `Bridge note: default bash timeout was capped at ${BASH_TIMEOUT_CAP_SECONDS} s, because Antigravity ends a tool call after 180 s. Run longer work in the background with a log file and read it back.`;
					return { ...result, content: [{ type: "text", text: note }, ...result.content] };
				}
				return result;
			} finally {
				extra.signal.removeEventListener("abort", stopKeepalive);
				stopKeepalive();
			}
		});
		const transport = new StreamableHTTPServerTransport(
			{ sessionIdGenerator: undefined } as unknown as ConstructorParameters<
				typeof StreamableHTTPServerTransport
			>[0],
		);
		try {
			await protocol.connect(transport as Parameters<typeof protocol.connect>[0]);
			await transport.handleRequest(request, response, body);
		} finally {
			await transport.close();
			await protocol.close();
		}
	}
}

function projectTools(tools: readonly Tool[], omissions: ToolOmission[]): BridgeTool[] {
	const output: BridgeTool[] = [];
	const names = new Set<string>();
	for (const tool of tools) {
		if (tool.name === PERMISSION_TOOL_NAME || tool.name === QUESTION_TOOL_NAME) continue;
		const raw = `pi_${tool.name}`.replace(/[^a-zA-Z0-9_-]/gu, "_");
		const mcpName = raw.length <= MAX_MCP_TOOL_NAME_LENGTH
			? raw
			: `${raw.slice(0, MAX_MCP_TOOL_NAME_LENGTH - 9)}_${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
		if (!mcpName || names.has(mcpName)) {
			omissions.push({ name: tool.name, reason: "duplicate or invalid projected name" });
			continue;
		}
		const projected = projectToolSchema(tool.parameters);
		if ("reason" in projected) {
			omissions.push({ name: tool.name, reason: `schema omitted (${projected.reason})` });
			continue;
		}
		const inputSchema = projected.schema;
		names.add(mcpName);
		output.push({
			mcpName,
			piName: tool.name,
			description: tool.description,
			inputSchema,
			originalSchema: tool.parameters,
		});
	}
	return output;
}

function listingFor(tools: BridgeTool[]): BridgeToolListing {
	return {
		tools: tools.map((tool) => ({
			name: tool.mcpName,
			description: tool.description,
			inputSchema: tool.inputSchema as { type: "object"; properties?: Record<string, object> },
		})),
	};
}

function projectedToolBytes(tool: BridgeTool): number {
	return Buffer.byteLength(
		JSON.stringify({ name: tool.mcpName, description: tool.description, inputSchema: tool.inputSchema }),
		"utf8",
	);
}

function summaryTrailer(entries: Array<{ path: string }>, omitted: number): string {
	const paths = [...new Set(entries.map((entry) => entry.path))];
	return `- ... (+${omitted} more ${omitted === 1 ? "tool" : "tools"}; inspect ${paths.join(" / ")})`;
}

function toolPriority(piName: string, isBuiltinTool?: (name: string) => boolean): number {
	if (isBuiltinTool?.(piName) === true) return 0;
	if (piName === "todo" || piName.startsWith("ask_user_")) return 1;
	if (!piName.startsWith("mcp__")) return 2;
	return 3;
}

function packTools(
	tools: BridgeTool[],
	budget: number,
	isBuiltinTool?: (name: string) => boolean,
): { eager: BridgeTool[]; selected: Set<BridgeTool>; overflow: BridgeTool[] } {
	const total = tools.reduce((sum, tool) => sum + projectedToolBytes(tool), 0);
	if (total <= budget) {
		return { eager: tools, selected: new Set(tools), overflow: [] };
	}
	const ordered = tools
		.map((tool, index) => ({ tool, index }))
		.sort((left, right) => {
			const priority = toolPriority(left.tool.piName, isBuiltinTool) - toolPriority(right.tool.piName, isBuiltinTool);
			return priority !== 0 ? priority : left.index - right.index;
		})
		.map(({ tool }) => tool);
	let used = 0;
	const eager: BridgeTool[] = [];
	const overflow: BridgeTool[] = [];
	for (const tool of ordered) {
		const size = projectedToolBytes(tool);
		if (used + size <= budget) {
			eager.push(tool);
			used += size;
		} else {
			overflow.push(tool);
		}
	}
	return { eager, selected: new Set(eager), overflow };
}

function partitionTools(
	tools: BridgeTool[],
	isBuiltinTool?: (name: string) => boolean,
): { eager: BridgeTool[]; extra: BridgeTool[] } {
	const packed = packTools(tools, EAGER_BRIDGE_BUDGET_BYTES, isBuiltinTool);
	return {
		eager: packed.eager,
		extra: tools.filter((tool) => !packed.selected.has(tool)),
	};
}

async function readJson(request: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
		size += bytes.length;
		if (size > BODY_LIMIT) throw new AntigravityAcpError("invalid_input", "MCP request body is too large");
		chunks.push(bytes);
	}
	const text = chunks.length === 1 ? chunks[0]!.toString("utf8") : Buffer.concat(chunks).toString("utf8");
	return JSON.parse(text);
}

function validBearerToken(header: string | undefined, expected: Buffer): boolean {
	const actual = Buffer.from(header ?? "");
	return actual.byteLength === expected.byteLength && timingSafeEqual(actual, expected);
}

function toolError(text: string): CallToolResult {
	return { content: [{ type: "text", text }], isError: true };
}

function resultTimedOut(result: CallToolResult): boolean {
	return result.content.some(
		(block) => block.type === "text" && /timed out/iu.test(block.text),
	);
}

function formatSchemaValidationError(tool: BridgeTool, args: unknown): string {
	const issues: string[] = [];
	const seen = new Set<string>();
	try {
		for (const error of Value.Errors(tool.originalSchema, args)) {
			const location = error.instancePath || "/";
			const detail = `${location}: ${error.message}`;
			if (seen.has(detail)) continue;
			seen.add(detail);
			issues.push(detail);
			if (issues.length >= MAX_VALIDATION_ERRORS) break;
		}
	} catch {
		// Fall back to the expected parameter summary below if error iteration fails.
	}
	let expected = formatCompactSchema(tool.inputSchema);
	if (expected.length > MAX_EXPECTED_SCHEMA_CHARS) {
		expected = `${expected.slice(0, MAX_EXPECTED_SCHEMA_CHARS - 3)}...`;
	}
	const details = issues.length > 0 ? ` (${issues.join("; ")})` : "";
	return `Arguments failed the original Pi tool schema for ${tool.mcpName}${details}. Expected arguments: ${expected}`;
}

export function formatCompactSchema(schema: unknown, depth = 0): string {
	if (depth > 4) return "...";
	if (!schema || typeof schema !== "object") return "unknown";
	const node = schema as Record<string, unknown>;
	if (node.const !== undefined) return JSON.stringify(node.const);
	if (Array.isArray(node.enum) && node.enum.length > 0) {
		return node.enum.map((value) => JSON.stringify(value)).join("|");
	}
	if (Array.isArray(node.anyOf) && node.anyOf.length > 0) {
		return node.anyOf.map((item) => formatCompactSchema(item, depth + 1)).join("|");
	}
	if (Array.isArray(node.oneOf) && node.oneOf.length > 0) {
		return node.oneOf.map((item) => formatCompactSchema(item, depth + 1)).join("|");
	}
	if (Array.isArray(node.allOf) && node.allOf.length > 0) {
		return node.allOf.map((item) => formatCompactSchema(item, depth + 1)).join("&");
	}
	if (node.type === "array") {
		const inner = node.items ? formatCompactSchema(node.items, depth + 1) : "unknown";
		return inner.includes("|") || inner.includes("&") ? `(${inner})[]` : `${inner}[]`;
	}
	if (node.type === "object" && node.properties && typeof node.properties === "object") {
		const required = new Set(
			Array.isArray(node.required) ? node.required.filter((key): key is string => typeof key === "string") : [],
		);
		const entries = Object.entries(node.properties as Record<string, unknown>).map(
			([key, value]) => `${key}${required.has(key) ? "" : "?"}: ${formatCompactSchema(value, depth + 1)}`,
		);
		return `{${entries.join(", ")}}`;
	}
	if (Array.isArray(node.type)) return node.type.join("|");
	return typeof node.type === "string" ? node.type : "unknown";
}
