/**
 * uRun Live desktop app: the local call page (`/urun-live page`) in its own window.
 *
 * The page comes from, in order: `URUN_LIVE_PAGE_URL`; an omp the caller started that already
 * serves it (its link in `urun-live-page.json` in the agent dir); or an omp this app starts in RPC
 * mode, in the app's own workspace folder (the caller may pick another), with the app's own copy of
 * the urun-live extension: the omp bundled with the app, or one the caller configured. A caller with
 * no uRun API key is asked for one first, in the window. Nothing the caller reads says omp, and
 * nothing asks them to do anything but paste that key. The window only ever shows that page's
 * origin: other links open in the browser, and the page gets the microphone and camera, nothing else.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { app, BrowserWindow, dialog, Menu, type MenuItemConstructorOptions, session, shell } from "electron";

import { checkApiKey, cleanApiKey, hasApiKey } from "./credentials.ts";
import { loadKey, storeKey } from "./keychain";
import { errorPage, KEY_URL, keyPage, messagePage, pageUrl as dataUrl, RETRY_URL } from "./pages.ts";
import { attachablePage, chooseOmp, defaultAgentDir, loginShellEnv, type OmpServer, openLog, StartError, startOmp } from "./omp";
import { resolveWorkspace } from "./workspace.ts";

const TITLE = "uRun Live";
/** Permissions the call page may have: the mic and camera, and fullscreen for the shared screen. */
const PAGE_PERMISSIONS: Record<string, true> = { media: true, fullscreen: true, "clipboard-sanitized-write": true };

let window: BrowserWindow | undefined;
let omp: OmpServer | undefined;
/** The page's origin, once it is known; the window never navigates elsewhere. */
let pageOrigin: string | undefined;
/** Waiting for the caller to submit the key form; the window's navigation to KEY_URL resolves it. */
let keySubmitted: ((key: string) => void) | undefined;
/** A key the Keychain could not keep: used for this run only. */
let memoryKey: string | undefined;
let logFile = "";
let log: (line: string) => void = () => {};

interface Settings {
	/** The folder the coding agent works in. */
	workspace?: string;
	/** An omp of the caller's to start instead of the bundled one (`URUN_LIVE_OMP` wins over it). */
	omp?: string;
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

/** The omp shipped in the app's resources (scripts/stage-omp.mjs), or staged in build/omp in development. */
function bundledOmp(): string {
	const name = process.platform === "win32" ? "omp.exe" : "omp";
	return app.isPackaged ? path.join(process.resourcesPath, "omp", name) : path.join(app.getAppPath(), "build", "omp", name);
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

/** The agent's folder: the caller's choice, else the app's own, which is created. The caller is never asked. */
function workspace(): string {
	return resolveWorkspace({
		fromEnv: process.env.URUN_LIVE_WORKSPACE,
		saved: readSettings().workspace,
		defaultDir: path.join(app.getPath("userData"), "workspace"),
	});
}

const keyFile = () => path.join(app.getPath("userData"), "api-key.enc");

/** The key the omp needs in its environment, or none when it finds one itself (the environment, the key file). */
async function ensureKey(env: NodeJS.ProcessEnv): Promise<string | undefined> {
	if (hasApiKey(env)) return undefined;
	const stored = memoryKey ?? loadKey(keyFile());
	if (stored) return stored;
	let problem: string | undefined;
	for (;;) {
		const typed = await askForKey(problem);
		const key = cleanApiKey(typed);
		if (!key) {
			problem = "That does not look like an API key. Copy the whole key and paste it again.";
			continue;
		}
		await showMessage("Starting uRun Live…", "Checking your key.");
		const check = await checkApiKey(env, key);
		if (check === "rejected") {
			problem = "uRun did not accept that key. Check that you copied all of it, or create a new one.";
			continue;
		}
		if (check === "unreachable") {
			problem = "Could not reach uRun to check the key. Check your connection and try again.";
			continue;
		}
		if (!storeKey(keyFile(), key)) memoryKey = key;
		log("uRun API key accepted");
		return key;
	}
}

function askForKey(problem?: string): Promise<string> {
	const { promise, resolve } = Promise.withResolvers<string>();
	keySubmitted = resolve;
	pageOrigin = undefined;
	void window?.loadURL(dataUrl(keyPage(problem)));
	return promise;
}

/** The call page's link: given, attached to, or served by an omp this app starts. */
async function pageUrl(log: (line: string) => void): Promise<string> {
	const given = process.env.URUN_LIVE_PAGE_URL?.trim();
	if (given) return given;
	const attached = await attachablePage(path.join(defaultAgentDir(), "urun-live-page.json"));
	if (attached) {
		log("attached to the call page of an omp already running");
		return attached;
	}

	const settings = readSettings();
	const chosen = chooseOmp(process.env.URUN_LIVE_OMP?.trim() || settings.omp?.trim() || undefined, bundledOmp());
	log(`omp: ${chosen.path} (${chosen.bundled ? "bundled" : "configured"})`);
	await showMessage("Starting uRun Live…", "Getting ready.");
	const shellEnv = await loginShellEnv(process.env);
	log(shellEnv ? "using the login shell's environment" : "no login shell environment (none on Windows, or no answer within 5 s); using the app's own");
	const env: NodeJS.ProcessEnv = { ...process.env, ...shellEnv };
	const key = await ensureKey(env);
	if (key) env.URUN_API_KEY = key;
	let cwd: string;
	try {
		cwd = workspace();
	} catch (cause) {
		throw new StartError("uRun Live could not create its working folder.", cause instanceof Error ? cause.message : String(cause));
	}
	log(`agent folder: ${cwd}`);
	await showMessage("Starting uRun Live…", "Starting the call page.");
	// agentHome is unset: omp uses the caller's own agent dir (~/.omp/agent), its models, keys and
	// sessions. An agent home of the app's own (memory, skills, sessions) goes under
	// app.getPath("userData") and is passed here.
	const started = startOmp({ omp: chosen.path, extension: extensionEntry(), cwd, env, log });
	omp = started;
	started.child.once("exit", () => {
		// A retry has already replaced this one.
		if (omp !== started) return;
		omp = undefined;
		if (pageOrigin) showFailure("uRun Live stopped", "uRun Live's background service stopped unexpectedly.", "omp exited after serving the call page.");
	});
	return started.page;
}

/** A plain page in the window while starting up. */
function showMessage(heading: string, body: string): Promise<void> {
	pageOrigin = undefined;
	return window?.loadURL(dataUrl(messagePage(heading, body))) ?? Promise.resolve();
}

/** A failure in plain words with Retry; the technical account and the log's path are behind Details. */
function showFailure(heading: string, summary: string, detail: string): void {
	pageOrigin = undefined;
	void window?.loadURL(dataUrl(errorPage(heading, summary, `${detail}\n\nLog: ${logFile}`)));
}

/** Starts again after a failure: the service that stopped is stopped, and the whole start-up runs once more. */
function retry(): void {
	const old = omp;
	omp = undefined;
	old?.stop();
	void start();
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
		webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
	});
	win.webContents.setWindowOpenHandler(({ url }) => {
		openExternal(url);
		return { action: "deny" };
	});
	win.webContents.on("will-navigate", (event, url) => {
		if (sameOrigin(url)) return;
		event.preventDefault();
		// The app's own buttons. The key is read from the address and goes nowhere else: not logged, not opened.
		if (url === RETRY_URL) return retry();
		if (url.startsWith(`${KEY_URL}?`)) {
			const submit = keySubmitted;
			keySubmitted = undefined;
			submit?.(new URL(url).searchParams.get("key") ?? "");
			return;
		}
		openExternal(url);
	});
	win.on("closed", () => {
		window = undefined;
	});
	return win;
}

function buildMenu(): void {
	const changeFolder: MenuItemConstructorOptions = {
		label: "Choose Agent Folder…",
		click: async () => {
			const settings = readSettings();
			const picked = await pickWorkspace(settings.workspace);
			if (!picked) return;
			writeSettings({ ...settings, workspace: picked });
			app.relaunch();
			app.quit();
		},
	};
	const useDefaultFolder: MenuItemConstructorOptions = {
		label: "Use the Default Agent Folder",
		click: () => {
			const { workspace: _chosen, ...settings } = readSettings();
			writeSettings(settings);
			app.relaunch();
			app.quit();
		},
	};
	const template: MenuItemConstructorOptions[] = [
		...(process.platform === "darwin" ? [{ role: "appMenu" } as const] : []),
		{ label: "File", submenu: [changeFolder, useDefaultFolder, { type: "separator" }, process.platform === "darwin" ? { role: "close" } : { role: "quit" }] },
		{ role: "editMenu" },
		{ role: "viewMenu" },
		{ role: "windowMenu" },
	];
	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function start(): Promise<void> {
	await showMessage("Starting uRun Live…", "Getting ready.");
	try {
		const url = await pageUrl(log);
		pageOrigin = new URL(url).origin;
		await window?.loadURL(url);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		log(`could not start: ${detail}`);
		showFailure("uRun Live could not start", error instanceof StartError ? error.summary : "Something went wrong while starting uRun Live.", detail);
	}
}

async function main(): Promise<void> {
	await app.whenReady();
	guardSession();
	buildMenu();
	window = createWindow();
	logFile = path.join(app.getPath("logs"), "omp.log");
	log = openLog(logFile);
	console.log(`uRun Live log: ${logFile}`);
	log(`uRun Live ${app.getVersion()} on ${process.platform}-${process.arch}`);
	await start();
}

if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	app.on("second-instance", () => {
		if (!window) return;
		if (window.isMinimized()) window.restore();
		window.focus();
	});
	// The window is the call: closing it ends the app, and the omp it started.
	app.on("window-all-closed", () => app.quit());
	app.on("will-quit", () => omp?.stop());
	main().catch((error: unknown) => {
		console.error(error);
		app.exit(1);
	});
}
