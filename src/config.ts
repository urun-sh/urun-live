/**
 * uRun credentials and endpoint. The API key comes from `URUN_API_KEY`, else the key file the
 * `/urun-live key` command writes (user-only, mode 0600) under the agent directory.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Inference gateway that serves `GET /v1/live/sessions`; override with `URUN_BASE_URL` (or `baseUrl` in the key file). */
export const DEFAULT_BASE_URL = "https://inference.urun.sh";
export const KEY_FILE_NAME = "urun-live.json";

export interface KeyFile {
	apiKey?: string;
	baseUrl?: string;
	/** The bot video avatar's look and scene (`/urun-live avatar <prompt>`). */
	avatarLook?: string;
}

export interface UrunCredentials {
	apiKey: string;
	/** Origin the live surface hangs off, e.g. `https://inference.urun.sh` (no `/v1`). */
	baseUrl: string;
	source: "env" | "file";
}

/** Directory holding the key file: omp's agent dir (`~/.omp/agent`), else Pi's (`~/.pi/agent`). */
export function agentDir(hostAgentDir?: string): string {
	if (hostAgentDir) return hostAgentDir;
	const fromEnv = process.env.PI_CODING_AGENT_DIR?.trim();
	if (fromEnv) return fromEnv;
	const omp = path.join(os.homedir(), ".omp", "agent");
	const pi = path.join(os.homedir(), ".pi", "agent");
	if (!fs.existsSync(omp) && fs.existsSync(pi)) return pi;
	return omp;
}

export function keyFilePath(hostAgentDir?: string): string {
	return process.env.URUN_LIVE_KEY_FILE?.trim() || path.join(agentDir(hostAgentDir), KEY_FILE_NAME);
}

/**
 * Where `/urun-live page` writes its link (`{url, pid}`) for the desktop app in `app/`: the file the
 * app names in `URUN_LIVE_PAGE_FILE` when it starts omp itself, else `urun-live-page.json` in the
 * agent dir, so the app can attach to an omp the caller started. The link carries the page's code,
 * so the file is owner-only like the key file.
 */
export function pageLinkFile(hostAgentDir?: string): string {
	return process.env.URUN_LIVE_PAGE_FILE?.trim() || path.join(agentDir(hostAgentDir), "urun-live-page.json");
}

/**
 * Where `/urun-live page` listens and how a guest on another machine reaches it:
 * `URUN_LIVE_PAGE_PORT` fixes the loopback port, `URUN_LIVE_GUEST_URL` names the owner's proxy to
 * it. Throws on a port that is not one.
 */
export function pageHostOptions(): { port?: number; guestUrl?: string } {
	const port = process.env.URUN_LIVE_PAGE_PORT?.trim();
	const guestUrl = process.env.URUN_LIVE_GUEST_URL?.trim();
	if (port && !(/^\d+$/.test(port) && Number(port) > 0 && Number(port) < 65536)) throw new Error(`URUN_LIVE_PAGE_PORT is not a port: ${port}`);
	return { ...(port ? { port: Number(port) } : {}), ...(guestUrl ? { guestUrl } : {}) };
}

export function writePageLink(file: string, url: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const temp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(temp, `${JSON.stringify({ url, pid: process.pid })}\n`, { mode: 0o600 });
	fs.chmodSync(temp, 0o600);
	fs.renameSync(temp, file);
}

/** Removes the link file if this process wrote it (another omp may have served a page since). */
export function clearPageLink(file: string): void {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (typeof parsed === "object" && parsed !== null && "pid" in parsed && parsed.pid === process.pid) fs.rmSync(file);
	} catch {
		// Gone or unreadable: nothing of ours to remove.
	}
}

export function readKeyFile(file: string): KeyFile {
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch (cause) {
		if ((cause as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw cause;
	}
	const parsed: unknown = JSON.parse(raw);
	if (typeof parsed !== "object" || parsed === null) throw new Error(`${file} is not a JSON object`);
	const apiKey = "apiKey" in parsed ? parsed.apiKey : undefined;
	const baseUrl = "baseUrl" in parsed ? parsed.baseUrl : undefined;
	const avatarLook = "avatarLook" in parsed ? parsed.avatarLook : undefined;
	return {
		apiKey: typeof apiKey === "string" && apiKey.trim() ? apiKey.trim() : undefined,
		baseUrl: typeof baseUrl === "string" && baseUrl.trim() ? baseUrl.trim() : undefined,
		avatarLook: typeof avatarLook === "string" && avatarLook.trim() ? avatarLook.trim() : undefined,
	};
}

/** Stores the key owner-only: written to a 0600 temp file and renamed, so it is never world-readable. */
export function writeKeyFile(file: string, contents: KeyFile): void {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const temp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(temp, `${JSON.stringify(contents, null, 2)}\n`, { mode: 0o600 });
	fs.chmodSync(temp, 0o600);
	fs.renameSync(temp, file);
}

export function clearKeyFile(file: string): boolean {
	try {
		fs.rmSync(file);
		return true;
	} catch (cause) {
		if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw cause;
	}
}

/** Normalizes a base URL to its origin plus any path prefix, without a trailing `/` or `/v1`. */
export function normalizeBaseUrl(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		throw new Error(`Base URL must be an http(s) URL, got ${JSON.stringify(raw)}`);
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		throw new Error(`Base URL must be an http(s) URL, got ${JSON.stringify(raw)}`);
	}
	return `${url.origin}${url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "")}`;
}

export function liveWebSocketUrl(baseUrl: string): string {
	const url = new URL(`${normalizeBaseUrl(baseUrl)}/v1/live/sessions`);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	return url.toString();
}

/** Resolves the API key (env, then the key file) and endpoint; `undefined` when no key is set. */
export function resolveCredentials(hostAgentDir?: string): UrunCredentials | undefined {
	const file = readKeyFile(keyFilePath(hostAgentDir));
	const envKey = process.env.URUN_API_KEY?.trim();
	const apiKey = envKey || file.apiKey;
	if (!apiKey) return undefined;
	const baseUrl = normalizeBaseUrl(process.env.URUN_BASE_URL?.trim() || file.baseUrl || DEFAULT_BASE_URL);
	return { apiKey, baseUrl, source: envKey ? "env" : "file" };
}
