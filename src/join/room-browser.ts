/**
 * The meeting browser: headed Chromium on Xvfb in a uRun sandbox, created with the caller's own uRun key on
 * the nearest hub, from a snapshot this extension bakes once per key and hub (Chrome for Testing with
 * its libraries and fonts on the hub's `base` template). Chromium runs with --remote-debugging-pipe,
 * its fds 3 and 4 on the sandbox command's stdin and stdout, so CDP rides the hub's command stream:
 * no port is exposed, and the browser dies with its sandbox. The browser's 1-1.5 GiB lives there;
 * this process only carries the pipe.
 *
 * Baking takes a few minutes, so the first call this extension starts bakes in the background when no
 * snapshot is recorded (`<agentDir>/urun-live/join-browser.json`); a join with none bakes and waits.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type * as E2b from "e2b";
import type { Sandbox as E2bSandbox } from "e2b";
import type { Page } from "playwright-core";
import { CdpRelay } from "./cdp-relay";
import { TAILNET_CHROME_FLAGS, TAILNET_KEY_PATH, tailnetUp } from "./tailnet";

export const JOIN_HUBS = ["https://hub.lax.prod.cloud.urun.sh", "https://hub.east.prod.cloud.urun.sh"];
/** Bumped when the bake changes: an image recorded by an older bake is baked again. */
const BAKE_VERSION = 2;
const BASE_TEMPLATE = "base";
const SNAPSHOT_NAME = "urun-live-join-browser";
export const CHROME = "/usr/local/bin/urun-join-chrome";
const NODE_VERSION = "24.11.1";
const PLAYWRIGHT_VERSION = "1.57.0";
const BAKE_HOLD_MS = 30 * 60_000;
const INSTALL_TIMEOUT_MS = 15 * 60_000;
/** create_snapshot returns at once but the save takes minutes; creates from it are refused until then. */
const SNAPSHOT_WAIT_MS = 20 * 60_000;
/** A browser sandbox outlives a lost keepalive by this long, then the hub kills it. */
const HOLD_MS = 10 * 60_000;
const KEEPALIVE_MS = 60_000;
/** A cold hub answers 504 "still being established" while a node boots. */
const CREATE_RETRY_MS = 30_000;
/** A bake lock older than this was left by a process that died mid-bake. */
const STALE_LOCK_MS = 45 * 60_000;
const HUB_PING_MS = 3_000;
/** Installing tailscale and joining the tailnet; `tailscale up` itself gives up after 60 s. */
const TAILNET_UP_TIMEOUT_MS = 120_000;

const INSTALL = [
	"set -e",
	"export DEBIAN_FRONTEND=noninteractive PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright",
	'ARCH=$(uname -m | sed "s/x86_64/x64/;s/aarch64/arm64/")',
	`NODE_DIR=/opt/node-v${NODE_VERSION}-linux-$ARCH`,
	'export PATH="$NODE_DIR/bin:$PATH"',
	// The template's apt carries main only, unpatched; playwright's library and font list needs universe and updates.
	"printf 'deb http://archive.ubuntu.com/ubuntu noble main universe\\ndeb http://archive.ubuntu.com/ubuntu noble-updates main universe\\ndeb http://security.ubuntu.com/ubuntu noble-security main universe\\n' > /etc/apt/sources.list.d/urun-join-universe.list",
	// The template has no curl; playwright's --with-deps runs apt-get update again for its own list.
	// Chromium runs headed on Xvfb, driven by xdotool (XTEST), as Vexa's guest joins do: Meet refuses headless guests.
	"apt-get update -qq && apt-get install -y -qq --no-install-recommends curl ca-certificates xvfb xdotool >/dev/null",
	`curl -fsSL https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-$ARCH.tar.gz | tar xz -C /opt`,
	`"$NODE_DIR/bin/npx" -y playwright@${PLAYWRIGHT_VERSION} install --with-deps chromium >/tmp/pw-install.log 2>&1 || (tail -20 /tmp/pw-install.log; exit 1)`,
	`ln -sf "$(ls -d /opt/ms-playwright/chromium-*/chrome-linux*/chrome | head -1)" ${CHROME}`,
	'rm -rf "$NODE_DIR" /root/.npm',
].join("\n");
/** Chromium starts headless as the sandbox user and renders a page: its libraries and fonts load; Xvfb and xdotool are there. */
const CHECK = `command -v Xvfb xdotool >/dev/null && ${CHROME} --version && timeout 60 ${CHROME} --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage --dump-dom 'data:text/html,<p>join-bake-ok</p>' 2>/tmp/bake-check.log | grep -o join-bake-ok || (grep -m5 -E 'FATAL|ERROR' /tmp/bake-check.log; exit 1)`;

const DISPLAY = ":99";
const SCREEN = { width: 1280, height: 800 };
/** Vexa's guest-join set (core/meetings/modules/join/src/browser-args.ts and remote-browser/src/args.ts),
 *  plus the CDP pipe and fake devices. Their --incognito is the room's own off-the-record context
 *  (connectOverCDP's newContext). Deliberately absent, as Meet reads them as a bot: headless,
 *  --enable-automation, --ignore-certificate-errors, --disable-web-security. */
const CHROME_FLAGS = [
	"--remote-debugging-pipe",
	"--user-data-dir=/tmp/urun-join-profile",
	"--no-first-run",
	"--no-default-browser-check",
	"--no-sandbox",
	"--disable-dev-shm-usage",
	"--disable-blink-features=AutomationControlled",
	"--disable-infobars",
	"--disable-gpu",
	"--in-process-gpu",
	"--disable-features=IsolateOrigins,site-per-process,VizDisplayCompositor",
	"--disable-site-isolation-trials",
	"--password-store=basic",
	"--disable-background-timer-throttling",
	"--disable-renderer-backgrounding",
	"--disable-backgrounding-occluded-windows",
	// The page's mic is ours (page-media.ts); the fake devices only get a client past its permission and device checks.
	"--use-fake-ui-for-media-stream",
	"--use-fake-device-for-media-stream",
	"--autoplay-policy=no-user-gesture-required",
	`--window-size=${SCREEN.width},${SCREEN.height}`,
	"--window-position=0,0",
	"--lang=en-US",
	"--accept-lang=en-US,en",
	"about:blank",
];
/** Xvfb, then Chromium on it with its CDP pipe on the command's stdin and stdout, its own output in a log. */
export function chromeCommand(extraFlags: readonly string[] = []): string {
	return [
		`Xvfb ${DISPLAY} -screen 0 ${SCREEN.width}x${SCREEN.height}x24 -ac -nolisten tcp </dev/null >/tmp/xvfb.log 2>&1 &`,
		`for i in $(seq 40); do [ -e /tmp/.X11-unix/X${DISPLAY.slice(1)} ] && break; sleep 0.25; done;`,
		`DISPLAY=${DISPLAY} exec ${CHROME} ${[...extraFlags, ...CHROME_FLAGS].join(" ")} 3<&0 4>&1 1>/dev/null 2>>/tmp/chrome.log`,
	].join(" ");
}

/** A shell word. */
function quoted(text: string): string {
	return `'${text.replaceAll("'", "'\\''")}'`;
}

export interface BrowserImage {
	version: number;
	hub: string;
	snapshotId: string;
	bakedAt: string;
}

export function imageFile(agentDir: string): string {
	return path.join(agentDir, "urun-live", "join-browser.json");
}

/** The recorded image, or undefined when there is none from the current bake. */
export function readImage(file: string): BrowserImage | undefined {
	try {
		const image = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<BrowserImage>;
		if (image.version !== BAKE_VERSION || typeof image.hub !== "string" || typeof image.snapshotId !== "string") return undefined;
		return image as BrowserImage;
	} catch {
		return undefined;
	}
}

function writeImage(file: string, image: BrowserImage): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(image, null, 2)}\n`);
	fs.renameSync(tmp, file);
}

const sdkOptions = (apiKey: string, hub: string) => ({ apiKey, apiUrl: hub, domain: new URL(hub).hostname.replace(/^hub\./, "") });

async function ping(hub: string): Promise<number> {
	const started = performance.now();
	try {
		const response = await fetch(`${hub}/health`, { signal: AbortSignal.timeout(HUB_PING_MS) });
		await response.arrayBuffer();
		return performance.now() - started;
	} catch {
		return Infinity;
	}
}

/** The hub with the shortest round trip from here (best of two), the first when none answers. */
export async function nearestHub(hubs: readonly string[] = JOIN_HUBS): Promise<string> {
	if (hubs.length === 1) return hubs[0];
	const trips = await Promise.all(hubs.map(async hub => Math.min(await ping(hub), await ping(hub))));
	return hubs[trips.reduce((at, ms, i) => (ms < trips[at] ? i : at), 0)];
}

/** `create` until the hub answers, through a cold node's 504 "still being" for up to `waitMs`. */
async function createRetrying(create: () => Promise<E2bSandbox>, waitMs: number, retryOn: (error: Error) => boolean): Promise<E2bSandbox> {
	const deadline = Date.now() + waitMs;
	for (;;) {
		try {
			return await create();
		} catch (error) {
			if (!(error instanceof Error) || !retryOn(error) || Date.now() > deadline) throw error;
			await new Promise(resolve => setTimeout(resolve, 2_000));
		}
	}
}

const stillBeing = (error: Error) => /still being/i.test(error.message);

async function check(sandbox: E2bSandbox, what: string): Promise<string> {
	const result = await sandbox.commands.run(CHECK, { timeoutMs: 90_000 }).catch((error: { stdout?: string; message?: string }) => {
		throw new Error(`Chromium check failed in ${what}: ${(error.stdout ?? error.message ?? "").slice(-1500)}`);
	});
	const lines = result.stdout.trim().split("\n");
	if (lines.at(-1) !== "join-bake-ok") throw new Error(`Chromium check failed in ${what}: ${lines.join(" | ")}`);
	return lines[0];
}

/**
 * Bakes the browser image on the nearest hub and records it in `file`: one throwaway sandbox installs
 * Chrome for Testing as root and is snapshotted; the image is recorded only once a sandbox created
 * from it renders a page. The source stays alive until then (killing it first discards the save).
 */
export async function bakeBrowser(apiKey: string, file: string, log: (line: string) => void, sdk: () => Promise<typeof E2b> = () => import("e2b")): Promise<BrowserImage> {
	const { Sandbox } = await sdk();
	const hub = await nearestHub();
	const started = Date.now();
	const source = await createRetrying(() => Sandbox.create(BASE_TEMPLATE, { ...sdkOptions(apiKey, hub), timeoutMs: BAKE_HOLD_MS }), CREATE_RETRY_MS, stillBeing);
	log(`meeting browser: baking in ${source.sandboxId} on ${new URL(hub).hostname}`);
	try {
		await source.commands.run(INSTALL, { user: "root", timeoutMs: INSTALL_TIMEOUT_MS }).catch((error: { stdout?: string; stderr?: string; message?: string }) => {
			const output = `${error.stdout ?? ""}${error.stderr ?? ""}`.trim() || error.message || "";
			throw new Error(`Chromium install failed: ${output.slice(-2000)}`);
		});
		const version = await check(source, "the bake sandbox");
		const { snapshotId } = await source.createSnapshot({ name: SNAPSHOT_NAME });
		const probe = await createRetrying(
			() => Sandbox.create(snapshotId, { ...sdkOptions(apiKey, hub), timeoutMs: 5 * 60_000 }),
			SNAPSHOT_WAIT_MS,
			error => stillBeing(error) || /timeout|timed out/i.test(`${error.name} ${error.message}`),
		);
		try {
			await check(probe, `a sandbox from ${snapshotId}`);
		} finally {
			await probe.kill().catch(() => false);
		}
		const image = { version: BAKE_VERSION, hub, snapshotId, bakedAt: new Date().toISOString() };
		writeImage(file, image);
		log(`meeting browser: baked ${snapshotId} (${version}) in ${Math.round((Date.now() - started) / 1000)} s`);
		return image;
	} finally {
		await source.kill().catch(() => false);
	}
}

/**
 * The recorded image, baking it first when there is none. One bake at a time per agent dir: a lock
 * file beside the image; a caller that finds a bake running waits for its image.
 */
export async function browserImage(apiKey: string, agentDir: string, log: (line: string) => void): Promise<BrowserImage> {
	const file = imageFile(agentDir);
	const lock = `${file}.lock`;
	for (;;) {
		const image = readImage(file);
		if (image) return image;
		let fd: number | undefined;
		try {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fd = fs.openSync(lock, "wx");
		} catch {
			const age = Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? 0);
			if (age > STALE_LOCK_MS) fs.rmSync(lock, { force: true });
			else await new Promise(resolve => setTimeout(resolve, 5_000));
			continue;
		}
		try {
			fs.writeSync(fd, `${process.pid}\n`);
			return readImage(file) ?? (await bakeBrowser(apiKey, file, log));
		} finally {
			fs.closeSync(fd);
			fs.rmSync(lock, { force: true });
		}
	}
}

let backgroundBake: Promise<unknown> | undefined;

/** Starts baking in the background when no image is recorded and none is baking here; off with
 *  URUN_LIVE_JOIN_BAKE=off. A failure is reported; a later join tries again. */
export function bakeInBackground(apiKey: string, agentDir: string, onFailure: (message: string) => void): void {
	if (backgroundBake || process.env.URUN_LIVE_JOIN_BAKE === "off" || readImage(imageFile(agentDir))) return;
	backgroundBake = browserImage(apiKey, agentDir, () => {}).catch((error: unknown) => {
		onFailure(`uRun Live meeting browser: bake failed: ${error instanceof Error ? error.message : String(error)}`);
		backgroundBake = undefined;
	});
}

/** What a room uses of its browser. */
export interface MeetingBrowser {
	/** The page the meeting opens in. */
	open(): Promise<Page>;
	/** Settles with why, once Chromium is gone. */
	readonly exited: Promise<string>;
	/** Runs an X11 tool (`xdotool …`) on the browser's display; resolves with its stdout. */
	x11(argv: readonly string[]): Promise<string>;
	rss(): Promise<string>;
	close(): Promise<void>;
}

/** One running meeting browser: its sandbox, and CDP over Chromium's pipe, relayed on loopback. */
export class RoomBrowser implements MeetingBrowser {
	readonly exited: Promise<string>;
	#keepalive: ReturnType<typeof setInterval>;
	#closed = false;

	private constructor(
		readonly sandbox: E2bSandbox,
		private readonly relay: CdpRelay,
		exited: Promise<string>,
		private readonly kill: () => Promise<unknown>,
	) {
		this.exited = exited.then(why => {
			relay.close();
			return why;
		});
		this.#keepalive = setInterval(() => void sandbox.setTimeout(HOLD_MS).catch(() => {}), KEEPALIVE_MS);
	}

	/** A fresh off-the-record context's page (Vexa's --incognito), driven by playwright-core over the relay. */
	async open(): Promise<Page> {
		const { chromium } = await import("playwright-core");
		const browser = await chromium.connectOverCDP(this.relay.url);
		const context = await browser.newContext({ viewport: null, locale: "en-US", permissions: ["microphone", "camera"] });
		return context.newPage();
	}

	/** A sandbox from the image with Chromium started and answering CDP; on the tailnet first when given its key. */
	static async launch(apiKey: string, image: BrowserImage, tailnet?: string, sdk: () => Promise<typeof E2b> = () => import("e2b")): Promise<RoomBrowser> {
		const { Sandbox } = await sdk();
		const sandbox = await createRetrying(() => Sandbox.create(image.snapshotId, { ...sdkOptions(apiKey, image.hub), timeoutMs: HOLD_MS }), CREATE_RETRY_MS, stillBeing);
		try {
			if (tailnet) {
				await sandbox.files.write(TAILNET_KEY_PATH, tailnet, { user: "root" });
				await sandbox.commands.run(tailnetUp(`urun-join-${sandbox.sandboxId.slice(0, 20)}`), { user: "root", timeoutMs: TAILNET_UP_TIMEOUT_MS }).catch((error: { stdout?: string; stderr?: string; message?: string }) => {
					throw new Error(`joining the tailnet failed: ${`${error.stdout ?? ""}${error.stderr ?? ""}`.trim().slice(-800) || error.message}`);
				});
			}
			let feed: (chunk: string) => void = () => {};
			const handle = await sandbox.commands.run(chromeCommand(tailnet ? TAILNET_CHROME_FLAGS : []), {
				background: true,
				stdin: true,
				timeoutMs: 0,
				onStdout: chunk => feed(chunk),
				onStderr: () => {},
			});
			// One ordered input stream carries every message, each sent whole after the one before: no round
			// trip per message, which the page's voice and video (some 60 messages a second) would wait on.
			// The stream can drop mid-call (an RPC timeout, item 4425 at 05:47Z) while Chromium's stdin stays
			// open: the first send that fails opens a fresh stream, and that send and later ones go on it.
			let input = sandbox.commands.streamInput(handle.pid, { timeoutMs: 0 });
			const write = async (data: string): Promise<void> => {
				const current = input;
				try {
					await current.send(data);
				} catch {
					if (input === current) input = sandbox.commands.streamInput(handle.pid, { timeoutMs: 0 });
					await input.send(data);
				}
			};
			const relay = new CdpRelay(write);
			feed = chunk => relay.feed(chunk);
			const exited = handle.wait().then(
				result => `exited (${result.exitCode})`,
				(error: unknown) => `exited: ${error instanceof Error ? error.message : String(error)}`,
			);
			const browser = new RoomBrowser(sandbox, relay, exited, () => handle.kill());
			await relay.ready();
			return browser;
		} catch (error) {
			await sandbox.kill().catch(() => false);
			throw error;
		}
	}

	async x11(argv: readonly string[]): Promise<string> {
		const result = await this.sandbox.commands.run(`DISPLAY=${DISPLAY} ${argv.map(quoted).join(" ")}`, { timeoutMs: 30_000 });
		return result.stdout;
	}

	/** Chromium's resident memory in its sandbox, e.g. "1180 MiB in s…". */
	async rss(): Promise<string> {
		const result = await this.sandbox.commands.run("ps -eo rss=,comm= | awk '$2 ~ /chrome/ {s += $1} END {print int(s / 1024)}'", { timeoutMs: 15_000 });
		return `${result.stdout.trim()} MiB in ${this.sandbox.sandboxId}`;
	}

	/** Kills Chromium and its sandbox. */
	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		clearInterval(this.#keepalive);
		this.relay.close();
		await this.kill().catch(() => {});
		await this.sandbox.kill().catch(() => false);
	}
}
