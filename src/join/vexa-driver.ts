/**
 * A JoinDriver over the vendored Vexa join layer (vexa/, Apache-2.0): the service's web client is
 * Vexa's, the outcome is ours. Vexa's hooks are module state, which holds because a process has at
 * most one room (index.ts).
 */
import type { Page } from "playwright-core";
import type { JoinDriver, JoinOutcome, JoinRequest, MeetingChatMessage } from "./driver";
import { readMeetingChat, sendMeetingChat } from "./meeting-chat";
import { AdmissionError, GOOGLE_JOIN_REFUSED, type JoinState, joinMeeting, type Platform, UiLocaleMismatchError } from "./vexa";

/** How long a guest waits for the host before the join gives up. */
const ADMISSION_TIMEOUT_MS = 5 * 60_000;

const STATUS: Record<JoinState, string> = {
	joining: "opening the meeting",
	awaiting_admission: "asked to join; waiting for the host to admit me",
	admitted: "admitted",
	rejected: "the host turned the request down",
	blocked: "the meeting refused the guest",
	leaving: "leaving",
	needs_human_help: "stuck; the page needs a person",
};

/** A pasted link (no scheme, Slack's <url|label>) as a URL, when its host passes `host`. */
export function linkOn(text: string, host: (hostname: string) => boolean): URL | null {
	const bare = text.trim().replace(/^<([^|>]*)(?:\|[^>]*)?>$/, "$1");
	let url: URL;
	try {
		url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(bare) ? bare : `https://${bare}`);
	} catch {
		return null;
	}
	if (!/^https?:$/.test(url.protocol) || !host(url.hostname.toLowerCase())) return null;
	url.protocol = "https:";
	return url;
}

/** Why a Vexa join threw, as an outcome. */
export function joinError(error: unknown): JoinOutcome {
	const detail = error instanceof Error ? error.message : String(error);
	if (error instanceof AdmissionError) {
		if (error.outcome === "denial" && !detail.startsWith(GOOGLE_JOIN_REFUSED)) return { outcome: "host_denied", detail };
		if (error.outcome === "lobby_timeout") return { outcome: "lobby_timeout", detail };
		return { outcome: "join_failure", detail };
	}
	if (error instanceof UiLocaleMismatchError) return { outcome: "join_failure", detail: `the page is not in English: ${detail}` };
	return { outcome: "join_failure", detail };
}

/** Unmutes the bot once admitted. With `muteControl` (the control a live microphone shows), a microphone already on
 *  ends the wait at once instead of waiting out the unmute control it will never show. */
async function turnOnMicrophone(page: Page, { unmute, muteControl }: VexaService, request: JoinRequest): Promise<void> {
	const off = page.locator(unmute).first();
	try {
		await (muteControl ? off.or(page.locator(muteControl)).first() : off).waitFor({ state: "visible", timeout: 5_000 });
		if (muteControl && !(await off.isVisible())) return request.log("microphone already on");
		await off.click({ timeout: 5_000 });
		request.log("microphone turned on");
	} catch {
		request.log(`no muted microphone control (${unmute}); the microphone is taken to be on`);
	}
}

export interface VexaService {
	label: string;
	hosts: string;
	platform: Platform;
	match(link: string): string | null;
	/** Vexa's removal monitor for the service. */
	watch(page: Page, onRemoval: () => void): () => void;
	/** People other than the bot in the call, read from the page; undefined when it can't tell. */
	others?(page: Page): Promise<number | undefined>;
	/** Vexa's guest leave for the service. */
	leave(page: Page): Promise<unknown>;
	/** Google Meet: knocks per join. Meet refuses a random share of guest knocks (Vexa's refusal.ts) and a
	 *  refused knock never reaches the host, so the bot knocks again; each re-knock keeps the guest state
	 *  (Vexa's matrix had the wipe doing worse). */
	maxKnocks?: number;
	/** The in-call control that turns the bot's microphone on. Vexa's joins are a recorder's and can leave
	 *  the microphone muted; the bot speaks, so it unmutes once admitted. */
	unmute: string;
	/** The control a live microphone shows: with it, a join whose microphone is already on goes on at once. */
	muteControl?: string;
}

export function vexaDriver(service: VexaService): JoinDriver {
	// Vexa's chat modules read and post Google Meet's and Jitsi's own chat.
	const chat = service.platform === "google_meet" || service.platform === "jitsi" ? service.platform : undefined;
	return {
		label: service.label,
		hosts: service.hosts,
		platform: service.platform,
		match: link => service.match(link),
		async join(page: Page, request: JoinRequest): Promise<JoinOutcome> {
			const started = Date.now();
			try {
				const result = await joinMeeting(page, {
					meetingUrl: request.url,
					platform: service.platform,
					botName: request.name,
					waitingRoomTimeoutMs: ADMISSION_TIMEOUT_MS,
					googleKnock: service.maxKnocks ? { maxKnocks: service.maxKnocks } : undefined,
					hooks: {
						onState: state => request.onStatus(STATUS[state]),
						onLog: line => request.log(line),
						onCheckpoint: (shotPage, path) => request.onCheckpoint(shotPage, path.replace(/^.*\//, "").replace(/\.png$/, "")),
					},
				});
				if (result.admitted) {
					await turnOnMicrophone(page, service, request);
					return { outcome: "admitted", ms: Date.now() - started };
				}
				return { outcome: "lobby_timeout", detail: `nobody admitted me within ${ADMISSION_TIMEOUT_MS / 60_000} minutes` };
			} catch (error) {
				return joinError(error);
			}
		},
		watch(page: Page, onGone: (why: string) => void): () => void {
			return service.watch(page, () => onGone(`removed from the ${service.label} call, or it ended`));
		},
		...(service.others && { others: service.others }),
		async leave(page: Page): Promise<void> {
			await service.leave(page);
		},
		...(chat && {
			readChat: (page: Page, name: string, onMessage: (message: MeetingChatMessage) => void) => readMeetingChat(page, chat, name, onMessage),
			sendChat: (page: Page, text: string) => sendMeetingChat(page, chat, text),
		}),
	};
}
