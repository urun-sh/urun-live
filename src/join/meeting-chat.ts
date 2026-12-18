/**
 * The meeting's own chat, read and written with Vexa's chat modules (src/join/vexa-chat/, Apache-2.0).
 * The readers and the page half of the Meet and Jitsi sender run in the meeting page:
 * meeting-chat-page.ts, bundled once and evaluated there (CDP evaluation, so the page's CSP does not
 * apply). Posting on Google Meet and Jitsi is Vexa's createChatSender: on Meet a trusted Playwright
 * fill and click on the field the page marked, with the page-side send as its fallback; on Jitsi the
 * conference's own sendTextMessage. On Teams and Zoom it is Vexa's v0.10.7 senders: trusted clicks
 * and typing into the panel's field. A post counts only once its line shows in the meeting.
 *
 * Teams and Zoom render the chat only while its panel is open, and their readers cannot tell the
 * bot's own lines: the reader opens the panel, skips what was there before, and takes a line that
 * matches a recent post of the bot's as that post landing, never as a message.
 */
import type { Page } from "playwright-core";
import { chunkText } from "../protocol";
import type { ChatSendOutcome, MeetingChatMessage } from "./driver";
import { type ChatSendFailure, createChatSender } from "./vexa-chat/chat-sender";
import { sendTeamsChat, sendZoomChat } from "./vexa-chat/teams-zoom-send";
import type { Platform } from "./vexa";

/** Longest message the bot posts: longer text goes as several, split at whitespace. */
export const CHAT_MAX_CHARS = 500;
/** The page function the reader hands each message to. */
const CHAT_BINDING = "__urunMeetingChat";
/** How long a Teams or Zoom post may take to show in the chat before it is a failure (Vexa's Meet wait). */
const LAND_WAIT_MS = 8_000;
/** How long the bot's own line is told apart from others' by its text alone. */
const OWN_LINE_MS = 60_000;
/** How long the reader waits for an opened Teams or Zoom panel to list its messages. */
const PANEL_WAIT_MS = 10_000;
/** The chat button while the panel is closed: Vexa's v0.10.7 chat buttons (services/chat.ts). Teams'
 *  button toggles, so it is pressed only when not already pressed. */
const OPEN_CHAT = {
	teams: '#chat-button:not([aria-pressed="true"]), button[data-tid*="chat"]:not([aria-pressed="true"]), button[aria-label*="Chat"]:not([disabled]):not([aria-pressed="true"])',
	zoom: 'button[aria-label*="open the chat panel"], button[aria-label*="open chat"]',
};

const SEND_FAILURES: Record<ChatSendFailure, string> = {
	unsupported_platform: "this meeting service has no chat I can post in",
	no_composer: "I can't find the meeting chat's text field",
	not_landed: "the message did not show up in the meeting chat",
	no_chat_api: "the meeting page has no chat I can post in",
	page_error: "the meeting page failed while posting",
	empty_text: "the message is empty",
};

/** The bot's Teams and Zoom posts by their text, while they may still show up in the reader. */
interface OwnLine {
	at: number;
	landed: () => void;
}
const ownLines = new WeakMap<Page, Map<string, OwnLine>>();

/** Chat lines compare with their whitespace collapsed: the panels re-flow what was typed. */
const lineKey = (text: string) => text.replace(/\s+/g, " ").trim();

let pageScript: Promise<string> | undefined;

/** Vexa's chat modules as one page script (meeting-chat-page.ts), built on first use. */
function chatPageScript(): Promise<string> {
	pageScript ??= Bun.build({ entrypoints: [`${import.meta.dir}/meeting-chat-page.ts`], target: "browser", format: "iife" }).then(build => {
		const [script] = build.outputs;
		if (!build.success || !script) throw new AggregateError(build.logs, "bundling the meeting chat page script failed");
		return script.text();
	});
	return pageScript;
}

/** Watches the meeting chat for others' messages (the bot's own, posted or under `name`, are
 *  skipped); resolves with the function that stops it. */
export async function readMeetingChat(page: Page, platform: Platform, name: string, onMessage: (message: MeetingChatMessage) => void): Promise<() => void> {
	await page.evaluate(await chatPageScript());
	const own = platform === "teams" || platform === "zoom" ? new Map<string, OwnLine>() : undefined;
	await page.exposeFunction(CHAT_BINDING, (sender: string, text: string) => {
		const line = own?.get(lineKey(text));
		if (line && Date.now() - line.at < OWN_LINE_MS) {
			// Its line shown: the post landed, and the reader never lists the same sender and text again.
			own?.delete(lineKey(text));
			return line.landed();
		}
		if (own && sender === name) return;
		onMessage({ from: sender, text, at: Date.now() });
	});
	if (platform === "teams" || platform === "zoom") {
		const button = page.locator(OPEN_CHAT[platform]).first();
		if (await button.isVisible().catch(() => false)) await button.click({ timeout: 5_000 });
	}
	await page.evaluate(
		({ platform, name, binding }) => {
			const page = globalThis as unknown as Record<string, any>;
			const utils = page.VexaBrowserUtils;
			// Teams' and Zoom's readers hand on every line the open panel already lists: those wait for `live`.
			page.__urunChatLive = platform === "google_meet" || platform === "jitsi";
			const onMessage = (message: { sender: string; text: string }) => page.__urunChatLive && page[binding](message.sender, message.text);
			page.__urunChatReader?.destroy();
			page.__urunChatReader =
				platform === "jitsi"
					? utils.createJitsiChat({ onMessage })
					: platform === "teams"
						? utils.createTeamsChat({ onMessage })
						: platform === "zoom"
							? utils.createZoomChat({ onMessage })
							: utils.createGmeetChat({ selfName: name, onMessage });
		},
		{ platform, name, binding: CHAT_BINDING },
	);
	if (own) {
		// The reader scans a panel's lines as it finds the panel; from then on, lines are new.
		await page.waitForFunction(() => (globalThis as unknown as Record<string, any>).__urunChatReader.getState().matchedContainer, null, { timeout: PANEL_WAIT_MS }).catch(() => {});
		await page.evaluate(() => {
			(globalThis as unknown as Record<string, any>).__urunChatLive = true;
		});
		ownLines.set(page, own);
	}
	return () => {
		ownLines.delete(page);
		void page.evaluate(() => (globalThis as unknown as Record<string, any>).__urunChatReader?.destroy()).catch(() => {});
	};
}

/** Posts `text` in the meeting chat, in parts of at most CHAT_MAX_CHARS, each checked to have landed;
 *  a part that fails stops the rest. */
export async function sendMeetingChat(page: Page, platform: Platform, text: string): Promise<ChatSendOutcome> {
	const parts = chunkText(text, CHAT_MAX_CHARS);
	if (parts.length === 0) return { outcome: "failed", detail: SEND_FAILURES.empty_text };
	if (platform === "teams" || platform === "zoom") {
		for (const part of parts) {
			const failure = await sendTeamsOrZoom(page, platform, part);
			if (failure) return { outcome: "failed", detail: failure };
		}
		return { outcome: "sent" };
	}
	await page.evaluate(await chatPageScript());
	const sender = createChatSender(page, { platform });
	for (const part of parts) {
		const result = await sender.send(part);
		if (!result.sent) return { outcome: "failed", detail: SEND_FAILURES[result.reason] };
	}
	return { outcome: "sent" };
}

/** One part through Vexa's Teams or Zoom sender: undefined once its line shows in the chat (or, with
 *  no reader to see it, once the sender is done), else why not. */
async function sendTeamsOrZoom(page: Page, platform: "teams" | "zoom", text: string): Promise<string | undefined> {
	const own = ownLines.get(page);
	const landed = Promise.withResolvers<boolean>();
	const key = lineKey(text);
	if (own) {
		for (const [stale, line] of own) if (Date.now() - line.at >= OWN_LINE_MS) own.delete(stale);
		own.set(key, { at: Date.now(), landed: () => landed.resolve(true) });
	}
	const log = (line: string) => console.log(`[chat] ${line}`);
	if (!(await (platform === "teams" ? sendTeamsChat : sendZoomChat)(page, text, log))) {
		own?.delete(key);
		return SEND_FAILURES.no_composer;
	}
	if (!own) return undefined;
	const shown = await Promise.race([landed.promise, Bun.sleep(LAND_WAIT_MS).then(() => false)]);
	return shown ? undefined : SEND_FAILURES.not_landed;
}
