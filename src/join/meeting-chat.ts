/**
 * The meeting's own chat, read and written with Vexa's chat modules (src/join/vexa-chat/, Apache-2.0).
 * The reader and the page half of the sender run in the meeting page: meeting-chat-page.ts, bundled
 * once and evaluated there (CDP evaluation, so the page's CSP does not apply). Posting is Vexa's
 * createChatSender: on Google Meet a trusted Playwright fill and click on the field the page marked,
 * with the page-side send as its fallback; on Jitsi the conference's own sendTextMessage. A post
 * counts only once its line shows in the meeting.
 */
import type { Page } from "playwright-core";
import { chunkText } from "../protocol";
import type { ChatSendOutcome, MeetingChatMessage } from "./driver";
import { type ChatSendFailure, createChatSender } from "./vexa-chat/chat-sender";

export type ChatPlatform = "google_meet" | "jitsi";

/** Longest message the bot posts: longer text goes as several, split at whitespace. */
export const CHAT_MAX_CHARS = 500;
/** The page function the reader hands each message to. */
const CHAT_BINDING = "__urunMeetingChat";

const SEND_FAILURES: Record<ChatSendFailure, string> = {
	unsupported_platform: "this meeting service has no chat I can post in",
	no_composer: "I can't find the meeting chat's text field",
	not_landed: "the message did not show up in the meeting chat",
	no_chat_api: "the meeting page has no chat I can post in",
	page_error: "the meeting page failed while posting",
	empty_text: "the message is empty",
};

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
export async function readMeetingChat(page: Page, platform: ChatPlatform, name: string, onMessage: (message: MeetingChatMessage) => void): Promise<() => void> {
	await page.evaluate(await chatPageScript());
	await page.exposeFunction(CHAT_BINDING, (sender: string, text: string) => onMessage({ from: sender, text, at: Date.now() }));
	await page.evaluate(
		({ platform, name, binding }) => {
			const page = globalThis as unknown as Record<string, any>;
			const onMessage = (message: { sender: string; text: string }) => page[binding](message.sender, message.text);
			page.__urunChatReader?.destroy();
			page.__urunChatReader =
				platform === "jitsi" ? page.VexaBrowserUtils.createJitsiChat({ onMessage }) : page.VexaBrowserUtils.createGmeetChat({ selfName: name, onMessage });
		},
		{ platform, name, binding: CHAT_BINDING },
	);
	return () => {
		void page.evaluate(() => (globalThis as unknown as Record<string, any>).__urunChatReader?.destroy()).catch(() => {});
	};
}

/** Posts `text` in the meeting chat, in parts of at most CHAT_MAX_CHARS, each checked to have landed;
 *  a part that fails stops the rest. */
export async function sendMeetingChat(page: Page, platform: ChatPlatform, text: string): Promise<ChatSendOutcome> {
	await page.evaluate(await chatPageScript());
	const sender = createChatSender(page, { platform });
	const parts = chunkText(text, CHAT_MAX_CHARS);
	if (parts.length === 0) return { outcome: "failed", detail: SEND_FAILURES.empty_text };
	for (const part of parts) {
		const result = await sender.send(part);
		if (!result.sent) return { outcome: "failed", detail: SEND_FAILURES[result.reason] };
	}
	return { outcome: "sent" };
}
