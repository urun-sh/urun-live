/**
 * What the caller is told before macOS asks for the microphone, the camera or Screen Recording:
 * the system's own prompt is one line from the OS, so the app says first what it is for and what
 * will happen next. Windows and Linux ask nothing of the app, so nothing is said there. Plain
 * strings and decisions, no Electron, so they run under `node --test`.
 */

export type Device = "microphone" | "camera" | "screen";
export type MediaStatus = "not-determined" | "granted" | "denied" | "restricted" | "unknown";
/** allow: go on. ask: explain, then let the OS ask. settings: the OS will not ask again; explain where to turn it on. */
export type Decision = "allow" | "ask" | "settings";

export function decide(platform: NodeJS.Platform, status: MediaStatus): Decision {
	if (platform !== "darwin") return "allow";
	if (status === "not-determined") return "ask";
	if (status === "denied" || status === "restricted") return "settings";
	return "allow";
}

const NAMES: Record<Device, string> = { microphone: "microphone", camera: "camera", screen: "screen" };
const PANES: Record<Device, string> = {
	microphone: "Privacy_Microphone",
	camera: "Privacy_Camera",
	screen: "Privacy_ScreenCapture",
};
const SETTINGS_URL = "x-apple.systempreferences:com.apple.preference.security?";

const ASK: Record<Device, { title: string; detail: string }> = {
	microphone: {
		title: "Let uRun Live hear you?",
		detail: "To talk with your agent, uRun Live needs to use your microphone. Your Mac will ask you next: choose Allow.",
	},
	camera: {
		title: "Show your camera to your agent?",
		detail: "uRun Live uses your camera only while you have it turned on in the call. Your Mac will ask you next: choose Allow.",
	},
	screen: {
		title: "Let uRun Live see your screen?",
		detail: "To show your screen to your agent, uRun Live needs Screen Recording. Your Mac will ask you next: choose Open System Settings and turn on uRun Live. You may have to reopen uRun Live afterwards.",
	},
};

export interface Explanation {
	title: string;
	detail: string;
	/** The button that goes on. */
	button: string;
	/** The System Settings pane for this device. */
	pane: string;
}

export function explanation(device: Device, kind: "ask" | "settings"): Explanation {
	const pane = `${SETTINGS_URL}${PANES[device]}`;
	if (kind === "ask") return { ...ASK[device], button: "Continue", pane };
	return {
		title: `uRun Live cannot use your ${NAMES[device]}`,
		detail: `It is turned off for uRun Live. Turn it on in System Settings, under Privacy & Security, then ${device === "screen" ? "reopen uRun Live" : "try again"}.`,
		button: "Open System Settings",
		pane,
	};
}

/** What acting on this Mac's own screen takes, in the order the caller is asked. */
export type Grant = "accessibility" | "screen" | "microphone";

export const GRANTS: Record<Grant, { title: string; why: string; pane: string }> = {
	accessibility: {
		title: "Accessibility",
		why: "To click and type for you, and to stop when you use your own mouse or keyboard.",
		pane: `${SETTINGS_URL}Privacy_Accessibility`,
	},
	screen: {
		title: "Screen Recording",
		why: "To see what is on your screen while fast mode is on. If your Mac offers Quit & Reopen, choose it. When fast mode first starts, your Mac may ask once more: choose Allow.",
		pane: `${SETTINGS_URL}${PANES.screen}`,
	},
	microphone: { title: "Microphone", why: "To hear you.", pane: `${SETTINGS_URL}${PANES.microphone}` },
};
