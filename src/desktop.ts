/**
 * The desktop the computer share shows and omp's `computer` helpers drive. Two kinds:
 *   call desktop  one Xvfb display per bridge call (X11 backend, XTest input) the caller watches
 *                 through ffmpeg x11grab. On it runs the host's desktop session, when the host has
 *                 one (for example XFCE with its apps); without one the display stays bare. Both
 *                 start with the computer share and stop with it.
 *   own screen    the screen of the machine omp runs on, when the desktop app started omp
 *                 (URUN_LIVE_OWN_SCREEN=1): the user sits at it and watches the agent work there.
 *                 Linux grabs and drives its X display, macOS its main screen (avfoundation,
 *                 CoreGraphics events), Windows every monitor (gdigrab, SendInput). Nothing on it
 *                 starts or stops with the share.
 * The call's Chromium stays headless, off both: the browser and the desktop are separate shares.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { MacInput, WindowsInput } from "./native-input";
import { SCREEN_HEIGHT, SCREEN_WIDTH } from "./screen";
import type { ScreenInput } from "./screen-input";
import { X11Input } from "./x11-input";

const SOCKET_DIR = "/tmp/.X11-unix";
/** Display numbers tried in turn; a bot host runs at most a call per bot. */
const FIRST_DISPLAY = 90;
const LAST_DISPLAY = 189;
const START_TIMEOUT_MS = 5000;
/** The DISPLAY this process started with: the user's, when it runs in their desktop session. */
const HOST_DISPLAY = process.env.DISPLAY;

/** A screen the computer share shows and drives. */
export interface ShareDesktop {
	/** The X display omp's computer helpers drive, through DISPLAY; none where they drive the
	 *  screen natively (macOS, Windows). */
	readonly display: string | undefined;
	/** For the user's own screen: the size of what grab() captures, in its input's units, and whether
	 *  a see-through window can show on it (`overlay`). The page maps marks onto the real screen with
	 *  them. */
	readonly own: { width: number; height: number; overlay: boolean } | undefined;
	/** ffmpeg input options that grab the whole screen at `fps` frames a second. */
	grab(fps: number): string[];
	/** Pointer and keyboard input on it, for the caller's control, fast mode and Dexter. */
	connectInput(): Promise<ScreenInput>;
	stop(): void;
}

/** The desktop the computer share starts: this machine's own screen when the desktop app asked for
 *  it (URUN_LIVE_OWN_SCREEN=1), else a new call desktop. Rejects with why neither can run. */
export async function startDesktop(env: NodeJS.ProcessEnv = process.env): Promise<ShareDesktop> {
	if (env.URUN_LIVE_OWN_SCREEN === "1") return OwnScreen.start(env);
	const problem = desktopProblem(env);
	if (problem) throw new Error(problem);
	const desktop = await CallDesktop.start();
	if (!desktop) throw new Error("no Xvfb for the call desktop");
	return desktop;
}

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
 * Points this process at `display`, or back at the DISPLAY it started with (undefined). omp's
 * desktop natives read DISPLAY through libc, which Bun's `process.env` does not write, so on Linux
 * it is set there too; `process.env` covers the tools' children.
 */
export async function useDisplay(display: string | undefined): Promise<void> {
	const next = display ?? HOST_DISPLAY;
	if (next) process.env.DISPLAY = next;
	else delete process.env.DISPLAY;
	if (typeof Bun === "undefined" || process.platform !== "linux") return;
	// Loaded on use: bun:ffi exists under omp's Bun, not under node (the extension's tests).
	const { dlopen, FFIType } = await import("bun:ffi");
	const libc = dlopen("libc.so.6", {
		setenv: { args: [FFIType.cstring, FFIType.cstring, FFIType.i32], returns: FFIType.i32 },
		unsetenv: { args: [FFIType.cstring], returns: FFIType.i32 },
	});
	try {
		const name = Buffer.from("DISPLAY\0");
		if (next) libc.symbols.setenv(name, Buffer.from(`${next}\0`), 1);
		else libc.symbols.unsetenv(name);
	} finally {
		libc.close();
	}
}

/** The call desktop: a new Xvfb display, with the host's desktop session on it when it has one. */
export class CallDesktop implements ShareDesktop {
	readonly display: string;
	readonly own = undefined;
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

	grab(fps: number): string[] {
		return x11Grab(this.display, SCREEN_WIDTH, SCREEN_HEIGHT, fps);
	}

	connectInput(): Promise<ScreenInput> {
		return X11Input.connect(this.display);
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

/** ffmpeg input options grabbing X display `display`, `width` x `height` from its corner, with the pointer. */
function x11Grab(display: string, width: number, height: number, fps: number): string[] {
	return ["-f", "x11grab", "-draw_mouse", "1", "-framerate", String(fps), "-video_size", `${width}x${height}`, "-i", display];
}

/** The user's own screen, where omp runs: nothing starts with the share, and stop() leaves the
 *  screen and every app on it as they are. */
export class OwnScreen implements ShareDesktop {
	readonly display: string | undefined;
	readonly own: { width: number; height: number; overlay: boolean };
	readonly grab: (fps: number) => string[];
	readonly connectInput: () => Promise<ScreenInput>;

	private constructor(display: string | undefined, input: ScreenInput, overlay: boolean, grab: (fps: number) => string[], connect: () => Promise<ScreenInput>) {
		this.display = display;
		this.own = { width: input.width, height: input.height, overlay };
		this.grab = grab;
		this.connectInput = connect;
	}

	/** Checks that this machine can share its screen, asking the OS for what it needs (macOS asks
	 *  for Accessibility and Screen Recording), and measures it. Rejects with what is missing. */
	static async start(env: NodeJS.ProcessEnv = process.env): Promise<OwnScreen> {
		if (spawnSync("ffmpeg", ["-hide_banner", "-version"], { stdio: "ignore", windowsHide: true }).status !== 0) throw new Error("no ffmpeg on PATH");
		switch (process.platform) {
			case "linux": {
				const display = env.DISPLAY;
				// Under Wayland, DISPLAY is XWayland's: its grab and XTest reach X apps only.
				if (env.XDG_SESSION_TYPE === "wayland") throw new Error("sharing this screen needs an X11 session; this one is Wayland");
				if (!display) throw new Error("this computer has no X display to share (DISPLAY is unset)");
				const input = await X11Input.connect(display);
				// Without a compositing manager a see-through window is black: no marks on this screen.
				const overlay = await input.composited().finally(() => input.close());
				return new OwnScreen(display, input, overlay, fps => x11Grab(display, input.width, input.height, fps), () => X11Input.connect(display));
			}
			case "darwin": {
				const input = await MacInput.connect();
				input.close();
				// The main screen is "Capture screen 0", numbered after the cameras.
				const listed = spawnSync("ffmpeg", ["-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", ""], { encoding: "utf8" });
				const device = /\[(\d+)\] Capture screen 0/.exec(listed.stderr ?? "")?.[1];
				if (device === undefined) throw new Error("ffmpeg finds no screen to capture");
				return new OwnScreen(undefined, input, true, fps => ["-f", "avfoundation", "-capture_cursor", "1", "-framerate", String(fps), "-i", `${device}:none`], () => MacInput.connect());
			}
			case "win32": {
				const input = await WindowsInput.connect();
				input.close();
				return new OwnScreen(undefined, input, true, fps => ["-f", "gdigrab", "-draw_mouse", "1", "-framerate", String(fps), "-i", "desktop"], () => WindowsInput.connect());
			}
			default:
				throw new Error(`sharing this screen is not supported on ${process.platform}`);
		}
	}

	stop(): void {
		// The user's screen: nothing of it is the share's to end.
	}
}
