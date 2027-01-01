/**
 * uRun Live desktop app: the local call page (`/urun-live page`) in its own window.
 *
 * The page comes from, in order: `URUN_LIVE_PAGE_URL`; an omp the caller started that already
 * serves it (its link in `urun-live-page.json` in the agent dir); or an omp this app starts in RPC
 * mode, in the app's own workspace folder (the caller may pick another), with the app's own copy of
 * the urun-live extension: the omp bundled with the app, or one the caller configured. A caller with
 * no uRun API key is asked for one first, in the window, and shown what a call costs. Nothing the caller
 * reads says omp, and nothing asks them for more than that key. The window only ever shows that page's
 * origin: other links open in the browser, and the page gets the microphone and camera, nothing else.
 *
 * A global shortcut opens the "control computer" bar (bar.ts): what the caller types there goes to
 * the page as a `say` command (preload.ts), and from the page into the call as their chat. Others
 * mute the mic, turn ⚡ on or off, stop the agent's turn and show or hide the window; a held key
 * (talk.ts) unmutes the mic while held: push to talk. While the bot shares a screen and the window
 * is not in front, a small mirror of that screen stays on top of other apps (mirror.ts); when the
 * shared screen is this machine's own, ⚡ marks go on it instead, in a click-through overlay (overlay.ts).
 */
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { app, BrowserWindow, clipboard, desktopCapturer, dialog, globalShortcut, Menu, type MenuItemConstructorOptions, nativeTheme, powerMonitor, screen, session, shell, systemPreferences } from "electron";

import type { DesktopCommand } from "../../page/src/desktop";
import { DEFAULT_BASE_URL } from "../../src/config.ts";
import { readAccount } from "./account.ts";
import { type Bar, createBar } from "./bar";
import { baseUrlFor, checkApiKey, chooseModel, cleanApiKey, copiedApiKey, findApiKey } from "./credentials.ts";
import { confirmOptions, isConfirmWindow, runConfirmPanel } from "./confirm-panel.ts";
import { type Device, decide, explanation, type Grant, GRANTS } from "./consent.ts";
import { extensionNeeds } from "./extension-needs.ts";
import { ffmpegName, withBundledFfmpeg } from "./ffmpeg.ts";
import { COMMAND_CHANNEL } from "./ipc";
import { attachMirror, isMirror, mirrorOptions } from "./mirror";
import { install as installOpenH264, linkPath, OPENH264_CREDIT, setEnabled as setOpenH264Enabled } from "./openh264.ts";
import { loadKey, storeKey } from "./keychain";
import {
	CHECK_AGAIN_URL,
	CONTINUE_URL,
	CREDITS_URL,
	errorPage,
	GO_ON_URL,
	GRANT_URL,
	HELP_URL,
	KEY_URL,
	keyPage,
	messagePage,
	outOfCreditPage,
	pageUrl as dataUrl,
	permissionsPage,
	readyPage,
	REOPEN_URL,
	RETRY_URL,
	SHOW_LOG_URL,
	SWITCH_ACCOUNT_URL,
} from "./pages.ts";
import { attachablePage, chooseOmp, defaultAgentDir, loginShellEnv, type OmpServer, openLog, StartError, startOmp } from "./omp";
import { attachOverlay, isOverlay, overlayOptions } from "./overlay";
import { startTalkKey } from "./talk";
import { AnswerError, DOWNLOAD_URL, newerVersion } from "./updates.ts";
import { resolveWorkspace } from "./workspace.ts";

const TITLE = "uRun Live";
/** Permissions the call page may have: the mic and camera, and fullscreen for the shared screen. */
const PAGE_PERMISSIONS: Record<string, true> = { media: true, fullscreen: true, "clipboard-sanitized-write": true };
/**
 * The app's global shortcuts: each one's menu item, default (settings.json's `shortcuts.<name>`
 * overrides it) and action. Past the bar's, three modifiers, so they seldom take over an app's own.
 */
const SHORTCUTS = {
	bar: { label: "Control Computer…", fallback: "CommandOrControl+Shift+Space", run: () => textBar?.toggle() },
	mic: { label: "Mute or Unmute", fallback: "CommandOrControl+Shift+Alt+M", run: () => sendCommand({ type: "mic", action: "toggle" }) },
	fast: { label: "Fast Mode On or Off", fallback: "CommandOrControl+Shift+Alt+F", run: () => sendCommand({ type: "fast" }) },
	stop: { label: "Stop the Agent", fallback: "CommandOrControl+Shift+Alt+X", run: () => stopAgent() },
	window: { label: "Show or Hide uRun Live", fallback: "CommandOrControl+Shift+Alt+U", run: () => toggleWindow() },
} satisfies Record<string, { label: string; fallback: string; run: () => void }>;
type ShortcutName = keyof typeof SHORTCUTS;
/** Push to talk, held: freefall's key. On macOS, ⌃Space also switches input sources when that is on. */
const DEFAULT_TALK_KEY = "Control+Space";
/** How long the app waits for Accessibility to be allowed after asking, to start push to talk. */
const TRUST_WAIT_MS = 120_000;

let window: BrowserWindow | undefined;
let omp: OmpServer | undefined;
let textBar: Bar | undefined;
/** The page's origin, once it is known; the window never navigates elsewhere. */
let pageOrigin: string | undefined;
/** Waiting on the key page: the window's navigation to KEY_URL resolves it with the key, to CHECK_AGAIN_URL with none. */
let keySubmitted: ((key?: string) => void) | undefined;
/** The caller left the key page for the browser to get a key: one copied there is taken when they come back. */
let fetchingKey = false;
/** Waiting on a page that has a Continue button; CONTINUE_URL resolves it. */
let goAhead: (() => void) | undefined;
/** Waiting on the permissions page; "Go on without the others" resolves it. */
let goOn: (() => void) | undefined;
/** A key the Keychain could not keep: used for this run only. */
let memoryKey: string | undefined;
/** The Account menu: whether the key is the app's own to forget, and the credits left when it was last read. */
let account: { ownKey: boolean; credits?: number } = { ownKey: false };
let logFile = "";
let log: (line: string) => void = () => {};

/** A global shortcut as registered: global is false when it was taken, and only the menu item has it. */
interface Shortcut {
	accelerator: string;
	global: boolean;
}
let shortcuts: Record<ShortcutName, Shortcut> | undefined;
/** Push to talk: running with its key, off, waiting for Accessibility (macOS), or why it cannot run. */
type Talk = { state: "on"; key: string; stop: () => void } | { state: "off" } | { state: "untrusted"; key: string } | { state: "failed"; problem: string };
let talk: Talk = { state: "off" };

interface Settings {
	/** The folder the coding agent works in. */
	workspace?: string;
	/** An omp of the caller's to start instead of the bundled one (`URUN_LIVE_OMP` wins over it). */
	omp?: string;
	/** Linux: whether the user has OpenH264, Cisco's H.264 binary, downloaded and on. Unset until they have been asked. */
	openh264?: boolean;
	/**
	 * Global shortcuts, as Electron accelerators (e.g. "Alt+Space"). `talk` is the key held to talk:
	 * modifiers and Space, a letter, a digit or F1–F24; "" turns push to talk off.
	 */
	shortcuts?: Partial<Record<ShortcutName | "talk", string>>;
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

/** The extension that makes the uRun key the agent's model login (urun-models/index.ts). */
function modelsEntry(): string {
	return app.isPackaged ? path.join(process.resourcesPath, "urun-models", "index.ts") : path.join(app.getAppPath(), "urun-models", "index.ts");
}

/** Where the ffmpeg shipped in the app's resources (scripts/stage-ffmpeg.mjs) is, or staged in build/ffmpeg in development. */
function bundledFfmpegDir(): string {
	return app.isPackaged ? path.join(process.resourcesPath, "ffmpeg") : path.join(app.getAppPath(), "build", "ffmpeg");
}

/** Where Cisco's OpenH264 binary is downloaded to (Linux), and the link the app's ffmpeg opens it by. */
const openh264Dir = () => path.join(app.getPath("userData"), "openh264");

/** Turns Cisco's OpenH264 on (downloading and verifying it) or off, and remembers the choice. Throws if it cannot download. */
async function setOpenH264(on: boolean): Promise<void> {
	if (on) await installOpenH264(openh264Dir(), process.arch);
	setOpenH264Enabled(openh264Dir(), process.arch, on);
	writeSettings({ ...readSettings(), openh264: on });
}

/**
 * Linux: the app's ffmpeg has no H.264 encoder of its own (LGPL, no libx264); it encodes with Cisco's
 * OpenH264, which Cisco's patent licence allows only when the app downloads it to the user's device and
 * the user controls it (src/openh264.ts). The first start asks; Help has the switch. `URUN_LIVE_OPENH264`
 * = on or off answers for a script, without asking or remembering.
 */
async function prepareOpenH264(env: NodeJS.ProcessEnv): Promise<void> {
	if (process.platform !== "linux" || !fs.existsSync(path.join(bundledFfmpegDir(), "bin", ffmpegName(process.platform)))) return;
	env.URUN_OPENH264_LIBRARY = linkPath(openh264Dir());
	const scripted = { on: true, off: false }[env.URUN_LIVE_OPENH264?.trim().toLowerCase() as "on" | "off"];
	let wanted = scripted ?? readSettings().openh264;
	try {
		if (wanted === undefined) {
			const { response } = await dialog.showMessageBox({
				type: "question",
				title: "Video codec",
				message: "uRun Live needs a video codec to show your agent's screen.",
				detail: `${OPENH264_CREDIT}\n\nIt is a separate download from Cisco, about 0.6 MB. You can turn it off and on again in the Help menu.`,
				buttons: ["Download", "Not now"],
				defaultId: 0,
				cancelId: 1,
			});
			wanted = response === 0;
		}
		if (scripted === undefined) {
			// The user's own choice, asked now or earlier: remembered, and the file checked against the pinned one each start.
			await setOpenH264(wanted);
		} else {
			if (scripted) await installOpenH264(openh264Dir(), process.arch);
			setOpenH264Enabled(openh264Dir(), process.arch, scripted);
		}
		log(`OpenH264: ${wanted ? "on" : "off"}`);
	} catch (cause) {
		// Offline, or Cisco's file is not the pinned one: the call goes on without video from the agent's screen.
		setOpenH264Enabled(openh264Dir(), process.arch, false);
		log(`OpenH264: could not be downloaded (${cause instanceof Error ? cause.message : String(cause)}); it is off`);
	}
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

/** The caller's uRun key: from the environment or the key file, else the Keychain, else asked for in the window. */
async function ensureKey(env: NodeJS.ProcessEnv): Promise<string> {
	const given = findApiKey(env);
	if (given) return given;
	let problem: string | undefined;
	let after: "rejected" | "unreachable" | undefined;
	/** A pasted key uRun could not be reached to check: kept here only, for "Try again". */
	let unchecked = "";
	const kept = memoryKey ?? loadKey(keyFile());
	if (kept) {
		if (await accountReady(env, kept, false)) return kept;
		problem = "uRun no longer accepts your saved API key. Create a new one.";
		after = "rejected";
	}
	for (;;) {
		const typed = await askForKey(problem, after);
		const key = typed === undefined ? unchecked : cleanApiKey(typed);
		if (!key) {
			problem = "That does not look like an API key. Copy the whole key and paste it again.";
			after = undefined;
			continue;
		}
		await showMessage("Starting uRun Live…", "Checking your key.");
		const check = await checkApiKey(env, key);
		if (check === "rejected") {
			problem = "uRun did not accept that key. Check that you copied all of it, or create a new one.";
			after = "rejected";
			continue;
		}
		if (check === "unreachable") {
			problem = "Could not reach uRun to check the key. Check your connection and try again.";
			after = "unreachable";
			unchecked = key;
			continue;
		}
		if (!storeKey(keyFile(), key)) memoryKey = key;
		log("uRun API key accepted");
		if (await accountReady(env, key, true)) return key;
		problem = "uRun did not accept that key. Create a new one.";
		after = "rejected";
	}
}

function askForKey(problem?: string, after?: "rejected" | "unreachable"): Promise<string | undefined> {
	const { promise, resolve } = Promise.withResolvers<string | undefined>();
	keySubmitted = resolve;
	fetchingKey = false;
	pageOrigin = undefined;
	void window?.loadURL(dataUrl(keyPage(problem, after)));
	return promise;
}

function submitKey(key?: string): void {
	const submit = keySubmitted;
	keySubmitted = undefined;
	submit?.(key);
}

/**
 * Reads what the key's account has left. With none, waits on a page that says so until there is some. `first`: a new
 * key's caller also sees the balance and the prices before the first call. False when uRun does not know the key.
 */
async function accountReady(env: NodeJS.ProcessEnv, key: string, first: boolean): Promise<boolean> {
	account = { ownKey: true };
	buildMenu();
	// Another endpoint's accounts are not the ones the credits API knows.
	if (baseUrlFor(env) !== DEFAULT_BASE_URL) return true;
	for (;;) {
		const found = await readAccount(key);
		if (found === "rejected") return false;
		const credits = found?.credits;
		account = { ownKey: true, credits: credits ?? undefined };
		buildMenu();
		log(`credits left: ${credits ?? "not said"}`);
		if (typeof credits !== "number" || credits > 0) {
			if (first) await askToContinue(readyPage(credits));
			return true;
		}
		sayAloud("You are out of credits. Add some, then come back here.");
		await askToContinue(outOfCreditPage());
		await showMessage("Starting uRun Live…", "Checking your credits.");
	}
}

/** Shows a page and waits for its Continue. */
function askToContinue(html: string): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	goAhead = resolve;
	pageOrigin = undefined;
	void window?.loadURL(dataUrl(html));
	return promise;
}

/** Asks before a menu item or link restarts the app. */
async function confirmRestart(message: string, detail: string, button: string): Promise<boolean> {
	const options = { type: "warning" as const, message, detail, buttons: [button, "Cancel"], defaultId: 1, cancelId: 1 };
	const { response } = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
	return response === 0;
}

async function switchAccount(): Promise<void> {
	const confirmed = await confirmRestart(
		"Use another account?",
		"uRun Live deletes the saved API key and restarts, which ends a call that is on. Then it asks for another key.",
		"Use Another Account",
	);
	if (!confirmed) return;
	fs.rmSync(keyFile(), { force: true });
	app.relaunch();
	app.quit();
}

/** Says it in the Mac's own voice: the call that would speak has not started or has failed. */
function sayAloud(text: string): void {
	if (process.platform === "darwin") execFile("/usr/bin/say", [text], error => error && log(`say failed: ${error.message}`));
}

/** Tells the caller when a newer version is out. `asked`: from the menu, which also answers when there is none. */
async function checkForUpdate(asked: boolean): Promise<void> {
	const current = app.getVersion();
	let newer: string | undefined;
	try {
		newer = await newerVersion(current);
	} catch (cause) {
		log(`update check failed: ${cause instanceof Error ? cause.message : String(cause)}`);
		if (asked) dialog.showErrorBox("Could not check for updates", cause instanceof AnswerError ? "GitHub did not give the list of versions. Try again later." : "Check your internet connection and try again.");
		return;
	}
	log(newer ? `uRun Live ${newer} is out` : "no newer uRun Live");
	// A script that brings its own key has nobody to answer a dialog.
	if (!asked && (!newer || findApiKey(process.env))) return;
	const options = newer
		? { type: "info" as const, message: `uRun Live ${newer} is out`, detail: `You have ${current}. Download the new one, quit uRun Live, then drag the new one over this one in Applications. macOS will ask for the permissions again.`, buttons: ["Download", "Later"], defaultId: 0, cancelId: 1 }
		: { type: "info" as const, message: "You have the newest uRun Live", detail: `This is ${current}.`, buttons: ["OK"] };
	const { response } = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
	if (newer && response === 0) openExternal(DOWNLOAD_URL);
}

/** The call page's link: given, attached to, or served by an omp this app starts. */
async function pageUrl(log: (line: string) => void): Promise<string> {
	const given = process.env.URUN_LIVE_PAGE_URL?.trim();
	if (given) return given;
	const extension = extensionEntry();
	const needs = extensionNeeds(extension);
	// Another omp has neither what this extension needs nor this app's permissions.
	const attached = needs.ownScreen ? undefined : await attachablePage(path.join(defaultAgentDir(), "urun-live-page.json"));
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
	const env: NodeJS.ProcessEnv = { ...process.env, ...shellEnv, ...needs.env };
	if (process.platform !== "win32") {
		// The extension's side programs run on the app's own runtime (scripts/node-shim.sh).
		env.URUN_LIVE_NODE = app.isPackaged ? path.join(process.resourcesPath, "node-shim.sh") : path.join(app.getAppPath(), "scripts", "node-shim.sh");
		env.URUN_LIVE_APP = process.execPath;
	}
	// Every request to uRun from the Mac app says its name and version, for the hub to refuse a build too old to serve.
	env.URUN_LIVE_CLIENT = process.platform === "darwin" ? `urun-live-mac/${app.getVersion()}` : undefined;
	// The one key is also the agent's model login (urun-models/index.ts) and the call's.
	const key = await ensureKey(env);
	env.URUN_API_KEY = key;
	env.URUN_BASE_URL = baseUrlFor(env);
	if (needs.ownScreen && process.platform === "darwin") await askForGrants();
	const model = await chooseModel(env, key);
	log(model ? `agent model: ${model}` : "agent model: none chosen (uRun did not list one); omp picks");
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
	await prepareOpenH264(env);
	const ompEnv = withBundledFfmpeg(env, bundledFfmpegDir());
	log(ompEnv === env ? "ffmpeg: none bundled; the system's, if any" : `ffmpeg: ${bundledFfmpegDir()} (bundled)`);
	const started = startOmp({
		omp: chosen.path,
		ompArgs: model ? ["--model", model] : [],
		extensions: [extension, modelsEntry()],
		cwd,
		env: ompEnv,
		log,
	});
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
	sayAloud(summary);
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

/**
 * Has macOS ask for Screen Recording, which puts the app in that list: Electron's own capture no longer does. osascript
 * runs as this app's child, so macOS asks for uRun Live.
 */
async function askForScreen(): Promise<void> {
	const script = "ObjC.bindFunction('CGRequestScreenCaptureAccess', ['bool', []]); $.CGRequestScreenCaptureAccess()";
	const { promise, resolve } = Promise.withResolvers<void>();
	execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", `ObjC.import("CoreGraphics"); ${script}`], { timeout: 10_000 }, error => {
		if (error) log(`asking for Screen Recording failed: ${error.message}`);
		resolve();
	});
	await promise;
}

/**
 * Says what a device is for before macOS asks for it (src/consent.ts), then lets the system ask.
 * True when the app may use it. A caller who said no, or turned it off before, is shown where to turn it on.
 */
async function deviceAllowed(device: Device): Promise<boolean> {
	const status = systemPreferences.getMediaAccessStatus?.(device) ?? "unknown";
	const decision = decide(process.platform, status);
	if (decision === "allow") return true;
	if (decision === "settings" && device !== "screen" && (await reopenedForTurnedOn(device))) return false;
	const kind = decision === "ask" ? "ask" : "settings";
	const text = explanation(device, kind);
	const options = { type: "info" as const, message: text.title, detail: text.detail, buttons: [text.button, "Not now"], defaultId: 0, cancelId: 1 };
	const { response } = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
	if (response !== 0) return false;
	if (kind === "settings") {
		void shell.openExternal(text.pane);
		return false;
	}
	if (device === "screen") {
		await askForScreen();
		return systemPreferences.getMediaAccessStatus("screen") === "granted";
	}
	return systemPreferences.askForMediaAccess(device);
}

function grants(): Record<Grant, boolean> {
	return {
		accessibility: systemPreferences.isTrustedAccessibilityClient(false),
		screen: systemPreferences.getMediaAccessStatus("screen") === "granted",
		microphone: systemPreferences.getMediaAccessStatus("microphone") === "granted",
	};
}

/** Set on the process started to pick up a permission turned on outside macOS's own prompt, so it starts no other. */
const REOPENED_ARG = "--reopened-for-permission";
let reopening = false;

/**
 * macOS goes on telling a process what it first told it about the microphone and camera: a switch turned on since,
 * outside macOS's own prompt, shows only to a new process. When a new one (osascript, which macOS answers for its
 * parent, this app) sees `device` on and this one does not, the app reopens. Never call it while a call is on.
 */
async function reopenedForTurnedOn(device: "microphone" | "camera"): Promise<boolean> {
	if (process.platform !== "darwin" || process.argv.includes(REOPENED_ARG) || systemPreferences.getMediaAccessStatus(device) === "granted") return false;
	// AVMediaTypeAudio and AVMediaTypeVideo. `ObjC.import` does not expose AVFoundation's classes: its bundle is loaded.
	const type = device === "microphone" ? "soun" : "vide";
	const script = `$.NSBundle.bundleWithPath("/System/Library/Frameworks/AVFoundation.framework").load; $.NSClassFromString("AVCaptureDevice").authorizationStatusForMediaType($("${type}"))`;
	const { promise, resolve } = Promise.withResolvers<boolean>();
	// 3 is AVAuthorizationStatusAuthorized.
	execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", script], { timeout: 10_000 }, (error, stdout) => {
		if (error) log(`could not read what macOS allows a new process: ${error.message}`);
		resolve(!error && stdout.trim() === "3");
	});
	if (!(await promise)) return false;
	// An Allow in macOS's own prompt reaches this process within a moment: no reopen for that.
	await sleep(1000);
	if (systemPreferences.getMediaAccessStatus(device) === "granted") return false;
	// The poll and the window's focus may both get here; one reopens.
	if (reopening) return true;
	reopening = true;
	log(`${device} was turned on outside macOS's prompt: reopening to pick it up`);
	app.relaunch({ args: [...process.argv.slice(1), REOPENED_ARG] });
	app.quit();
	return true;
}

/** Shows what macOS has yet to allow until all of it is on, or the caller goes on without. */
async function askForGrants(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	// A call without the microphone ends at once, whatever page asked to go on.
	goOn = () => {
		if (grants().microphone) resolve();
	};
	let shown = "";
	const look = () => {
		const granted = grants();
		const now = JSON.stringify(granted);
		if (now === shown) return;
		shown = now;
		log(`macOS permissions: ${now}`);
		if (Object.values(granted).every(Boolean)) return resolve();
		pageOrigin = undefined;
		void window?.loadURL(dataUrl(permissionsPage(granted)));
	};
	look();
	// macOS tells an app nothing when a switch in System Settings is turned.
	const timer = setInterval(() => {
		look();
		void reopenedForTurnedOn("microphone");
	}, 1000);
	await promise;
	clearInterval(timer);
	goOn = undefined;
}

/** Has macOS ask, which also puts the app in that permission's list, then opens the list: macOS asks once only. */
async function askForGrant(grant: Grant): Promise<void> {
	if (grant === "accessibility") systemPreferences.isTrustedAccessibilityClient(true);
	else if (grant === "screen") await askForScreen();
	else if (systemPreferences.getMediaAccessStatus("microphone") === "not-determined") return void (await systemPreferences.askForMediaAccess("microphone"));
	if (!grants()[grant]) await shell.openExternal(GRANTS[grant].pane);
}

function guardSession(): void {
	session.defaultSession.setPermissionRequestHandler(async (_contents, permission, callback, details) => {
		if (!sameOrigin(details.requestingUrl) || PAGE_PERMISSIONS[permission] !== true) return callback(false);
		if (permission !== "media") return callback(true);
		const wanted: Device[] = [];
		const types = "mediaTypes" in details ? details.mediaTypes ?? [] : [];
		if (types.includes("audio")) wanted.push("microphone");
		if (types.includes("video")) wanted.push("camera");
		for (const device of wanted) {
			if (!(await deviceAllowed(device))) return callback(false);
		}
		callback(true);
	});
	// The window shares its screen only after the caller has been told why, and only to the call page.
	session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
		if (!sameOrigin(request.securityOrigin) || !(await deviceAllowed("screen"))) return callback({});
		const [source] = await desktopCapturer.getSources({ types: ["screen"] }).catch(() => []);
		callback(source ? { video: source } : {});
	});
	session.defaultSession.setPermissionCheckHandler((_contents, permission, origin) => sameOrigin(origin) && PAGE_PERMISSIONS[permission] === true);
}

/** The call page's bar (page/src/CallBar.tsx), by its window's name. */
const BAR_WINDOW = "urun-live-bar";
const BAR = { width: 460, height: 48, margin: 16 };
/** The call page's row of buttons and their names, up from the window's bottom edge (.oc-controls in page/src/call.css). */
const CONTROLS_HEIGHT = 104;

/**
 * Over every app and every space, never taking the keyboard: the caller keeps typing where they were. In the corner
 * least used, as a click of the bot's own that lands on it does not reach the app below (toolbars are at the top,
 * message boxes at the bottom); the caller can drag it.
 */
function barOptions(): Electron.BrowserWindowConstructorOptions {
	const { x, y, height } = screen.getPrimaryDisplay().workArea;
	return {
		type: "panel",
		x: x + BAR.margin,
		y: y + height - BAR.height - BAR.margin,
		width: BAR.width,
		height: BAR.height,
		show: false,
		frame: false,
		resizable: false,
		focusable: false,
		acceptFirstMouse: true,
		alwaysOnTop: true,
		fullscreenable: false,
	};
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
		backgroundColor: "#171717",
		webPreferences: {
			preload: path.join(__dirname, "preload.cjs"),
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
			// The call goes on while the window is behind the app the agent works in, or hidden (Show or Hide).
			backgroundThrottling: false,
			autoplayPolicy: "no-user-gesture-required",
		},
	});
	win.webContents.setWindowOpenHandler(({ url, frameName }) => {
		if (isMirror(url, frameName)) return { action: "allow", overrideBrowserWindowOptions: mirrorOptions(win) };
		if (isOverlay(url, frameName)) return { action: "allow", overrideBrowserWindowOptions: overlayOptions() };
		if (process.platform === "darwin" && sameOrigin(win.webContents.getURL())) {
			if (frameName === BAR_WINDOW) return { action: "allow", overrideBrowserWindowOptions: barOptions() };
			if (isConfirmWindow(frameName)) {
				// On the display the caller's pointer is on.
				const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
				return { action: "allow", overrideBrowserWindowOptions: confirmOptions(workArea) };
			}
		}
		openExternal(url);
		return { action: "deny" };
	});
	// The bar stands in for the window while it is behind the app being worked in. On macOS 27 a click on the bar may also
	// bring the window to the front (unproven), so the bar stays until that click is over: hidden sooner, its button
	// would never get it.
	win.webContents.on("did-create-window", (bar, { url, frameName }) => {
		if (isMirror(url, frameName)) return attachMirror(win, bar);
		if (isOverlay(url, frameName)) return attachOverlay(bar);
		if (isConfirmWindow(frameName)) return runConfirmPanel(bar, win, powerMonitor);
		// The caller sees the bar; the agent does not. It would read the bar's Stop as a way to stop its own typing.
		bar.setContentProtection(true);
		bar.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
		let hiding: NodeJS.Timeout | undefined;
		// The call's own buttons may still show behind the other app: the bar goes above them, not over them.
		const clearControls = () => {
			if (win.isMinimized() || win.isFullScreen()) return;
			const at = bar.getBounds();
			const behind = win.getContentBounds();
			const bottom = behind.y + behind.height;
			const controls = bottom - CONTROLS_HEIGHT;
			const beside = at.x >= behind.x + behind.width || at.x + at.width <= behind.x;
			if (beside || at.y >= bottom || at.y + at.height <= controls) return;
			bar.setPosition(at.x, controls - at.height - BAR.margin);
		};
		const show = () => {
			clearTimeout(hiding);
			clearControls();
			bar.showInactive();
		};
		const hide = () => {
			clearTimeout(hiding);
			hiding = setTimeout(() => bar.hide(), 600);
		};
		const close = () => bar.destroy();
		win.on("blur", show);
		win.on("focus", hide);
		win.on("closed", close);
		bar.on("closed", () => {
			clearTimeout(hiding);
			win.off("blur", show);
			win.off("focus", hide);
			win.off("closed", close);
		});
		if (!win.isFocused()) show();
	});
	win.webContents.on("will-navigate", (event, url) => {
		if (sameOrigin(url)) return;
		event.preventDefault();
		// The app's own buttons. The key is read from the address and goes nowhere else: not logged, not opened.
		if (url === RETRY_URL) return retry();
		if (url === GO_ON_URL) return goOn?.();
		if (url === CONTINUE_URL) return goAhead?.();
		if (url === SWITCH_ACCOUNT_URL) return void switchAccount();
		if (url === CHECK_AGAIN_URL) return submitKey();
		if (url === SHOW_LOG_URL) return shell.showItemInFolder(logFile);
		if (url === REOPEN_URL) {
			app.relaunch();
			return app.quit();
		}
		if (url.startsWith(`${GRANT_URL}?`)) {
			const grant = new URL(url).searchParams.get("grant") ?? "";
			if (grant in GRANTS) void askForGrant(grant as Grant);
			return;
		}
		if (url.startsWith(`${KEY_URL}?`)) return submitKey(new URL(url).searchParams.get("key") ?? "");
		fetchingKey = keySubmitted !== undefined;
		openExternal(url);
	});
	win.on("focus", async () => {
		// Back from System Settings with the microphone turned on there. A call without it has ended: none is cut.
		if (await reopenedForTurnedOn("microphone")) return;
		if (!fetchingKey) return;
		const copied = copiedApiKey(await clipboard.readText());
		if (copied) submitKey(copied);
	});
	// The window is the call: closing it ends the app (the text bar's hidden window would keep it running).
	win.on("closed", () => {
		window = undefined;
		app.quit();
	});
	return win;
}

function revealWindow(): void {
	if (!window) return;
	if (window.isMinimized()) window.restore();
	window.show();
	window.focus();
}

/** Brings the call window to the front, or hides it when it already is. The call goes on hidden. */
function toggleWindow(): void {
	if (window?.isVisible() && window.isFocused()) return window.hide();
	// A global shortcut comes from another app: macOS brings this one forward only when asked to.
	if (process.platform === "darwin") app.focus({ steal: true });
	revealWindow();
}

/** Stops the coding agent's current turn in the omp this app started; the call goes on. */
function stopAgent(): void {
	if (omp) {
		omp.abort();
		return;
	}
	void dialog.showMessageBox({
		type: "info",
		message: "Stop works with the omp uRun Live starts",
		detail: "This window shows the page of an omp you started (or URUN_LIVE_PAGE_URL's): stop its agent there.",
	});
}

const AGENT_FOLDER = "The agent folder is where your agent works and saves its files. uRun Live restarts to change it, which ends a call that is on.";

function buildMenu(): void {
	const changeFolder: MenuItemConstructorOptions = {
		label: "Choose Agent Folder…",
		click: async () => {
			if (!(await confirmRestart("Choose another agent folder?", AGENT_FOLDER, "Choose Folder…"))) return;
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
		click: async () => {
			if (!(await confirmRestart("Use the default agent folder?", AGENT_FOLDER, "Use the Default"))) return;
			const { workspace: _chosen, ...settings } = readSettings();
			writeSettings(settings);
			app.relaunch();
			app.quit();
		},
	};
	// Where the user controls Cisco's binary, with the line Cisco's licence asks to be shown there.
	const openh264Switch: MenuItemConstructorOptions = {
		label: OPENH264_CREDIT,
		type: "checkbox",
		checked: readSettings().openh264 === true,
		click: async item => {
			try {
				await setOpenH264(item.checked);
			} catch (cause) {
				dialog.showErrorBox("OpenH264 could not be downloaded", cause instanceof Error ? cause.message : String(cause));
			}
			buildMenu();
		},
	};
	const accountMenu: MenuItemConstructorOptions = {
		label: "Account",
		submenu: [
			...(account.credits === undefined ? [] : [{ label: `${account.credits.toLocaleString("en-US")} credits left at the start`, enabled: false }]),
			{ label: "Credits…", click: () => openExternal(CREDITS_URL) },
			{ label: "Use Another Account…", enabled: account.ownKey, click: switchAccount },
		],
	};
	// Each shows its global shortcut; it gets a working accelerator of its own only when that one is taken.
	const item = (name: ShortcutName): MenuItemConstructorOptions => ({
		label: SHORTCUTS[name].label,
		accelerator: shortcuts?.[name].accelerator,
		registerAccelerator: !shortcuts?.[name].global,
		click: SHORTCUTS[name].run,
	});
	const template: MenuItemConstructorOptions[] = [
		...(process.platform === "darwin" ? [{ role: "appMenu" } as const] : []),
		{ label: "File", submenu: [changeFolder, useDefaultFolder, { type: "separator" }, process.platform === "darwin" ? { role: "close" } : { role: "quit" }] },
		accountMenu,
		{
			label: "Call",
			submenu: [item("bar"), item("mic"), talkMenuItem(), item("fast"), item("stop"), { type: "separator" }, item("window")],
		},
		{ role: "editMenu" },
		// No Reload: the call page has spent its code by then, so it would only end the call.
		// macOS adds its own full screen item to a View menu; Electron's role would show there twice (electron/electron#52821).
		{ label: "View", submenu: [{ role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, ...(process.platform === "darwin" ? [] : [{ type: "separator" } as const, { role: "togglefullscreen" } as const])] },
		{ role: "windowMenu" },
		{
			role: "help",
			submenu: [
				{ label: "Get Help…", click: () => openExternal(HELP_URL) },
				{ label: "Show Log", click: () => shell.showItemInFolder(logFile) },
				{ label: "Check for Updates…", click: () => void checkForUpdate(true) },
				{
					// FFmpeg is LGPL: its notice, source and the offer of it travel with the app (and Cisco's licence text on Linux).
					label: process.platform === "linux" ? "FFmpeg and OpenH264 Notices…" : "FFmpeg Notice and Source…",
					click: () => void shell.openPath(path.join(bundledFfmpegDir(), "NOTICE.txt")),
				},
				...(process.platform === "linux" ? [openh264Switch] : []),
			],
		},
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
function registerShortcut(name: ShortcutName): Shortcut {
	const { fallback, run } = SHORTCUTS[name];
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
	nativeTheme.themeSource = "dark";
	guardSession();
	shortcuts = {
		bar: registerShortcut("bar"),
		mic: registerShortcut("mic"),
		fast: registerShortcut("fast"),
		stop: registerShortcut("stop"),
		window: registerShortcut("window"),
	};
	startTalk();
	buildMenu();
	window = createWindow();
	textBar = createBar(text => sendCommand({ type: "say", text }));
	logFile = path.join(app.getPath("logs"), "omp.log");
	log = openLog(logFile);
	console.log(`uRun Live log: ${logFile}`);
	log(`uRun Live ${app.getVersion()} on ${process.platform}-${process.arch}`);
	// Before the call starts: its dialog must not cover a live one.
	await showMessage("Starting uRun Live…", "Getting ready.");
	await checkForUpdate(false);
	await start();
}

if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	// For this, Chromium listens for the other devices on the network during a call, and macOS asks the caller to allow
	// that. The page has the microphone, so its peers use the Mac's own address with or without it.
	app.commandLine.appendSwitch("disable-features", "WebRtcHideLocalIpsWithMdns");
	// Opening the app again (or its Dock icon) brings the window back, hidden or minimized.
	app.on("second-instance", revealWindow);
	app.on("activate", revealWindow);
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
