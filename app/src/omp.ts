/**
 * The omp the call page comes from. The app either attaches to an omp that already serves the
 * page (`/urun-live page` writes its link to `urun-live-page.json` in the agent dir) or starts one:
 * the omp bundled with the app, or one the caller configured, as `omp --mode rpc` with this app's
 * copy of the urun-live extension, told to run `/urun-live page` and to write the link to a file
 * the app names instead of opening a browser.
 *
 * Plain Node, no Electron, so it runs under `node --test`.
 */
import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * A start-up failure. `summary` is what the caller reads: plain words, no mention of omp. The
 * message is the technical account, for the log and the window's Details.
 */
export class StartError extends Error {
	readonly summary: string;

	constructor(summary: string, detail: string) {
		super(detail);
		this.name = "StartError";
		this.summary = summary;
	}
}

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
 * The environment a login shell sees. An app opened from Finder or the Dock gets launchd's bare
 * environment: not the PATH that has sox and ffmpeg on it, nor the keys (URUN_API_KEY, a model
 * provider's) exported in the shell's startup files.
 *
 * The shell runs this app's own runtime to print its environment, and is killed with its process
 * group after `timeoutMs`: an interactive shell ignores SIGTERM, so a timeout that only sent that
 * would wait for its startup files however long they take. Undefined when it does not answer.
 */
export function loginShellEnv(env: NodeJS.ProcessEnv = process.env, timeoutMs = 5000): Promise<NodeJS.ProcessEnv | undefined> {
	if (process.platform === "win32") return Promise.resolve(undefined);
	const shell = env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/sh");
	const mark = "__URUN_LIVE_ENV__";
	const runtime = `'${process.execPath.replaceAll("'", `'\\''`)}'`;
	const script = `${runtime} -e 'process.stdout.write("${mark}" + JSON.stringify(process.env) + "${mark}")'`;
	const { promise, resolve } = Promise.withResolvers<NodeJS.ProcessEnv | undefined>();
	let child: ChildProcess;
	try {
		child = spawn(shell, ["-ilc", script], { env: { ...env, ELECTRON_RUN_AS_NODE: "1" }, stdio: ["ignore", "pipe", "ignore"], detached: true });
	} catch {
		return Promise.resolve(undefined);
	}
	let out = "";
	const done = (result: NodeJS.ProcessEnv | undefined) => {
		clearTimeout(timer);
		child.stdout?.destroy();
		try {
			if (child.pid && child.exitCode === null) process.kill(-child.pid, "SIGKILL");
		} catch {
			// Already gone.
		}
		resolve(result);
	};
	const timer = setTimeout(() => done(undefined), timeoutMs);
	child.once("error", () => done(undefined));
	child.once("exit", () => done(parse()));
	child.stdout?.setEncoding("utf8");
	child.stdout?.on("data", (chunk: string) => {
		out += chunk;
		const parsed = parse();
		if (parsed) done(parsed);
	});
	function parse(): NodeJS.ProcessEnv | undefined {
		const start = out.indexOf(mark);
		const end = start < 0 ? -1 : out.indexOf(mark, start + mark.length);
		if (end < 0) return undefined;
		try {
			const parsed = JSON.parse(out.slice(start + mark.length, end)) as NodeJS.ProcessEnv;
			// The probe's own, not the caller's.
			for (const name of ["ELECTRON_RUN_AS_NODE", "PWD", "OLDPWD", "SHLVL", "_"]) delete parsed[name];
			return parsed;
		} catch {
			return undefined;
		}
	}
	return promise;
}

/**
 * The omp to start: the one the caller configured (`URUN_LIVE_OMP`, or `omp` in the app's
 * settings), else the copy bundled with the app. A system omp is never picked up on its own.
 */
export function chooseOmp(configured: string | undefined, bundled: string): { path: string; bundled: boolean } {
	const [file, isBundled] = configured ? [configured, false] : [bundled, true];
	try {
		fs.accessSync(file, fs.constants.X_OK);
	} catch {
		throw isBundled
			? new StartError(
					"This copy of uRun Live is incomplete. Download it again and reinstall.",
					`This copy of uRun Live has no omp of its own (${file} is missing). Reinstall it, or set URUN_LIVE_OMP to an omp you installed.`,
				)
			: new StartError(
					"The custom agent program in your settings cannot be run. Remove it from the settings to use the built-in one.",
					`The omp you configured (${file}) is not an executable. Fix URUN_LIVE_OMP or "omp" in the app's settings.json, or remove it to use the omp bundled with the app.`,
				);
	}
	return { path: file, bundled: isBundled };
}

/** A line-per-call writer for the app's log; the page's code (`#t=...`) never goes in it. */
export function openLog(file: string): (line: string) => void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "", { mode: 0o600 });
	return line => {
		try {
			fs.appendFileSync(file, `${new Date().toISOString()} ${line.replace(/#t=[^\s"']*/g, "#t=…").trimEnd()}\n`);
		} catch {
			// A log that cannot be written does not stop the call.
		}
	};
}

export interface OmpOptions {
	/** The omp executable. */
	omp: string;
	/** Arguments before omp's own: a script, when `omp` is the runtime that runs it (the tests' fake omp under node). */
	ompArgs?: readonly string[];
	/** The extensions omp loads, as entry files: urun-live's (`src/index.ts`) first. */
	extensions: string[];
	/** The folder the coding agent works in. */
	cwd: string;
	env: NodeJS.ProcessEnv;
	/**
	 * An agent dir of the app's own (settings, sessions, memory, skills) instead of the caller's
	 * `~/.omp/agent`. Unset, omp uses the caller's.
	 */
	agentHome?: string;
	/** How long omp has, from its start, to serve the page. */
	timeoutMs?: number;
	/** Where what omp says (stderr, warnings, errors, its exit) is written. */
	log?: (line: string) => void;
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
// The first start of a bundled omp on a cold machine (Gatekeeper and virus scanning a 100 MB binary, an Intel Mac) took 12 s on CI, twice.
const PAGE_TIMEOUT_MS = 30_000;
/** The id of the `/urun-live page` prompt; omp's `prompt_result` for it says the command finished. */
const PAGE_PROMPT = "page";

/** Starts omp in RPC mode and has it serve the call page. */
export function startOmp(options: OmpOptions): OmpServer {
	const log = options.log ?? (() => {});
	const timeoutMs = options.timeoutMs ?? PAGE_TIMEOUT_MS;
	const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), "urun-live-app-"));
	const linkFile = path.join(linkDir, "page.json");
	// The omp this app starts runs on the caller's machine: its computer share is this screen (src/desktop.ts).
	const env: NodeJS.ProcessEnv = { ...options.env, URUN_LIVE_PAGE_FILE: linkFile, URUN_LIVE_OWN_SCREEN: "1" };
	if (options.agentHome) env.PI_CODING_AGENT_DIR = options.agentHome;
	// Only this app's copy of urun-live: an installed plugin would register the same command twice.
	const args = [...(options.ompArgs ?? []), "--mode", "rpc", "--no-extensions", ...options.extensions.flatMap(extension => ["-e", extension]), "--cwd", options.cwd];
	log(`starting ${options.omp} ${args.join(" ")}`);
	const child = spawn(options.omp, args, {
		cwd: options.cwd,
		env,
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});

	/** What omp said that the caller may need when no page comes: warnings, errors, stderr. */
	const said: string[] = [];
	const say = (text: string) => {
		log(`omp: ${text}`);
		// omp's notice about its memory backend is not why a page failed to come.
		if (!/mnemopi|memory backend/i.test(text)) said.push(text);
	};
	let stderr = "";
	child.stderr?.setEncoding("utf8");
	child.stderr?.on("data", (chunk: string) => {
		stderr = (stderr + chunk).slice(-4000);
		log(`omp stderr: ${chunk}`);
	});

	const send = (frame: Record<string, unknown>) => {
		if (child.stdin?.writable) child.stdin.write(`${JSON.stringify(frame)}\n`);
	};
	// An omp that ends right away breaks this pipe; its exit is what is reported.
	child.stdin?.on("error", error => log(`omp stdin: ${error.message}`));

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
			if (frame.type === "ready") {
				log("omp is up");
			} else if (frame.type === "extension_ui_request") {
				// No terminal to answer in: dialogs resolve to their defaults.
				if (typeof frame.id === "string" && DIALOGS[String(frame.method)]) send({ type: "extension_ui_response", id: frame.id, cancelled: true });
				if (frame.method === "notify" && typeof frame.message === "string") say(frame.message);
			} else if (frame.type === "response" && frame.success === false && typeof frame.error === "string") {
				say(frame.error);
			} else if (frame.type === "extension_error" && typeof frame.error === "string") {
				say(`urun-live: ${frame.error}`);
			} else if (frame.type === "prompt_result" && frame.id === PAGE_PROMPT) {
				// `/urun-live page` writes the link before it returns: no link now means none is coming.
				check(() => fail("uRun Live could not open the call page.", "omp finished /urun-live page without serving the call page."));
			}
		}
	});

	// Commands sent before startup finishes wait for it, in order.
	send({ id: PAGE_PROMPT, type: "prompt", message: "/urun-live page" });

	const { promise: page, resolve, reject } = Promise.withResolvers<string>();
	const started = Date.now();
	let settled = false;
	const fail = (summary: string, lead: string) => {
		if (settled) return;
		settle();
		reject(new StartError(summary, [lead, ...said, stderr.trim()].filter(Boolean).join("\n")));
	};
	/** Resolves with the link if omp wrote it; otherwise runs `otherwise`. */
	function check(otherwise: () => void) {
		if (settled) return;
		const link = readPageLink(linkFile);
		if (!link) return otherwise();
		settle();
		log("omp serves the call page");
		resolve(link.url);
	}
	const timer = setInterval(
		() =>
			check(() => {
				if (Date.now() - started > timeoutMs) fail("uRun Live took too long to start.", `omp did not serve the call page within ${Math.round(timeoutMs / 1000)} s.`);
			}),
		100,
	);
	const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
		fail("uRun Live stopped while starting.", `omp exited (${signal ?? `code ${code}`}) before serving the call page.`);
	const onError = (error: Error) => fail("uRun Live could not start.", `Could not start omp: ${error.message}`);
	child.once("exit", onExit);
	child.once("error", onError);
	child.once("exit", (code, signal) => log(`omp exited (${signal ?? `code ${code}`})`));
	function settle() {
		settled = true;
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
