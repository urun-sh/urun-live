/**
 * The omp the call page comes from. The app either attaches to an omp that already serves the
 * page (`/urun-live page` writes its link to `urun-live-page.json` in the agent dir) or starts its
 * own: `omp --mode rpc` with this app's copy of the urun-live extension, told to run
 * `/urun-live page` and to write the link to a file the app names instead of opening a browser.
 *
 * Plain Node, no Electron, so it runs under `node --test`.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface PageLink {
	url: string;
	pid: number;
}

/** The link file's `{url, pid}`, or undefined when it is missing or not one. */
export function readPageLink(file: string): PageLink | undefined {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (typeof parsed !== "object" || parsed === null) return undefined;
		const { url, pid } = parsed as Record<string, unknown>;
		if (typeof url !== "string" || !/^http:\/\/127\.0\.0\.1:\d+\//.test(url) || typeof pid !== "number") return undefined;
		return { url, pid };
	} catch {
		return undefined;
	}
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (cause) {
		return (cause as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** The page an omp the caller started is serving, if that omp is still up and answering. */
export async function attachablePage(file: string): Promise<string | undefined> {
	const link = readPageLink(file);
	if (!link || !alive(link.pid)) return undefined;
	try {
		const response = await fetch(new URL("/", link.url), { signal: AbortSignal.timeout(2000) });
		return response.ok ? link.url : undefined;
	} catch {
		return undefined;
	}
}

/** omp's agent dir, as the extension resolves it (src/config.ts `agentDir`). */
export function defaultAgentDir(env: NodeJS.ProcessEnv = process.env): string {
	const fromEnv = env.PI_CODING_AGENT_DIR?.trim();
	if (fromEnv) return fromEnv;
	const omp = path.join(os.homedir(), ".omp", "agent");
	const pi = path.join(os.homedir(), ".pi", "agent");
	if (!fs.existsSync(omp) && fs.existsSync(pi)) return pi;
	return omp;
}

/**
 * The PATH a login shell sees. An app opened from Finder or the Dock gets launchd's bare PATH,
 * without the directories omp, sox and ffmpeg are installed in.
 */
export function loginShellPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (process.platform === "win32") return undefined;
	const shell = env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/sh");
	try {
		const out = execFileSync(shell, ["-ilc", 'printf "\\n__URUN_PATH__%s\\n" "$PATH"'], {
			encoding: "utf8",
			timeout: 5000,
			stdio: ["ignore", "pipe", "ignore"],
		});
		return /__URUN_PATH__(.*)/.exec(out)?.[1] || undefined;
	} catch {
		return undefined;
	}
}

/** `omp` on the PATH (or `URUN_LIVE_OMP`), as an absolute path. */
export function findOmp(env: NodeJS.ProcessEnv): string | undefined {
	const override = env.URUN_LIVE_OMP?.trim();
	if (override) return fs.existsSync(override) ? override : undefined;
	const names = process.platform === "win32" ? ["omp.exe", "omp.cmd"] : ["omp"];
	for (const dir of (env.PATH ?? "").split(path.delimiter)) {
		for (const name of names) {
			const candidate = path.join(dir, name);
			try {
				fs.accessSync(candidate, fs.constants.X_OK);
				return candidate;
			} catch {
				// Not here.
			}
		}
	}
	return undefined;
}

export interface OmpOptions {
	/** The omp executable. */
	omp: string;
	/** Arguments before omp's own: a script, when `omp` is the runtime that runs it (the tests' fake omp under node). */
	ompArgs?: readonly string[];
	/** The urun-live extension's entry (`src/index.ts`). */
	extension: string;
	/** The folder the coding agent works in. */
	cwd: string;
	env: NodeJS.ProcessEnv;
	/**
	 * An agent dir of the app's own (settings, sessions, memory, skills) instead of the caller's
	 * `~/.omp/agent`. Unset, omp uses the caller's.
	 */
	agentHome?: string;
}

export interface OmpServer {
	readonly child: ChildProcess;
	/** Resolves with the page's link once omp serves it; rejects with what omp said when it cannot. */
	readonly page: Promise<string>;
	/** Aborts the coding agent's current turn (work the call handed it); the call goes on. */
	abort(): void;
	stop(): void;
}

const DIALOGS: Record<string, true> = { select: true, confirm: true, input: true, editor: true, ask: true, form: true };
const PAGE_TIMEOUT_MS = 60_000;

/** Starts omp in RPC mode and has it serve the call page. */
export function startOmp(options: OmpOptions): OmpServer {
	const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), "urun-live-app-"));
	const linkFile = path.join(linkDir, "page.json");
	// The omp this app starts runs on the caller's machine: its computer share is this screen (src/desktop.ts).
	const env: NodeJS.ProcessEnv = { ...options.env, URUN_LIVE_PAGE_FILE: linkFile, URUN_LIVE_OWN_SCREEN: "1" };
	if (options.agentHome) env.PI_CODING_AGENT_DIR = options.agentHome;
	// Only this app's copy of urun-live: an installed plugin would register the same command twice.
	const child = spawn(options.omp, [...(options.ompArgs ?? []), "--mode", "rpc", "--no-extensions", "-e", options.extension, "--cwd", options.cwd], {
		cwd: options.cwd,
		env,
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});

	/** What omp said that the caller may need when no page comes: warnings, errors, stderr. */
	const said: string[] = [];
	let stderr = "";
	child.stderr?.setEncoding("utf8");
	child.stderr?.on("data", (chunk: string) => {
		stderr = (stderr + chunk).slice(-4000);
	});

	const send = (frame: Record<string, unknown>) => {
		if (child.stdin?.writable) child.stdin.write(`${JSON.stringify(frame)}\n`);
	};

	let buffered = "";
	child.stdout?.setEncoding("utf8");
	child.stdout?.on("data", (chunk: string) => {
		buffered += chunk;
		let newline = buffered.indexOf("\n");
		while (newline >= 0) {
			const line = buffered.slice(0, newline).trim();
			buffered = buffered.slice(newline + 1);
			newline = buffered.indexOf("\n");
			if (!line) continue;
			let frame: Record<string, unknown>;
			try {
				frame = JSON.parse(line) as Record<string, unknown>;
			} catch {
				continue;
			}
			if (frame.type === "extension_ui_request") {
				// No terminal to answer in: dialogs resolve to their defaults.
				if (typeof frame.id === "string" && DIALOGS[String(frame.method)]) send({ type: "extension_ui_response", id: frame.id, cancelled: true });
				if (frame.method === "notify" && typeof frame.message === "string") said.push(frame.message);
			} else if (frame.type === "response" && frame.success === false && typeof frame.error === "string") {
				said.push(frame.error);
			} else if (frame.type === "extension_error" && typeof frame.error === "string") {
				said.push(`urun-live: ${frame.error}`);
			}
		}
	});

	// Commands sent before startup finishes wait for it, in order.
	send({ id: "page", type: "prompt", message: "/urun-live page" });

	const { promise: page, resolve, reject } = Promise.withResolvers<string>();
	const started = Date.now();
	const fail = (lead: string) => {
		settle();
		reject(new Error([lead, ...said, stderr.trim()].filter(Boolean).join("\n")));
	};
	const timer = setInterval(() => {
		const link = readPageLink(linkFile);
		if (link) {
			settle();
			resolve(link.url);
		} else if (Date.now() - started > PAGE_TIMEOUT_MS) fail("omp did not serve the call page within a minute.");
	}, 100);
	const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
		fail(`omp exited (${signal ?? `code ${code}`}) before serving the call page.`);
	const onError = (error: Error) => fail(`Could not start omp: ${error.message}`);
	child.once("exit", onExit);
	child.once("error", onError);
	function settle() {
		clearInterval(timer);
		child.off("exit", onExit);
		child.off("error", onError);
	}

	return {
		child,
		page,
		abort() {
			send({ type: "abort" });
		},
		stop() {
			// Closing stdin is omp's clean shutdown; the extension stops the call and the page server.
			child.stdin?.end();
			const kill = setTimeout(() => child.kill(), 3000);
			kill.unref();
			child.once("exit", () => {
				clearTimeout(kill);
				fs.rmSync(linkDir, { recursive: true, force: true });
			});
		},
	};
}
