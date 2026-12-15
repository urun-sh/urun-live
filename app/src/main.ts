/**
 * uRun Live desktop app: the local call page (`/urun-live page`) in its own window.
 *
 * The page comes from, in order: `URUN_LIVE_PAGE_URL`; an omp the caller started that already
 * serves it (its link in `urun-live-page.json` in the agent dir); or an omp this app starts in RPC
 * mode, in the folder the caller picks, with the app's own copy of the urun-live extension. The
 * window only ever shows that page's origin: other links open in the browser, and the page gets the
 * microphone and camera, nothing else.
 *
 * A global shortcut opens the "control computer" bar (bar.ts): what the caller types there goes to
 * the page as a `say` command (preload.ts), and from the page into the call as their chat. Another
 * mutes and unmutes the mic, and a held key (talk.ts) unmutes it while held: push to talk.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { app, BrowserWindow, dialog, globalShortcut, Menu, type MenuItemConstructorOptions, session, shell, systemPreferences } from "electron";

import type { DesktopCommand } from "../../page/src/desktop";
import { type Bar, createBar } from "./bar";
import { COMMAND_CHANNEL } from "./ipc";
import { attachablePage, defaultAgentDir, findOmp, loginShellPath, type OmpServer, startOmp } from "./omp";
import { startTalkKey } from "./talk";

const TITLE = "uRun Live";
/** Permissions the call page may have: the mic and camera, and fullscreen for the shared screen. */
const PAGE_PERMISSIONS: Record<string, true> = { media: true, fullscreen: true, "clipboard-sanitized-write": true };
/** Opens the "control computer" bar from any app, unless settings.json names another. */
const DEFAULT_BAR_SHORTCUT = "CommandOrControl+Shift+Space";
/** Mutes and unmutes the mic from any app. Three modifiers, so it seldom takes over an app's own shortcut. */
const DEFAULT_MIC_SHORTCUT = "CommandOrControl+Shift+Alt+M";
/** Push to talk, held: freefall's key. On macOS, ⌃Space also switches input sources when that is on. */
const DEFAULT_TALK_KEY = "Control+Space";
/** How long the app waits for Accessibility to be allowed after asking, to start push to talk. */
const TRUST_WAIT_MS = 120_000;

let window: BrowserWindow | undefined;
let omp: OmpServer | undefined;
let bar: Bar | undefined;
/** The page's origin, once it is known; the window never navigates elsewhere. */
let pageOrigin: string | undefined;

/** A global shortcut as registered: global is false when it was taken, and only the menu item has it. */
interface Shortcut {
	accelerator: string;
	global: boolean;
}
let shortcuts: { bar: Shortcut; mic: Shortcut } | undefined;
/** Push to talk: running with its key, off, waiting for Accessibility (macOS), or why it cannot run. */
type Talk = { state: "on"; key: string; stop: () => void } | { state: "off" } | { state: "untrusted"; key: string } | { state: "failed"; problem: string };
let talk: Talk = { state: "off" };

interface Settings {
	/** The folder the coding agent works in. */
	workspace?: string;
	/**
	 * Global shortcuts, as Electron accelerators (e.g. "Alt+Space"). `talk` is the key held to talk:
	 * modifiers and Space, a letter, a digit or F1–F24; "" turns push to talk off.
	 */
	shortcuts?: { bar?: string; mic?: string; talk?: string };
}

const settingsFile = () => path.join(app.getPath("userData"), "settings.json");

function readSettings(): Settings {
	try {
		return JSON.parse(fs.readFileSync(settingsFile(), "utf8")) as Settings;
	} catch {
		return {};
	}
}

function writeSettings(settings: Settings): void {
	fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
	fs.writeFileSync(settingsFile(), `${JSON.stringify(settings, null, 2)}\n`);
}

/** The urun-live extension omp loads: the copy packaged with the app, or this checkout's in development. */
function extensionEntry(): string {
	const override = process.env.URUN_LIVE_EXTENSION?.trim();
	if (override) return override;
	return app.isPackaged ? path.join(process.resourcesPath, "urun-live", "src", "index.ts") : path.join(app.getAppPath(), "..", "src", "index.ts");
}

async function pickWorkspace(current?: string): Promise<string | undefined> {
	const result = await dialog.showOpenDialog({
		title: "Choose the folder your agent works in",
		buttonLabel: "Use This Folder",
		defaultPath: current,
		properties: ["openDirectory", "createDirectory"],
	});
	return result.canceled ? undefined : result.filePaths[0];
}

async function workspace(): Promise<string | undefined> {
	const fromEnv = process.env.URUN_LIVE_WORKSPACE?.trim();
	if (fromEnv) return fromEnv;
	const settings = readSettings();
	if (settings.workspace && fs.existsSync(settings.workspace)) return settings.workspace;
	const picked = await pickWorkspace();
	if (picked) writeSettings({ ...settings, workspace: picked });
	return picked;
}

/** The call page's link: given, attached to, or served by an omp this app starts. */
async function pageUrl(): Promise<string> {
	const given = process.env.URUN_LIVE_PAGE_URL?.trim();
	if (given) return given;
	const attached = await attachablePage(path.join(defaultAgentDir(), "urun-live-page.json"));
	if (attached) return attached;

	const env: NodeJS.ProcessEnv = { ...process.env };
	const shellPath = loginShellPath(env);
	if (shellPath) env.PATH = shellPath;
	const ompPath = findOmp(env);
	if (!ompPath) {
		throw new Error(
			"omp is not installed (or not on your PATH). Install it from https://github.com/can1357/oh-my-pi, or set URUN_LIVE_OMP to its path, then reopen uRun Live.",
		);
	}
	const cwd = await workspace();
	if (!cwd) throw new Error("uRun Live needs a folder for your agent to work in. Reopen it and pick one.");
	// agentHome is unset: omp uses the caller's own agent dir (~/.omp/agent), its models, keys and
	// sessions. An agent home of the app's own (memory, skills, sessions) goes under
	// app.getPath("userData") and is passed here.
	omp = startOmp({ omp: ompPath, extension: extensionEntry(), cwd, env });
	omp.child.once("exit", () => {
		omp = undefined;
		if (pageOrigin) void showMessage("omp stopped", "The omp behind this call stopped. Reopen uRun Live to start it again.");
	});
	return omp.page;
}

function escapeHtml(text: string): string {
	return text.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
}

/** A plain page in the window for starting up and for errors. */
function showMessage(heading: string, body: string): Promise<void> {
	pageOrigin = undefined;
	const html = `<!doctype html><meta charset="utf-8"><title>${TITLE}</title>
<body style="margin:0;height:100vh;display:grid;place-items:center;background:#0b0d12;color:#e8eaf0;font:15px/1.5 system-ui,sans-serif">
<main style="max-width:560px;padding:24px"><h1 style="font-size:20px;font-weight:600">${escapeHtml(heading)}</h1>
<pre style="white-space:pre-wrap;font:inherit;color:#aab">${escapeHtml(body)}</pre></main></body>`;
	return window?.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`) ?? Promise.resolve();
}

function sameOrigin(url: string): boolean {
	try {
		return pageOrigin !== undefined && new URL(url).origin === pageOrigin;
	} catch {
		return false;
	}
}

function guardSession(): void {
	session.defaultSession.setPermissionRequestHandler((_contents, permission, callback, details) =>
		callback(sameOrigin(details.requestingUrl) && PAGE_PERMISSIONS[permission] === true),
	);
	session.defaultSession.setPermissionCheckHandler((_contents, permission, origin) => sameOrigin(origin) && PAGE_PERMISSIONS[permission] === true);
}

/** Hands the call page a command; answers why it could not, or null when it did. */
function sendCommand(command: DesktopCommand): string | null {
	if (!window || !pageOrigin) return "The call page is not open yet.";
	window.webContents.send(COMMAND_CHANNEL, command);
	return null;
}

function openExternal(url: string): void {
	if (/^https?:\/\//.test(url)) void shell.openExternal(url);
}

function createWindow(): BrowserWindow {
	const win = new BrowserWindow({
		title: TITLE,
		width: 1280,
		height: 820,
		minWidth: 480,
		minHeight: 360,
		backgroundColor: "#0b0d12",
		webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false },
	});
	win.webContents.setWindowOpenHandler(({ url }) => {
		openExternal(url);
		return { action: "deny" };
	});
	win.webContents.on("will-navigate", (event, url) => {
		if (sameOrigin(url)) return;
		event.preventDefault();
		openExternal(url);
	});
	// The window is the call: closing it ends the app (the bar's hidden window would keep it running).
	win.on("closed", () => {
		window = undefined;
		app.quit();
	});
	return win;
}

function buildMenu(): void {
	const changeFolder: MenuItemConstructorOptions = {
		label: "Change Agent Folder…",
		click: async () => {
			const settings = readSettings();
			const picked = await pickWorkspace(settings.workspace);
			if (!picked) return;
			writeSettings({ ...settings, workspace: picked });
			app.relaunch();
			app.quit();
		},
	};
	// Each shows its global shortcut; it gets a working accelerator of its own only when that one is taken.
	const controlComputer: MenuItemConstructorOptions = {
		label: "Control Computer…",
		accelerator: shortcuts?.bar.accelerator,
		registerAccelerator: !shortcuts?.bar.global,
		click: () => bar?.toggle(),
	};
	const mute: MenuItemConstructorOptions = {
		label: "Mute or Unmute",
		accelerator: shortcuts?.mic.accelerator,
		registerAccelerator: !shortcuts?.mic.global,
		click: () => sendCommand({ type: "mic", action: "toggle" }),
	};
	const template: MenuItemConstructorOptions[] = [
		...(process.platform === "darwin" ? [{ role: "appMenu" } as const] : []),
		{ label: "File", submenu: [changeFolder, { type: "separator" }, process.platform === "darwin" ? { role: "close" } : { role: "quit" }] },
		{ label: "Call", submenu: [controlComputer, mute, talkMenuItem()] },
		{ role: "editMenu" },
		{ role: "viewMenu" },
		{ role: "windowMenu" },
	];
	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function talkMenuItem(): MenuItemConstructorOptions {
	switch (talk.state) {
		case "on":
			return { label: `Push to Talk: Hold ${talk.key}`, enabled: false };
		case "off":
			return { label: "Push to Talk: Off", enabled: false };
		case "untrusted":
			return { label: "Allow Push to Talk…", click: askForAccessibility };
		case "failed": {
			const detail = talk.problem;
			return { label: "Push to Talk Unavailable…", click: () => void dialog.showMessageBox({ type: "warning", message: "Push to talk is unavailable", detail }) };
		}
	}
}

/**
 * Registers a global shortcut: settings.json's, else the default. When neither is free (or settings
 * names no shortcut Electron knows), it is the default for the menu item alone.
 */
function registerShortcut(name: "bar" | "mic", fallback: string, run: () => void): Shortcut {
	for (const accelerator of new Set([readSettings().shortcuts?.[name] ?? fallback, fallback])) {
		try {
			if (globalShortcut.register(accelerator, run)) return { accelerator, global: true };
			console.warn(`uRun Live: ${accelerator} is taken by another app.`);
		} catch {
			console.warn(`uRun Live: "${accelerator}" in settings.json is not a shortcut Electron knows.`);
		}
	}
	return { accelerator: fallback, global: false };
}

/** Starts push to talk on the key settings.json names, or the default; on macOS only once Accessibility allows it. */
function startTalk(): void {
	const key = readSettings().shortcuts?.talk ?? DEFAULT_TALK_KEY;
	if (!key) talk = { state: "off" };
	else if (process.platform === "darwin" && !systemPreferences.isTrustedAccessibilityClient(false)) talk = { state: "untrusted", key };
	else {
		const started = startTalkKey(
			key,
			() => sendCommand({ type: "mic", action: "hold" }),
			() => sendCommand({ type: "mic", action: "release" }),
		);
		talk = typeof started === "string" ? { state: "failed", problem: started } : { state: "on", key, stop: started };
		if (typeof started === "string") console.warn(`uRun Live: push to talk is unavailable. ${started}`);
	}
}

let askingTrust: NodeJS.Timeout | undefined;

/** Has macOS ask the caller to allow Accessibility, and starts push to talk once they do. */
function askForAccessibility(): void {
	systemPreferences.isTrustedAccessibilityClient(true);
	if (askingTrust) return;
	const until = Date.now() + TRUST_WAIT_MS;
	askingTrust = setInterval(() => {
		if (!systemPreferences.isTrustedAccessibilityClient(false) && Date.now() < until) return;
		clearInterval(askingTrust);
		askingTrust = undefined;
		startTalk();
		buildMenu();
	}, 1000);
}

async function main(): Promise<void> {
	await app.whenReady();
	guardSession();
	shortcuts = {
		bar: registerShortcut("bar", DEFAULT_BAR_SHORTCUT, () => bar?.toggle()),
		mic: registerShortcut("mic", DEFAULT_MIC_SHORTCUT, () => sendCommand({ type: "mic", action: "toggle" })),
	};
	startTalk();
	buildMenu();
	window = createWindow();
	bar = createBar(text => sendCommand({ type: "say", text }));
	await showMessage("Starting uRun Live…", "Connecting to omp.");
	try {
		const url = await pageUrl();
		pageOrigin = new URL(url).origin;
		await window?.loadURL(url);
	} catch (error) {
		await showMessage("uRun Live could not start", error instanceof Error ? error.message : String(error));
	}
}

if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	app.on("second-instance", () => {
		if (!window) return;
		if (window.isMinimized()) window.restore();
		window.focus();
	});
	app.on("will-quit", () => {
		globalShortcut.unregisterAll();
		if (talk.state === "on") talk.stop();
		omp?.stop();
	});
	main().catch((error: unknown) => {
		console.error(error);
		app.exit(1);
	});
}
