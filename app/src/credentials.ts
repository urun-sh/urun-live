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
import { chatModels } from "../urun-models/index.ts";
import { defaultAgentDir } from "./omp.ts";

/** The key file the omp this app starts reads, as the extension resolves it (src/config.ts `keyFilePath`). */
export function keyFileFor(env: NodeJS.ProcessEnv): string {
	return env.URUN_LIVE_KEY_FILE?.trim() || path.join(defaultAgentDir(env), KEY_FILE_NAME);
}

/** The key a call would authenticate with: `URUN_API_KEY`, else the key file's; undefined when there is none. */
export function findApiKey(env: NodeJS.ProcessEnv): string | undefined {
	const fromEnv = env.URUN_API_KEY?.trim();
	if (fromEnv) return fromEnv;
	try {
		return readKeyFile(keyFileFor(env)).apiKey || undefined;
	} catch {
		return undefined;
	}
}

/** What the caller pasted, trimmed; undefined when it is empty or has whitespace inside (the extension's own rule). */
export function cleanApiKey(text: string): string | undefined {
	const key = text.trim();
	return key && !/\s/.test(key) ? key : undefined;
}

/** The API key in what the caller copied, when it is one and nothing else. */
export function copiedApiKey(text: string): string | undefined {
	return /^urun_sk_[\w-]{20,}$/.exec(text.trim())?.[0];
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

/** The key, and on the Mac the app's name and version (main.ts sets URUN_LIVE_CLIENT), which the extension sends too. */
function headers(env: NodeJS.ProcessEnv, apiKey: string): Record<string, string> {
	return { Authorization: `Bearer ${apiKey}`, ...(env.URUN_LIVE_CLIENT ? { "x-urun-client": env.URUN_LIVE_CLIENT } : {}) };
}

/**
 * One call to uRun with the key, as the extension's own check does (`GET /v1/models`): a 401 or 403
 * says it was refused; no answer says nothing about the key. The key goes in the header only.
 */
export async function checkApiKey(env: NodeJS.ProcessEnv, apiKey: string, timeoutMs = 8000): Promise<KeyCheck> {
	try {
		const response = await fetch(`${baseUrlFor(env)}/v1/models`, { headers: headers(env, apiKey), signal: AbortSignal.timeout(timeoutMs) });
		return response.status === 401 || response.status === 403 ? "rejected" : "ok";
	} catch {
		return "unreachable";
	}
}

/**
 * The model the agent runs on, as omp names it (`urun/<id>`): `URUN_LIVE_MODEL` if the caller set
 * one, else the first text model the key's listing offers (ready ones first). Undefined when uRun
 * does not answer: omp then picks for itself.
 */
export async function chooseModel(env: NodeJS.ProcessEnv, apiKey: string, timeoutMs = 4000): Promise<string | undefined> {
	const chosen = env.URUN_LIVE_MODEL?.trim();
	if (chosen) return chosen;
	try {
		const response = await fetch(`${baseUrlFor(env)}/v1/models`, { headers: headers(env, apiKey), signal: AbortSignal.timeout(timeoutMs) });
		if (!response.ok) return undefined;
		const [first] = chatModels(await response.json());
		return first && `urun/${first.id}`;
	} catch {
		return undefined;
	}
}
