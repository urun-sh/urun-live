/**
 * uRun Live desktop app: the local call page (`/urun-live page`) in its own window.
 *
 * The page comes from, in order: `URUN_LIVE_PAGE_URL`; an omp the caller started that already
 * serves it (its link in `urun-live-page.json` in the agent dir); or an omp this app starts in RPC
 * mode, in the folder the caller picks, with the app's own copy of the urun-live extension: the omp
 * bundled with the app, or one the caller configured. The window only ever shows that page's
 * origin: other links open in the browser, and the page gets the microphone and camera, nothing else.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { app, BrowserWindow, dialog, Menu, type MenuItemConstructorOptions, session, shell } from "electron";

import { attachablePage, chooseOmp, defaultAgentDir, loginShellEnv, type OmpServer, openLog, startOmp } from "./omp";

const TITLE = "uRun Live";
/** Permissions the call page may have: the mic and camera, and fullscreen for the shared screen. */
const PAGE_PERMISSIONS: Record<string, true> = { media: true, fullscreen: true, "clipboard-sanitized-write": true };

let window: BrowserWindow | undefined;
let omp: OmpServer | undefined;
/** The page's origin, once it is known; the window never navigates elsewhere. */
let pageOrigin: string | undefined;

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
	await showMessage("Starting uRun Live…", "Reading your shell's environment.");
	const shellEnv = await loginShellEnv(process.env);
	log(shellEnv ? "using the login shell's environment" : "no login shell environment (none on Windows, or no answer within 5 s); using the app's own");
	const env: NodeJS.ProcessEnv = { ...process.env, ...shellEnv };
	const cwd = await workspace();
	if (!cwd) throw new Error("uRun Live needs a folder for your agent to work in. Reopen it and pick one.");
	log(`agent folder: ${cwd}`);
	await showMessage("Starting uRun Live…", "Starting omp.");
	// agentHome is unset: omp uses the caller's own agent dir (~/.omp/agent), its models, keys and
	// sessions. An agent home of the app's own (memory, skills, sessions) goes under
	// app.getPath("userData") and is passed here.
	omp = startOmp({ omp: chosen.path, extension: extensionEntry(), cwd, env, log });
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
		openExternal(url);
	});
	win.on("closed", () => {
		window = undefined;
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
	const template: MenuItemConstructorOptions[] = [
		...(process.platform === "darwin" ? [{ role: "appMenu" } as const] : []),
		{ label: "File", submenu: [changeFolder, { type: "separator" }, process.platform === "darwin" ? { role: "close" } : { role: "quit" }] },
		{ role: "editMenu" },
		{ role: "viewMenu" },
		{ role: "windowMenu" },
	];
	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function main(): Promise<void> {
	await app.whenReady();
	guardSession();
	buildMenu();
	window = createWindow();
	await showMessage("Starting uRun Live…", "Looking for omp.");
	const logFile = path.join(app.getPath("logs"), "omp.log");
	const log = openLog(logFile);
	console.log(`uRun Live log: ${logFile}`);
	log(`uRun Live ${app.getVersion()} on ${process.platform}-${process.arch}`);
	try {
		const url = await pageUrl(log);
		pageOrigin = new URL(url).origin;
		await window?.loadURL(url);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		log(`could not start: ${message}`);
		await showMessage("uRun Live could not start", `${message}\n\nLog: ${logFile}`);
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
	// The window is the call: closing it ends the app, and the omp it started.
	app.on("window-all-closed", () => app.quit());
	app.on("will-quit", () => omp?.stop());
	main().catch((error: unknown) => {
		console.error(error);
		app.exit(1);
	});
}
