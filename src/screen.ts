/**
 * The bot's shared screen on a call, streamed like a Meet screen share. Two sources, each on or off
 * on its own, and the stage shows one of them:
 *   browser  a headless Chromium the call owns, which omp's own browser tool drives through its
 *            stock CDP attach (`app: "<cdpUrl>"`). Capture is CDP `Page.startScreencast` (on a CDP
 *            connection of our own) of the tab the agent last opened or navigated, else the start page.
 *   desktop  the call desktop (desktop.ts, an Xvfb display) omp's `computer` helpers drive, grabbed
 *            whole with ffmpeg x11grab.
 * One ffmpeg encodes the shown source at a steady 15 fps into 1920x1080 H.264 access units for the
 * call's WebRTC leg: a fixed size (text stays legible, nothing scales down under load) at a 4 Mbps
 * target. Turning one source off never restarts the other. While the caller has control, their
 * input lands on the shown source (human-input.ts).
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Act, type ActResult, addressUrl, FRAME_WIDTH, parseKeys } from "./fast";
import { BrowserInputMapper, DesktopInput, type HumanInput } from "./human-input";

export const SCREEN_WIDTH = 1920;
export const SCREEN_HEIGHT = 1080;
export const SCREEN_FPS = 15;
/** Average rate x264 aims for; a still screen spends less, text in motion stays sharp up to the cap. */
const H264_KBPS = 4000;
const H264_MAX_KBPS = 6000;
/** Chromium prints its DevTools endpoint within this long, or the browser share fails. A cold
 *  Chromium on a network filesystem has taken over 15 s to page in. */
const LAUNCH_TIMEOUT_MS = 60_000;
/** A start tab with no screencast frame this long after the attach gets one screenshot instead. */
const FIRST_FRAME_MS = 300;
/** What the browser shows before the agent opens anything: a plain page, so the share has a frame. */
const START_PAGE = `data:text/html,${encodeURIComponent(
	'<!doctype html><title>Browser</title><body style="margin:0;height:100vh;display:grid;place-items:center;background:#202124;color:#9aa0a6;font:24px sans-serif">Browser ready</body>',
)}`;
const ACCESS_UNIT_DELIMITER = Buffer.from([0, 0, 0, 1, 9]);
const BLANK_URL = /^(about:blank|chrome:\/\/newtab\/?|chrome-search:|devtools:)/;
/** A pilot step's effect: a paint this long after an input, a navigation this long to start
 *  loading, then the page polled until it is interactive, for this long at most. */
const SETTLE_STEP_MS = 150;
const SETTLE_NAVIGATION_MS = 100;
const SETTLE_POLL_MS = 50;
const SETTLE_MAX_MS = 5_000;

function delay(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

/** What the call shows of the share: `screen {on, title, source}` on the bridge. */
export interface ScreenState {
	on: boolean;
	title: string;
	source: "browser" | "desktop";
}

export interface ScreenShareHandlers {
	state(state: ScreenState): void;
	h264(accessUnit: Buffer): void;
	/** A source stopped working (Chromium or ffmpeg died); the call goes on without it. */
	failed(source: ScreenSource, reason: string): void;
}

/** The Chromium a call launches: `URUN_LIVE_CHROMIUM`, else the newest Playwright Chromium, else one on PATH. */
export function findChromium(env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (env.URUN_LIVE_CHROMIUM) return fs.existsSync(env.URUN_LIVE_CHROMIUM) ? env.URUN_LIVE_CHROMIUM : undefined;
	const cache = env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), ".cache", "ms-playwright");
	let builds: string[] = [];
	try {
		builds = fs.readdirSync(cache).filter(name => /^chromium-\d+$/.test(name));
	} catch {
		// No Playwright browsers here.
	}
	builds.sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)));
	for (const build of builds) {
		for (const dir of ["chrome-linux-arm64", "chrome-linux64", "chrome-linux"]) {
			const chrome = path.join(cache, build, dir, "chrome");
			if (fs.existsSync(chrome)) return chrome;
		}
	}
	for (const name of ["chromium", "chromium-browser", "google-chrome-stable", "google-chrome"]) {
		const found = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout?.trim();
		if (found) return found;
	}
	return undefined;
}

/** Finished local copies of Chromium installs (copyChromium), by the install's binary. */
const localCopies = new Map<string, string>();
const copying = new Map<string, Promise<string | undefined>>();

/** The local copy of `chrome`, once copyChromium finished it. */
export function localChromium(chrome: string): string | undefined {
	return localCopies.get(chrome);
}

/**
 * Copies `chrome`'s install directory to local disk (the OS temp dir), once per install and
 * machine: on a network filesystem a cold Chromium can page in at about 27 MB/s, over 15 s for one
 * launch, while a local copy launches in about a second. It runs at call start, a file copy only
 * (no Chromium runs until the browser is turned on), and every bot on the machine reuses it.
 * Resolves to the local binary, or undefined when the copy failed (the install itself still
 * launches).
 */
export function copyChromium(chrome: string): Promise<string | undefined> {
	let copy = copying.get(chrome);
	if (!copy) {
		copy = copyInstall(chrome).then(
			local => {
				localCopies.set(chrome, local);
				return local;
			},
			() => undefined,
		);
		copying.set(chrome, copy);
	}
	return copy;
}

async function copyInstall(chrome: string): Promise<string> {
	const install = path.dirname(chrome);
	const stat = await fs.promises.stat(chrome);
	const key = `${createHash("sha256").update(install).digest("hex").slice(0, 16)}-${Math.trunc(stat.mtimeMs)}`;
	const root = path.join(os.tmpdir(), "urun-live-chromium");
	const target = path.join(root, key);
	const local = path.join(target, path.basename(chrome));
	if (fs.existsSync(local)) return local;
	await fs.promises.mkdir(root, { recursive: true });
	const staging = path.join(root, `.${key}-${process.pid}-${Date.now()}`);
	try {
		await fs.promises.cp(install, staging, { recursive: true });
		// Executables stay executable whatever the runtime's cp keeps.
		for (const entry of await fs.promises.readdir(install, { withFileTypes: true })) {
			if (entry.isFile()) await fs.promises.chmod(path.join(staging, entry.name), (await fs.promises.stat(path.join(install, entry.name))).mode);
		}
		await fs.promises.rename(staging, target);
	} catch (error) {
		await fs.promises.rm(staging, { recursive: true, force: true });
		// Another bot on the machine finished the same copy first.
		if (!fs.existsSync(local)) throw error;
	}
	return local;
}

/** Why the share cannot run here, or undefined when it can. */
export function screenShareProblem(env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (!findChromium(env)) return "no Chromium (set URUN_LIVE_CHROMIUM, or install Playwright's chromium)";
	if (spawnSync("sh", ["-c", "command -v ffmpeg"]).status !== 0) return "no ffmpeg on PATH";
	return undefined;
}

type CdpMessage = { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string; result?: unknown; error?: { message: string } };
type TargetInfo = { targetId: string; type: string; url: string; title: string };

/** A minimal CDP client over the browser's WebSocket. */
class Cdp {
	#socket: WebSocket;
	#next = 1;
	#pending = new Map<number, PromiseWithResolvers<unknown>>();

	private constructor(socket: WebSocket, onEvent: (message: CdpMessage) => void, onClose: () => void) {
		this.#socket = socket;
		socket.addEventListener("message", event => {
			let message: CdpMessage;
			try {
				message = JSON.parse(String(event.data)) as CdpMessage;
			} catch {
				return;
			}
			if (message.id === undefined) {
				onEvent(message);
				return;
			}
			const pending = this.#pending.get(message.id);
			this.#pending.delete(message.id);
			if (message.error) pending?.reject(new Error(message.error.message));
			else pending?.resolve(message.result);
		});
		socket.addEventListener("close", () => {
			for (const pending of this.#pending.values()) pending.reject(new Error("CDP connection closed"));
			this.#pending.clear();
			onClose();
		});
	}

	static async connect(url: string, onEvent: (message: CdpMessage) => void, onClose: () => void): Promise<Cdp> {
		const socket = new WebSocket(url);
		const opened = Promise.withResolvers<void>();
		socket.addEventListener("open", () => opened.resolve(), { once: true });
		socket.addEventListener("error", () => opened.reject(new Error(`CDP connection to ${url} failed`)), { once: true });
		await opened.promise;
		return new Cdp(socket, onEvent, onClose);
	}

	send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
		const id = this.#next++;
		const pending = Promise.withResolvers<unknown>();
		this.#pending.set(id, pending);
		this.#socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
		return pending.promise;
	}

	close(): void {
		this.#socket.close();
	}
}

/** Splits an Annex-B stream into access units at x264's access unit delimiters (`aud=1`). */
export class AccessUnitSplitter {
	#buffer: Buffer = Buffer.alloc(0);

	push(chunk: Buffer): Buffer[] {
		this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : chunk;
		const units: Buffer[] = [];
		for (let next = this.#buffer.indexOf(ACCESS_UNIT_DELIMITER, 1); next > 0; next = this.#buffer.indexOf(ACCESS_UNIT_DELIMITER, 1)) {
			units.push(this.#buffer.subarray(0, next));
			this.#buffer = this.#buffer.subarray(next);
		}
		return units;
	}
}

/** ffmpeg arguments: MJPEG frames in at 15 fps (or X display `display` grabbed), H.264 access units out on stdout. */
export function encoderArgs(display?: string): string[] {
	// No probing: the input is known, and probing would hold the first frames for seconds.
	const source = display
		? ["-f", "x11grab", "-draw_mouse", "1", "-framerate", String(SCREEN_FPS), "-video_size", `${SCREEN_WIDTH}x${SCREEN_HEIGHT}`, "-i", display]
		: ["-f", "image2pipe", "-c:v", "mjpeg", "-framerate", String(SCREEN_FPS), "-i", "-"];
	return [
		"-loglevel", "error", "-probesize", "32", "-analyzeduration", "0", "-fflags", "nobuffer", ...source,
		"-vf", `scale=${SCREEN_WIDTH}:${SCREEN_HEIGHT}:force_original_aspect_ratio=decrease,pad=${SCREEN_WIDTH}:${SCREEN_HEIGHT}:(ow-iw)/2:(oh-ih)/2,format=yuv420p`,
		"-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-profile:v", "baseline", "-level", "4.1",
		"-threads", "2", "-b:v", `${H264_KBPS}k`, "-maxrate", `${H264_MAX_KBPS}k`, "-bufsize", `${H264_MAX_KBPS}k`,
		"-g", String(SCREEN_FPS * 2), "-bf", "0", "-x264-params", "aud=1:repeat-headers=1",
		"-flush_packets", "1", "-f", "h264", "pipe:1",
	];
}

/** The page target to show: the newest one opened or navigated off a blank page, else the newest page. */
export function pickActive(targets: ReadonlyMap<string, TargetInfo>, order: readonly string[]): TargetInfo | undefined {
	let fallback: TargetInfo | undefined;
	for (let i = order.length - 1; i >= 0; i--) {
		const target = targets.get(order[i]);
		if (!target || target.type !== "page") continue;
		if (!BLANK_URL.test(target.url)) return target;
		fallback ??= target;
	}
	return fallback;
}

/** Where the stage's picture comes from: the call's Chromium, or the call desktop's X display. */
export type ScreenSource = "browser" | "desktop";

export class ScreenShare {
	#handlers: ScreenShareHandlers;
	#chrome: ChildProcess | undefined;
	#profile: string | undefined;
	#cdp: Cdp | undefined;
	#cdpUrl: string | undefined;
	/** Bumped by every browser start and stop: a launch that finds it changed was stopped meanwhile. */
	#browserGeneration = 0;
	#targets = new Map<string, TargetInfo>();
	/** Target ids, least recently opened or navigated first. */
	#order: string[] = [];
	#active: { targetId: string; sessionId: string } | undefined;
	#attaching: string | undefined;
	/** The call desktop's X display, while the desktop source is on. */
	#display: string | undefined;
	#shown: ScreenSource | undefined;
	#state: ScreenState = { on: false, title: "", source: "browser" };
	#encoder: ChildProcess | undefined;
	/** What the running encoder reads: "browser", or the display it grabs. */
	#encoderInput: string | undefined;
	#latest: Buffer | undefined;
	#latestSession: string | undefined;
	#tick: ReturnType<typeof setInterval> | undefined;
	#stopped = false;
	#units = 0;
	#firstUnitAt = 0;
	#capturedFrames = 0;
	/** The shown tab's viewport in CSS pixels, from its screencast frames: where the caller's points land. */
	#viewport = { width: SCREEN_WIDTH, height: SCREEN_HEIGHT };
	#browserInput = new BrowserInputMapper();
	/** The caller's input on the call desktop, connected on its first use, for display `display`. */
	#desktopInput: { display: string; input: Promise<DesktopInput> } | undefined;
	/** The caller's input lands in the order sent, whatever each step awaits. */
	#inputQueue: Promise<void> = Promise.resolve();
	/** The fast pilot's emulated address bar: what it typed since Ctrl+L, while one is open. */
	#address: string | undefined;

	constructor(handlers: ScreenShareHandlers) {
		this.#handlers = handlers;
	}

	/** omp's browser tool attaches here: `browser` open with `app: <cdpUrl>`. */
	get cdpUrl(): string | undefined {
		return this.#cdpUrl;
	}

	get on(): boolean {
		return this.#state.on;
	}

	get shown(): ScreenSource | undefined {
		return this.#shown;
	}

	/** Frames the browser painted, H.264 units sent, and their rate since the share went on. */
	get stats(): { captured: number; sent: number; fps: number } {
		const seconds = this.#firstUnitAt ? (Date.now() - this.#firstUnitAt) / 1000 : 0;
		return { captured: this.#capturedFrames, sent: this.#units, fps: seconds > 1 ? (this.#units - 1) / seconds : 0 };
	}

	/** Launches the call's headless Chromium (`chrome`) and shows it: the start page at once, then the
	 *  tab the agent last opened or navigated. Resolves once omp's browser tool can attach. */
	async startBrowser(chrome: string): Promise<void> {
		if (this.#stopped) throw new Error("the share stopped");
		this.stopBrowser();
		const generation = ++this.#browserGeneration;
		const profile = fs.mkdtempSync(path.join(os.tmpdir(), "urun-live-screen-"));
		this.#profile = profile;
		const wsUrl = await this.#launch(chrome, profile);
		if (generation !== this.#browserGeneration) throw new Error("the browser share stopped while starting");
		const cdp = await Cdp.connect(
			wsUrl,
			message => {
				if (cdp === this.#cdp) this.#onCdp(message);
			},
			() => {
				if (cdp === this.#cdp) this.#browserFailed("the shared browser closed");
			},
		);
		if (generation !== this.#browserGeneration) {
			cdp.close();
			throw new Error("the browser share stopped while starting");
		}
		this.#cdp = cdp;
		this.#cdpUrl = `http://${new URL(wsUrl).host}`;
		await cdp.send("Target.setDiscoverTargets", { discover: true });
		this.#shown = "browser";
		this.#present();
	}

	/** Closes the call's Chromium; the desktop, when on, takes the stage. */
	stopBrowser(): void {
		this.#browserGeneration += 1;
		const cdp = this.#cdp;
		this.#cdp = undefined;
		cdp?.close();
		const chrome = this.#chrome;
		const profile = this.#profile;
		this.#chrome = undefined;
		this.#profile = undefined;
		// The profile goes once Chromium is gone: a dying Chromium still writes to it.
		const removeProfile = () => {
			if (profile) fs.rm(profile, { recursive: true, force: true, maxRetries: 3 }, () => {});
		};
		if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
			chrome.once("exit", removeProfile);
			chrome.kill("SIGKILL");
		} else removeProfile();
		this.#cdpUrl = undefined;
		this.#targets.clear();
		this.#order = [];
		this.#active = undefined;
		this.#attaching = undefined;
		this.#latest = undefined;
		this.#latestSession = undefined;
		if (this.#shown === "browser") {
			this.#shown = this.#display ? "desktop" : undefined;
			this.#present();
		}
	}

	/** The desktop source on, at X display `display`, and shown at once; or off (undefined), and the
	 *  browser, when on, takes the stage. */
	setDisplay(display: string | undefined): void {
		this.#display = display;
		if (display !== this.#desktopInput?.display) this.#closeDesktopInput();
		if (display) this.#shown = "desktop";
		else if (this.#shown === "desktop") this.#shown = this.#cdp ? "browser" : undefined;
		this.#present();
	}

	/** Puts `source` on the stage, when it is on (the agent just used it). */
	show(source: ScreenSource): void {
		if (source === this.#shown || (source === "desktop" ? !this.#display : !this.#cdp)) return;
		this.#shown = source;
		this.#present();
	}

	/** The caller's input (they have control) on the shown source. */
	input(input: HumanInput): void {
		const run = async (): Promise<void> => {
			if (this.#shown === "browser") {
				const cdp = this.#cdp;
				const sessionId = this.#active?.sessionId;
				if (!cdp || !sessionId) return;
				for (const { method, params } of this.#browserInput.commands(input, this.#viewport.width, this.#viewport.height)) {
					await cdp.send(method, params, sessionId);
				}
			} else if (this.#shown === "desktop" && this.#display) {
				const display = this.#display;
				if (this.#desktopInput?.display !== display) {
					this.#closeDesktopInput();
					this.#desktopInput = { display, input: DesktopInput.connect(display) };
				}
				const desktop = await this.#desktopInput.input;
				await desktop.apply(input);
			}
		};
		this.#inputQueue = this.#inputQueue.then(run).catch(() => {
			// A dropped connection retries on the next input; one lost event is the caller's to redo.
			this.#closeDesktopInput();
		});
	}

	/** A still of the shown source as JPEG (base64), for the agent to see what the caller did. */
	async snapshot(): Promise<string | undefined> {
		if (this.#shown === "browser") {
			const cdp = this.#cdp;
			const sessionId = this.#active?.sessionId;
			if (!cdp || !sessionId) return undefined;
			const { data } = (await cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 80 }, sessionId)) as { data: string };
			return data;
		}
		if (this.#shown !== "desktop" || !this.#display) return undefined;
		const args = ["-loglevel", "error", "-f", "x11grab", "-video_size", `${SCREEN_WIDTH}x${SCREEN_HEIGHT}`, "-i", this.#display, "-frames:v", "1", "-f", "image2pipe", "-c:v", "mjpeg", "-q:v", "4", "-"];
		const child = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "ignore"] });
		const chunks: Buffer[] = [];
		child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
		const done = Promise.withResolvers<number | null>();
		child.on("exit", done.resolve);
		child.on("error", () => done.resolve(null));
		return (await done.promise) === 0 && chunks.length ? Buffer.concat(chunks).toString("base64") : undefined;
	}

	/** The shared browser's tab as the fast pilot sees it: JPEG (base64), its viewport scaled to
	 *  FRAME_WIDTH wide. Undefined while no tab is attached. */
	async pilotFrame(): Promise<string | undefined> {
		const page = this.#page();
		if (!page) return undefined;
		const metrics = (await page.send("Page.getLayoutMetrics")) as { cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number } };
		const view = metrics.cssVisualViewport;
		const clip = { x: view.pageX, y: view.pageY, width: view.clientWidth, height: view.clientHeight, scale: FRAME_WIDTH / view.clientWidth };
		const { data } = (await page.send("Page.captureScreenshot", { format: "jpeg", quality: 70, clip })) as { data: string };
		return data;
	}

	/** One fast-pilot step on the shared browser's tab (fast.ts); resolves once the page settled. */
	async act(act: Act): Promise<ActResult> {
		const started = Date.now();
		const page = this.#page();
		if (!page) return { ok: false, error: "no shared browser tab", ms: 0 };
		this.show("browser");
		const fail = (error: string): ActResult => ({ ok: false, error, ms: Date.now() - started });
		const scale = this.#viewport.width / FRAME_WIDTH;
		const point = async (): Promise<{ x: number; y: number } | string> => {
			if (act.target?.css) {
				const expression = `(() => { const el = document.querySelector(${JSON.stringify(act.target.css)}); if (!el) return null; el.scrollIntoView({ block: "center", inline: "center" }); const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`;
				const { result } = (await page.send("Runtime.evaluate", { expression, returnByValue: true })) as { result: { value: [number, number] | null } };
				if (result.value) return { x: result.value[0], y: result.value[1] };
				if (act.x === undefined || act.y === undefined) return `no element matches ${act.target.css}`;
			} else if (act.target?.ax_ref) return "ax_ref targets are not supported in the browser; use css or x,y";
			if (act.x === undefined || act.y === undefined) return { x: this.#viewport.width / 2, y: this.#viewport.height / 2 };
			return { x: act.x * scale, y: act.y * scale };
		};
		const mouse = (type: string, x: number, y: number, extra: Record<string, unknown> = {}) => page.send("Input.dispatchMouseEvent", { type, x, y, ...extra });
		const press = async (x: number, y: number, button: "left" | "right", clickCount: number): Promise<void> => {
			await mouse("mouseMoved", x, y);
			for (let count = 1; count <= clickCount; count++) {
				await mouse("mousePressed", x, y, { button, buttons: button === "left" ? 1 : 2, clickCount: count });
				await mouse("mouseReleased", x, y, { button, buttons: 0, clickCount: count });
			}
		};
		let navigated = false;
		try {
			if (act.kind !== "type" && act.kind !== "key") this.#address = undefined;
			switch (act.kind) {
				case "click":
				case "double_click":
				case "right_click":
				case "move": {
					const at = await point();
					if (typeof at === "string") return fail(at);
					if (act.kind === "move") await mouse("mouseMoved", at.x, at.y);
					else await press(at.x, at.y, act.kind === "right_click" ? "right" : "left", act.kind === "double_click" ? 2 : 1);
					break;
				}
				case "drag": {
					const points = act.path?.map(([x, y]) => ({ x: x * scale, y: y * scale })) ?? [];
					if (!points.length && act.x !== undefined && act.y !== undefined) {
						points.push({ x: act.x * scale, y: act.y * scale }, { x: (act.x + (act.dx ?? 0)) * scale, y: (act.y + (act.dy ?? 0)) * scale });
					}
					const [first, ...rest] = points;
					if (!first || !rest.length) return fail("drag needs at least two points");
					await mouse("mouseMoved", first.x, first.y);
					await mouse("mousePressed", first.x, first.y, { button: "left", buttons: 1, clickCount: 1 });
					for (const p of rest) await mouse("mouseMoved", p.x, p.y, { button: "left", buttons: 1 });
					const last = rest[rest.length - 1];
					await mouse("mouseReleased", last.x, last.y, { button: "left", buttons: 0, clickCount: 1 });
					break;
				}
				case "scroll": {
					const at = await point();
					if (typeof at === "string") return fail(at);
					await mouse("mouseWheel", at.x, at.y, { deltaX: act.dx ?? 0, deltaY: act.dy ?? 0 });
					break;
				}
				case "type": {
					const text = act.text ?? "";
					if (this.#address !== undefined) this.#address += text;
					else {
						if (act.target?.css || act.x !== undefined) {
							const at = await point();
							if (typeof at === "string") return fail(at);
							await press(at.x, at.y, "left", 1);
						}
						await page.send("Input.insertText", { text });
					}
					break;
				}
				case "key": {
					const chords = parseKeys(act.keys ?? "");
					if (typeof chords === "string") return fail(chords);
					for (const chord of chords) {
						// The headless tab has no address bar: Ctrl+L, Alt+D and F6 open an emulated one,
						// which the typed text fills and Enter opens.
						const focusAddress = (chord.mods === 2 && chord.key.toLowerCase() === "l") || (chord.mods === 1 && chord.key.toLowerCase() === "d") || (chord.mods === 0 && chord.key === "F6");
						if (focusAddress) {
							this.#address = "";
							continue;
						}
						if (this.#address !== undefined) {
							if (chord.key === "Enter" && chord.mods === 0) {
								const typed = this.#address.trim();
								this.#address = undefined;
								if (!typed) return fail("the address bar is empty");
								const url = addressUrl(typed);
								const { errorText } = (await page.send("Page.navigate", { url })) as { errorText?: string };
								if (errorText) return fail(`${url}: ${errorText}`);
								navigated = true;
								continue;
							}
							if (chord.key === "Escape") {
								this.#address = undefined;
								continue;
							}
							if (chord.key === "Backspace") {
								this.#address = this.#address.slice(0, -1);
								continue;
							}
							if (chord.mods === 2 && chord.key.toLowerCase() === "a") continue;
							if (chord.text) {
								this.#address += chord.text;
								continue;
							}
							this.#address = undefined;
						}
						for (const modifier of chord.modifiers) {
							await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: modifier.key, code: modifier.code, windowsVirtualKeyCode: modifier.vk, modifiers: chord.mods });
						}
						const base = { key: chord.key, code: chord.code, windowsVirtualKeyCode: chord.vk, nativeVirtualKeyCode: chord.vk, modifiers: chord.mods };
						await page.send("Input.dispatchKeyEvent", { type: chord.text ? "keyDown" : "rawKeyDown", ...base, ...(chord.text ? { text: chord.text, unmodifiedText: chord.text } : {}) });
						await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
						for (const modifier of chord.modifiers.toReversed()) {
							await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: modifier.key, code: modifier.code, windowsVirtualKeyCode: modifier.vk, modifiers: 0 });
						}
					}
					break;
				}
			}
			await this.#settle(navigated);
		} catch (error) {
			return fail(error instanceof Error ? error.message : String(error));
		}
		return { ok: true, ms: Date.now() - started };
	}

	/** Waits for the step's effect: a navigation it started loads (to interactive), a paint lands. */
	async #settle(navigated: boolean): Promise<void> {
		const deadline = Date.now() + SETTLE_MAX_MS;
		await delay(navigated ? SETTLE_NAVIGATION_MS : SETTLE_STEP_MS);
		while (Date.now() < deadline) {
			const page = this.#page();
			if (!page) return;
			const state = await page
				.send("Runtime.evaluate", { expression: "document.readyState", returnByValue: true })
				.then(reply => (reply as { result: { value: string } }).result.value)
				.catch(() => "loading");
			if (state !== "loading") return;
			await delay(SETTLE_POLL_MS);
		}
	}

	/** CDP on the shared browser's attached tab. */
	#page(): { send(method: string, params?: Record<string, unknown>): Promise<unknown> } | undefined {
		const cdp = this.#cdp;
		const sessionId = this.#active?.sessionId;
		if (!cdp || !sessionId) return undefined;
		return { send: (method, params = {}) => cdp.send(method, params, sessionId) };
	}

	#closeDesktopInput(): void {
		const desktop = this.#desktopInput;
		this.#desktopInput = undefined;
		desktop?.input.then(input => input.close()).catch(() => {});
	}
	stop(): void {
		if (this.#stopped) return;
		this.stopBrowser();
		this.#display = undefined;
		this.#closeDesktopInput();
		this.#shown = undefined;
		this.#stopEncoder();
		this.#stopped = true;
		if (this.#state.on) this.#setState({ ...this.#state, on: false });
	}

	#launch(chrome: string, profile: string): Promise<string> {
		const args = [
			"--headless=new",
			"--remote-debugging-port=0",
			`--user-data-dir=${profile}`,
			`--window-size=${SCREEN_WIDTH},${SCREEN_HEIGHT}`,
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-dev-shm-usage",
			"--hide-scrollbars",
			"--mute-audio",
			// As Playwright does: pods have no user namespaces for Chromium's sandbox, and its renderers die without one.
			"--no-sandbox",
			START_PAGE,
		];
		const child = spawn(chrome, args, { stdio: ["ignore", "ignore", "pipe"] });
		this.#chrome = child;
		const ready = Promise.withResolvers<string>();
		let log = "";
		const timer = setTimeout(() => {
			ready.reject(new Error(`Chromium printed no DevTools endpoint in ${LAUNCH_TIMEOUT_MS / 1000}s`));
			child.kill("SIGKILL");
		}, LAUNCH_TIMEOUT_MS);
		child.stderr?.on("data", (data: Buffer) => {
			log = (log + data.toString()).slice(-4096);
			const match = /DevTools listening on (ws:\/\/\S+)/.exec(log);
			if (match) ready.resolve(match[1]);
		});
		child.on("exit", code => {
			ready.reject(new Error(`Chromium exited (${code}): ${log.trim().split("\n").slice(-3).join(" | ")}`));
			if (this.#chrome === child && this.#cdp) this.#browserFailed(`the shared browser exited (${code})`);
		});
		child.on("error", error => ready.reject(error));
		return ready.promise.finally(() => clearTimeout(timer));
	}

	#onCdp(message: CdpMessage): void {
		const params = message.params ?? {};
		switch (message.method) {
			case "Target.targetCreated":
			case "Target.targetInfoChanged": {
				const info = params.targetInfo as TargetInfo;
				const before = this.#targets.get(info.targetId);
				this.#targets.set(info.targetId, info);
				// A new tab, or a navigation, makes the tab the one shown; a title change alone does not.
				if (!before || before.url !== info.url) {
					this.#order = [...this.#order.filter(id => id !== info.targetId), info.targetId];
				}
				this.#present();
				break;
			}
			case "Target.targetDestroyed": {
				const targetId = params.targetId as string;
				this.#targets.delete(targetId);
				this.#order = this.#order.filter(id => id !== targetId);
				if (this.#active?.targetId === targetId) this.#active = undefined;
				this.#present();
				break;
			}
			case "Page.screencastFrame": {
				if (!message.sessionId || message.sessionId !== this.#active?.sessionId) return;
				void this.#cdp?.send("Page.screencastFrameAck", { sessionId: params.sessionId }, message.sessionId).catch(() => {});
				this.#latest = Buffer.from(String(params.data), "base64");
				this.#latestSession = message.sessionId;
				this.#capturedFrames += 1;
				const metadata = params.metadata as { deviceWidth?: number; deviceHeight?: number } | undefined;
				if (metadata?.deviceWidth && metadata.deviceHeight) this.#viewport = { width: metadata.deviceWidth, height: metadata.deviceHeight };
				break;
			}
			default:
				break;
		}
	}

	/** Puts the shown source on the stage: the share's state, the encoder's input, and the browser's capture. */
	#present(): void {
		if (this.#stopped) return;
		const target = this.#cdp ? pickActive(this.#targets, this.#order) : undefined;
		// The capture follows the browser's tab whichever source is shown, so a switch back has a frame.
		if (target && this.#active?.targetId !== target.targetId && this.#attaching !== target.targetId) void this.#attach(target.targetId);
		const shown = this.#shown;
		if (!shown) {
			this.#stopEncoder();
			if (this.#state.on) this.#setState({ ...this.#state, on: false });
			return;
		}
		const title = shown === "desktop" ? "Desktop" : !target || target.url === START_PAGE ? "Browser" : target.title || target.url;
		const source = shown;
		if (!this.#state.on || title !== this.#state.title || source !== this.#state.source) this.#setState({ on: true, title, source });
		const input = shown === "desktop" ? this.#display : "browser";
		if (!this.#encoder || input !== this.#encoderInput) this.#startEncoder();
	}

	async #attach(targetId: string): Promise<void> {
		const cdp = this.#cdp;
		if (!cdp) return;
		this.#attaching = targetId;
		try {
			const { sessionId } = (await cdp.send("Target.attachToTarget", { targetId, flatten: true })) as { sessionId: string };
			if (this.#attaching !== targetId || cdp !== this.#cdp) {
				await cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
				return;
			}
			const previous = this.#active;
			this.#active = { targetId, sessionId };
			if (previous) void cdp.send("Target.detachFromTarget", { sessionId: previous.sessionId }).catch(() => {});
			// A page at the window's size still shares fine, letterboxed.
			await this.#fitViewport(cdp, targetId, sessionId).catch(() => {});
			await cdp.send("Page.startScreencast", { format: "jpeg", quality: 80, maxWidth: SCREEN_WIDTH, maxHeight: SCREEN_HEIGHT }, sessionId);
			// A still page may paint no screencast frame: one screenshot gives the share its first.
			setTimeout(() => {
				if (this.#active?.sessionId !== sessionId || this.#latestSession === sessionId) return;
				cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 80 }, sessionId)
					.then(shot => {
						if (this.#active?.sessionId !== sessionId || this.#latestSession === sessionId) return;
						const { data } = shot as { data: string }; // Page.captureScreenshot's result
						this.#latest = Buffer.from(data, "base64");
						this.#latestSession = sessionId;
					})
					.catch(() => {});
			}, FIRST_FRAME_MS);
		} catch {
			// The tab closed while attaching; the next target event picks another.
		} finally {
			if (this.#attaching === targetId) this.#attaching = undefined;
		}
	}

	/** Sizes the tab's window so its page is 1920x1080: headless Chromium keeps part of the window for
	 *  a toolbar it never draws (143 px on Chromium 160), and omp's CDP attach leaves the viewport to the window. */
	async #fitViewport(cdp: Cdp, targetId: string, sessionId: string): Promise<void> {
		const { result } = (await cdp.send("Runtime.evaluate", { expression: "[outerWidth - innerWidth, outerHeight - innerHeight]", returnByValue: true }, sessionId)) as { result: { value: [number, number] } };
		const [chromeWidth, chromeHeight] = result.value;
		const { windowId } = (await cdp.send("Browser.getWindowForTarget", { targetId })) as { windowId: number };
		await cdp.send("Browser.setWindowBounds", { windowId, bounds: { width: SCREEN_WIDTH + chromeWidth, height: SCREEN_HEIGHT + chromeHeight } });
	}

	#setState(state: ScreenState): void {
		this.#state = state;
		this.#handlers.state(state);
	}

	#startEncoder(): void {
		this.#stopEncoder();
		const display = this.#shown === "desktop" ? this.#display : undefined;
		const source: ScreenSource = display ? "desktop" : "browser";
		const child = spawn("ffmpeg", encoderArgs(display), { stdio: [display ? "ignore" : "pipe", "pipe", "pipe"] });
		this.#encoder = child;
		this.#encoderInput = display ?? "browser";
		const h264 = new AccessUnitSplitter();
		child.stdout?.on("data", (chunk: Buffer) => {
			const units = h264.push(chunk);
			for (const unit of units) {
				if (child !== this.#encoder) return;
				if (!this.#firstUnitAt) this.#firstUnitAt = Date.now();
				this.#units += 1;
				this.#handlers.h264(unit);
			}
		});
		let log = "";
		child.stderr?.on("data", (data: Buffer) => {
			log = (log + data.toString()).slice(-2048);
		});
		child.stdin?.on("error", () => {});
		child.on("exit", code => {
			if (child !== this.#encoder || this.#stopped) return;
			this.#stopEncoder();
			this.#handlers.failed(source, `ffmpeg exited (${code}): ${log.trim()}`);
		});
		let busy = false;
		child.stdin?.on("drain", () => {
			busy = false;
		});
		// A steady rate whatever the page paints: a still page repeats its last frame (x11grab paces itself).
		if (display) return;
		this.#tick = setInterval(() => {
			if (!this.#latest || busy || child !== this.#encoder) return;
			busy = child.stdin?.write(this.#latest) === false;
		}, 1000 / SCREEN_FPS);
	}

	#stopEncoder(): void {
		clearInterval(this.#tick);
		this.#tick = undefined;
		const encoder = this.#encoder;
		this.#encoder = undefined;
		this.#encoderInput = undefined;
		encoder?.stdin?.end();
		encoder?.kill();
	}

	/** The browser died: it is off, and the controller hears it. */
	#browserFailed(reason: string): void {
		if (this.#stopped) return;
		this.stopBrowser();
		this.#handlers.failed("browser", reason);
	}
}
