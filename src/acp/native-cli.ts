import fs from "node:fs";
import path from "node:path";
import { AntigravityAcpError } from "./errors.js";

export function resolveNativeAgy(pathSetting: string): { command: string; args: string[] } {
	const command = pathSetting.trim();
	if (path.isAbsolute(command)) {
		try {
			fs.accessSync(command, fs.constants.X_OK);
			if (fs.statSync(command).isFile()) return { command, args: ["acp"] };
		} catch {
			// Report the explicit CLI configuration error instead of selecting another runtime.
		}
	}
	throw new AntigravityAcpError(
		"spawn",
		"AGY_ACP_CLI must be the absolute path to an executable agy CLI. Unset it to use the standalone ACP server.",
	);
}

export const NATIVE_PROVIDER_ID = "antigravity-acp-cli";
export const NATIVE_AUTH_GUIDANCE = "Native agy ACP uses the CLI's own authentication. Sign in or switch accounts in agy, then restart Pi.";
