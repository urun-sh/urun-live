/**
 * uRun credentials and endpoint. The API key comes from the Orca surface's key file when it exists,
 * else `URUN_API_KEY`, else the key file the `/urun-live key` command writes (user-only, mode 0600)
 * under the agent directory.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Inference gateway that routes `GET /v1/live/sessions` (k8s-manifests#14305). Neither
 * `hub.lax.prod.cloud.urun.sh` nor `api.urun.sh` is the default; override with `URUN_BASE_URL`
 * (or `baseUrl` in the key file).
 */
export const DEFAULT_BASE_URL = "https://inference.urun.sh";
export const KEY_FILE_NAME = "urun-live.json";
/** The Orca surface's prod key (a bare key from the orca/urun-api-key secret). It wins over the env,
 *  which can hold the pod's dev key (401) until the container restarts. */
export const ORCA_KEY_FILE = "/etc/orca/urun-api-key/api_key";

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
	source: "orca" | "env" | "file";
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

function readOrcaKey(): string | undefined {
	try {
		return fs.readFileSync(ORCA_KEY_FILE, "utf8").trim() || undefined;
	} catch {
		return undefined;
	}
}

/** Resolves the API key (Orca's key file, then env, then the key file) and endpoint; `undefined`
 *  when no key is set. */
export function resolveCredentials(hostAgentDir?: string): UrunCredentials | undefined {
	const file = readKeyFile(keyFilePath(hostAgentDir));
	const orcaKey = readOrcaKey();
	const envKey = process.env.URUN_API_KEY?.trim();
	const apiKey = orcaKey || envKey || file.apiKey;
	if (!apiKey) return undefined;
	const baseUrl = normalizeBaseUrl(process.env.URUN_BASE_URL?.trim() || file.baseUrl || DEFAULT_BASE_URL);
	return { apiKey, baseUrl, source: orcaKey ? "orca" : envKey ? "env" : "file" };
}
