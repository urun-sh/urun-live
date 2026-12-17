/**
 * The uRun API key, the one thing a fresh install cannot start without. The extension reads it from
 * `URUN_API_KEY`, else the key file `/urun-live key` writes. A caller who has neither is asked in
 * the app's own window (src/pages.ts); that key is checked here, kept in the Keychain
 * (src/keychain.ts) and handed to the extension through `URUN_API_KEY`, never written to a file.
 *
 * Plain Node, no Electron, so it runs under `node --test`.
 */
import * as path from "node:path";

import { DEFAULT_BASE_URL, KEY_FILE_NAME, normalizeBaseUrl, readKeyFile } from "../../src/config.ts";
import { defaultAgentDir } from "./omp.ts";

/** The key file the omp this app starts reads, as the extension resolves it (src/config.ts `keyFilePath`). */
export function keyFileFor(env: NodeJS.ProcessEnv): string {
	return env.URUN_LIVE_KEY_FILE?.trim() || path.join(defaultAgentDir(env), KEY_FILE_NAME);
}

/** Whether a call could authenticate: a key in the environment or in the key file. */
export function hasApiKey(env: NodeJS.ProcessEnv): boolean {
	if (env.URUN_API_KEY?.trim()) return true;
	try {
		return Boolean(readKeyFile(keyFileFor(env)).apiKey);
	} catch {
		return false;
	}
}

/** What the caller pasted, trimmed; undefined when it is empty or has whitespace inside (the extension's own rule). */
export function cleanApiKey(text: string): string | undefined {
	const key = text.trim();
	return key && !/\s/.test(key) ? key : undefined;
}

export type KeyCheck = "ok" | "rejected" | "unreachable";

/** The origin the key is for: `URUN_BASE_URL`, else the key file's, else uRun's (src/config.ts `resolveCredentials`). */
export function baseUrlFor(env: NodeJS.ProcessEnv): string {
	let fromFile: string | undefined;
	try {
		fromFile = readKeyFile(keyFileFor(env)).baseUrl;
	} catch {
		// Unreadable: the default applies.
	}
	return normalizeBaseUrl(env.URUN_BASE_URL?.trim() || fromFile || DEFAULT_BASE_URL);
}

/**
 * One call to uRun with the key, as the extension's own check does (`GET /v1/models`): a 401 or 403
 * says it was refused; no answer says nothing about the key. The key goes in the header only.
 */
export async function checkApiKey(env: NodeJS.ProcessEnv, apiKey: string, timeoutMs = 8000): Promise<KeyCheck> {
	try {
		const response = await fetch(`${baseUrlFor(env)}/v1/models`, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(timeoutMs) });
		return response.status === 401 || response.status === 403 ? "rejected" : "ok";
	} catch {
		return "unreachable";
	}
}
