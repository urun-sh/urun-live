/**
 * The call's desktop: one Xvfb display per bridge call, so omp's `computer` helpers (X11 backend,
 * XTest input) have a screen to drive and the caller watches it (ffmpeg x11grab in screen.ts). On
 * it runs the host's desktop session, when the host has one (the orca-server image's XFCE, with its
 * apps); without one the display stays bare. Both start with the computer share and stop with it.
 * The call's Chromium stays headless, off it: the browser and the desktop are separate shares.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { SCREEN_HEIGHT, SCREEN_WIDTH } from "./screen";

const SOCKET_DIR = "/tmp/.X11-unix";
/** Display numbers tried in turn; a bot host runs at most a call per bot. */
const FIRST_DISPLAY = 90;
const LAST_DISPLAY = 189;
const START_TIMEOUT_MS = 5000;

/** The Xvfb a call launches: `URUN_LIVE_XVFB`, else `Xvfb` on PATH. */
export function findXvfb(env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (env.URUN_LIVE_XVFB) return fs.existsSync(env.URUN_LIVE_XVFB) ? env.URUN_LIVE_XVFB : undefined;
	return spawnSync("sh", ["-c", "command -v Xvfb"], { encoding: "utf8" }).stdout?.trim() || undefined;
}

/** The desktop session a call runs on its display: `URUN_LIVE_DESKTOP_SESSION`, else
 *  `urun-desktop-session` on PATH, else none (a bare display). */
export function findDesktopSession(env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (env.URUN_LIVE_DESKTOP_SESSION) return fs.existsSync(env.URUN_LIVE_DESKTOP_SESSION) ? env.URUN_LIVE_DESKTOP_SESSION : undefined;
	return spawnSync("sh", ["-c", "command -v urun-desktop-session"], { encoding: "utf8" }).stdout?.trim() || undefined;
}

/** Why the call desktop cannot run here, or undefined when it can. */
export function desktopProblem(env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (!findXvfb(env)) return "no Xvfb (set URUN_LIVE_XVFB, or install xvfb)";
	if (spawnSync("sh", ["-c", "command -v ffmpeg"]).status !== 0) return "no ffmpeg on PATH";
	return undefined;
}

/**
 * Ends every process started on `display` (DISPLAY in its environment at exec), this one excepted:
 * the apps the agent opened there are children of omp, outside the desktop session's process group,
 * and some (VS Code's Electron) outlive their X server. Another user's process is unreadable and
 * left alone. Returns the pids signalled.
 */
export function endProcessesOnDisplay(display: string): number[] {
	const want = `DISPLAY=${display}`;
	const ended: number[] = [];
	let entries: string[];
	try {
		entries = fs.readdirSync("/proc");
	} catch {
		return ended;
	}
	for (const entry of entries) {
		const pid = Number(entry);
		if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
		try {
			if (!fs.readFileSync(`/proc/${entry}/environ`, "latin1").split("\0").includes(want)) continue;
			process.kill(pid, "SIGTERM");
			ended.push(pid);
		} catch {
			// Gone already, or not ours to read.
		}
	}
	return ended;
}

/**
 * Points this process at `display`. omp's desktop natives read DISPLAY through libc, which Bun's
 * `process.env` does not write, so it is set there too; `process.env` covers the tools' children.
 */
export async function useDisplay(display: string | undefined): Promise<void> {
	if (display) process.env.DISPLAY = display;
	else delete process.env.DISPLAY;
	if (typeof Bun === "undefined") return;
	// Loaded on use: bun:ffi exists under omp's Bun, not under node (the extension's tests).
	const { dlopen, FFIType } = await import("bun:ffi");
	const libc = dlopen("libc.so.6", {
		setenv: { args: [FFIType.cstring, FFIType.cstring, FFIType.i32], returns: FFIType.i32 },
		unsetenv: { args: [FFIType.cstring], returns: FFIType.i32 },
	});
	try {
		const name = Buffer.from("DISPLAY\0");
		if (display) libc.symbols.setenv(name, Buffer.from(`${display}\0`), 1);
		else libc.symbols.unsetenv(name);
	} finally {
		libc.close();
	}
}

export class CallDesktop {
	readonly display: string;
	#xvfb: ChildProcess;
	/** The desktop session, leading its own process group, so stop() ends it with every helper it started. */
	#session: ChildProcess | undefined;

	private constructor(display: string, xvfb: ChildProcess, session: ChildProcess | undefined) {
		this.display = display;
		this.#xvfb = xvfb;
		this.#session = session;
	}

	/** Starts Xvfb on the first free display and the desktop session on it, or undefined when this
	 *  host has no Xvfb. */
	static async start(): Promise<CallDesktop | undefined> {
		const xvfb = findXvfb();
		if (!xvfb) return undefined;
		fs.mkdirSync(SOCKET_DIR, { recursive: true, mode: 0o1777 });
		for (let n = FIRST_DISPLAY; n <= LAST_DISPLAY; n++) {
			if (fs.existsSync(`${SOCKET_DIR}/X${n}`) || fs.existsSync(`/tmp/.X${n}-lock`)) continue;
			const child = spawn(xvfb, [`:${n}`, "-screen", "0", `${SCREEN_WIDTH}x${SCREEN_HEIGHT}x24`, "-nolisten", "tcp", "-noreset"], {
				stdio: "ignore",
			});
			if (await CallDesktop.#up(child, n)) return new CallDesktop(`:${n}`, child, CallDesktop.#startSession(`:${n}`));
			child.kill("SIGKILL");
		}
		throw new Error(`no free X display in :${FIRST_DISPLAY}-:${LAST_DISPLAY}`);
	}

	/** The display's socket appears, or Xvfb exits (another server took the number) or cannot run. */
	static async #up(child: ChildProcess, n: number): Promise<boolean> {
		let exited = false;
		const gone = (): void => {
			exited = true;
		};
		child.on("exit", gone);
		child.on("error", gone);
		const deadline = Date.now() + START_TIMEOUT_MS;
		while (!exited && Date.now() < deadline) {
			if (fs.existsSync(`${SOCKET_DIR}/X${n}`)) return true;
			await sleep(50);
		}
		return false;
	}

	/** The desktop session on `display`, when the host has one. Apps the agent opens are not in its
	 *  process group; stop() ends them by their display. */
	static #startSession(display: string): ChildProcess | undefined {
		const session = findDesktopSession();
		if (!session) return undefined;
		const child = spawn(session, [], { detached: true, stdio: "ignore", env: { ...process.env, DISPLAY: display } });
		child.on("error", () => {
			// The display stays up bare.
		});
		return child;
	}

	stop(): void {
		if (this.#session?.pid) {
			try {
				process.kill(-this.#session.pid, "SIGTERM");
			} catch {
				// The session's group is already gone.
			}
		}
		endProcessesOnDisplay(this.display);
		this.#xvfb.kill("SIGTERM");
	}
}
