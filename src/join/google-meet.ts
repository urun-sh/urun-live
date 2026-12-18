/**
 * Google Meet as a guest. Ported from urun-sh/examples qwen-live/meeting/backend/meeting_runtime/
 * drivers/gmeet.py (3d7df62e), itself a port of Vexa's Apache-2.0 gmeet_join bricks.
 */
import type { CdpTab } from "./cdp";
import type { JoinDriver, JoinOutcome } from "./driver";
import { bodyText, buttonByText, firstVisible, found, sleep } from "./page-ui";

const NAME_INPUT = ['input[type="text"][aria-label="Your name"]', "input[jsname][type=\"text\"]", 'input[type="text"]:not([aria-hidden="true"])', 'input[placeholder*="name" i]'];
const JOIN_BUTTON_TEXT = ["Ask to join", "Join now", "Join anyway", "Join"];
/** Meet's guest page (late 2026) asks first whether to sign in; the name field comes after this. */
const GUEST_BUTTON_TEXT = ["Continue as guest", "Join as a guest"];
const CAMERA_ON = ['[aria-label*="Turn off camera"]'];
const MIC_OFF = ['[aria-label*="Turn on microphone"]'];
const LEAVE_BUTTON = ['button[aria-label="Leave call"]', 'button[aria-label*="Leave call"]'];
const CAMERA_OFF = ['[aria-label*="Turn on camera"]'];
const PRESENT_BUTTON = ['button[aria-label*="Share screen"]', 'button[aria-label*="Present now"]', 'button[data-tooltip*="Share screen"]', 'button[data-tooltip*="Present now"]'];
const STOP_PRESENTING = ['button[aria-label*="Stop presenting"]', 'button[aria-label*="Stop sharing"]'];
const STOP_PRESENTING_TEXT = ["Stop presenting", "Stop sharing"];
/** Some Meet builds ask what to present before the browser's own picker (here getDisplayMedia answers). */
const PRESENT_MENU_TEXT = ["Your entire screen", "Entire screen", "A window", "A tab"];
const UI_WAIT_MS = 10_000;
const BLOCKED = [
	"you can't join this video call",
	"you cannot join this video call",
	"check your meeting code",
	"invalid video call name",
	"this meeting link is invalid",
	// Not "sign in to join": the guest page shows "Or sign in to join" next to "Continue as guest".
	"you need permission to join",
];
const DENIED = [
	"denied your request",
	"your request to join was denied",
	"you were denied",
	"weren't allowed to join",
	"not allowed to join",
	"someone in the call denied",
	"no one responded to your request",
];
const ENDED = ["you left the meeting", "you have been removed", "you've been removed", "the call has ended", "meeting has ended", "call ended"];

const LOBBY_TIMEOUT_MS = 60_000;
const ADMISSION_TIMEOUT_MS = 5 * 60_000;
const POLL_MS = 1_000;

/** A meet.google.com meeting link, normalised to https://meet.google.com/<code>; null for anything
 *  else. Takes what people paste: no scheme, Slack's <...>, a /meet/ prefix, a query or a slash. */
export function googleMeetUrl(text: string): string | null {
	const bare = text.trim().replace(/^<([^|>]*)(?:\|[^>]*)?>$/, "$1");
	let url: URL;
	try {
		url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(bare) ? bare : `https://${bare}`);
	} catch {
		return null;
	}
	if (!/^https?:$/.test(url.protocol) || url.hostname.toLowerCase() !== "meet.google.com") return null;
	const code = /^\/(?:meet\/)?([a-z]{3}-[a-z]{4}-[a-z]{3}|lookup\/[\w-]+)\/?$/i.exec(url.pathname)?.[1];
	return code ? `https://meet.google.com/${code.toLowerCase()}` : null;
}

async function join(tab: CdpTab, url: string, name: string, onStatus: (text: string) => void, signal: AbortSignal): Promise<JoinOutcome> {
	const started = Date.now();
	const target = new URL(url);
	target.searchParams.set("hl", "en");
	await tab.send("Page.navigate", { url: target.toString() });

	let named = false;
	while (!named) {
		if (signal.aborted) return { outcome: "join_failure", detail: "cancelled" };
		const text = await bodyText(tab);
		const blocked = found(text, BLOCKED);
		if (blocked) {
			// Shown at once to a guest the meeting's access settings keep out; no knock reaches the host.
			const why = blocked.includes("join this video call")
				? "; it lets no guests without a Google account knock, and its host can set Meeting access to Open"
				: "";
			return { outcome: "join_failure", detail: `Meet says "${blocked}"${why}` };
		}
		if (await tab.click(buttonByText(GUEST_BUTTON_TEXT))) {
			await sleep(POLL_MS);
			continue;
		}
		if (await tab.click(firstVisible(NAME_INPUT))) {
			await tab.evaluate(`(() => { const el = ${firstVisible(NAME_INPUT)}; if (el) el.select(); })()`);
			await tab.typeText(name);
			named = true;
		} else if (await tab.evaluate<boolean>(`!!${buttonByText(JOIN_BUTTON_TEXT)}`)) {
			// A lobby with no name field: this browser is already known to Meet.
			named = true;
		} else if (Date.now() - started > LOBBY_TIMEOUT_MS) {
			return { outcome: "lobby_timeout", detail: "the Meet lobby never showed a name field" };
		} else {
			await sleep(POLL_MS);
		}
	}

	await tab.click(firstVisible(CAMERA_ON));
	await tab.click(firstVisible(MIC_OFF));
	while (!(await tab.click(buttonByText(JOIN_BUTTON_TEXT)))) {
		if (Date.now() - started > LOBBY_TIMEOUT_MS) return { outcome: "lobby_timeout", detail: "the Meet lobby never showed a join button" };
		await sleep(POLL_MS);
	}
	onStatus("asked to join; waiting for someone in the call to let me in");

	const askedAt = Date.now();
	while (Date.now() - askedAt < ADMISSION_TIMEOUT_MS) {
		if (signal.aborted) return { outcome: "join_failure", detail: "cancelled" };
		// Meet hides its toolbar until the pointer moves.
		await tab.moveMouse(640, 360 + (Math.random() > 0.5 ? 1 : -1)).catch(() => {});
		const text = await bodyText(tab);
		// Denial first: the waiting copy can outlive a denial in the page.
		const denied = found(text, DENIED);
		if (denied) return { outcome: "host_denied", detail: `Meet says "${denied}"` };
		if (await tab.evaluate<boolean>(`!!${firstVisible(LEAVE_BUTTON)}`).catch(() => false)) return { outcome: "admitted", ms: Date.now() - started };
		const ended = found(text, ENDED);
		if (ended) return { outcome: "ended", detail: `Meet says "${ended}"` };
		await sleep(POLL_MS);
	}
	return { outcome: "lobby_timeout", detail: `no one let me in within ${ADMISSION_TIMEOUT_MS / 60_000} minutes` };
}

/** Polls the page expression `finder` until it finds an element, for at most `ms`. */
async function waitFor(tab: CdpTab, finder: string, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	for (;;) {
		if (await tab.evaluate<boolean>(`!!${finder}`).catch(() => false)) return true;
		if (Date.now() > deadline) return false;
		await sleep(250);
	}
}

/** Meet hides its toolbar until the pointer moves. */
function showToolbar(tab: CdpTab): Promise<void> {
	return tab.moveMouse(640, 600 + (Math.random() > 0.5 ? 1 : -1)).catch(() => {});
}

const presenting = `(${firstVisible(STOP_PRESENTING)} || ${buttonByText(STOP_PRESENTING_TEXT)})`;

async function cameraOn(tab: CdpTab): Promise<boolean> {
	await showToolbar(tab);
	if (await tab.evaluate<boolean>(`!!${firstVisible(CAMERA_ON)}`).catch(() => false)) return true;
	if (!(await tab.click(firstVisible(CAMERA_OFF)))) return false;
	return waitFor(tab, firstVisible(CAMERA_ON), UI_WAIT_MS);
}

async function startPresenting(tab: CdpTab): Promise<boolean> {
	await showToolbar(tab);
	if (await tab.evaluate<boolean>(`!!${presenting}`).catch(() => false)) return true;
	if (!(await tab.click(firstVisible(PRESENT_BUTTON)))) return false;
	const deadline = Date.now() + UI_WAIT_MS;
	while (Date.now() < deadline) {
		if (await tab.evaluate<boolean>(`!!${presenting}`).catch(() => false)) return true;
		await tab.click(buttonByText(PRESENT_MENU_TEXT)).catch(() => false);
		await sleep(250);
	}
	return false;
}

async function stopPresenting(tab: CdpTab): Promise<boolean> {
	await showToolbar(tab);
	const stopped = `(${presenting} ? null : document)`;
	if (!(await tab.click(presenting).catch(() => false))) return tab.evaluate<boolean>(`!!${stopped}`).catch(() => false);
	return waitFor(tab, stopped, UI_WAIT_MS);
}

export const googleMeet: JoinDriver = {
	label: "Google Meet",
	hosts: "meet.google.com",
	match: googleMeetUrl,
	join,
	async gone(tab) {
		const ended = found(await bodyText(tab), ENDED);
		return ended ? `Meet says "${ended}"` : null;
	},
	async leave(tab) {
		await tab.moveMouse(640, 360).catch(() => {});
		await tab.click(firstVisible(LEAVE_BUTTON)).catch(() => false);
		await sleep(800);
		// Meet may ask whether to end the call for everyone; a guest just leaves.
		await tab.click(buttonByText(["Just leave the call", "Leave call", "Leave"])).catch(() => false);
	},
	cameraOn,
	startPresenting,
	stopPresenting,
};
