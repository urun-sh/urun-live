// bun test test/meet-chat.test.ts: the meeting chat as Vexa's vendored modules read and post it, on
// Vexa's Meet chat fixtures and Teams and Zoom panels shaped as Vexa's tests shape them, in a real
// headless Chromium (URUN_LIVE_CHROMIUM or Playwright's) driven through playwright-core as a room
// drives it; and the bridge's meeting frames.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Browser, chromium, type Page } from "playwright-core";

import { BridgeAudio, type BridgeHandlers, type MeetingChat } from "../src/bridge-audio";
import type { MeetingChatMessage } from "../src/join/driver";
import { googleMeet } from "../src/join/google-meet";
import { teams } from "../src/join/teams";
import { zoom } from "../src/join/zoom";
import { findChromium } from "../src/screen";

const chrome = findChromium();

/** Meet's fixture page in `lang`, where a click on Send posts the field's text under `self`, as Meet does. */
async function meetPage(browser: Browser, lang: string, self: string): Promise<Page> {
	const page = await browser.newPage();
	await page.setContent(fs.readFileSync(path.join(import.meta.dir, "fixtures/vexa", `meet-chat-${lang}.html`), "utf8"));
	await page.evaluate(`window.selfLabel = ${JSON.stringify(self)}`);
	await page.addScriptTag({ path: path.join(import.meta.dir, "fixtures/meet-chat-page.js") });
	return page;
}

const postAs = (page: Page, sender: string, text: string) => page.evaluate(`post(${JSON.stringify(sender)}, ${JSON.stringify(text)})`);

/** The reader's messages, awaited one at a time as they arrive. */
function inbox(): { onMessage: (message: MeetingChatMessage) => void; next(): Promise<MeetingChatMessage> } {
	const arrived: MeetingChatMessage[] = [];
	let waiting: PromiseWithResolvers<MeetingChatMessage> | undefined;
	return {
		onMessage: message => {
			if (waiting) waiting.resolve(message);
			else arrived.push(message);
			waiting = undefined;
		},
		next: () => {
			const message = arrived.shift();
			if (message) return Promise.resolve(message);
			waiting = Promise.withResolvers();
			return waiting.promise;
		},
	};
}

const lines = (page: Page) => page.evaluate<string[]>("chatLines()");

describe.skipIf(!chrome)("the Google Meet driver's chat (Vexa's modules)", () => {
	let browser: Browser;
	beforeAll(async () => {
		browser = await chromium.launch({ executablePath: chrome, args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"] });
	});
	afterAll(() => browser?.close());

	for (const [lang, self, person] of [
		["en", "You", "Bob"],
		["de", "Sie", "Lena"],
	] as const) {
		it(`${lang}: hands on others' new lines, posts with trusted input once the line shows, and never hands on its own`, async () => {
			const page = await meetPage(browser, lang, self);
			const got = inbox();
			const stop = await googleMeet.readChat!(page, "uRun", got.onMessage);
			await postAs(page, person, "what is the repo link?");
			expect(await got.next()).toMatchObject({ from: person, text: "what is the repo link?" });
			expect(await googleMeet.sendChat!(page, "It is https://github.com/urun-sh/urun-live")).toEqual({ outcome: "sent" });
			expect((await lines(page)).at(-1)).toBe("It is https://github.com/urun-sh/urun-live");
			// The bot's own line came before this one: had the reader handed it on, it would be next.
			await postAs(page, person, "thanks");
			expect(await got.next()).toMatchObject({ from: person, text: "thanks" });
			stop();
			await page.close();
		}, 30_000);
	}

	it("posts long text as several lines of at most 500 characters, in order", async () => {
		const page = await meetPage(browser, "en", "You");
		// 1,649 characters: four lines.
		const text = Array.from({ length: 220 }, (_, n) => `word${n}`).join(" ");
		expect(await googleMeet.sendChat!(page, text)).toEqual({ outcome: "sent" });
		const posted = (await lines(page)).slice(1);
		expect(posted.length).toBe(4);
		expect(posted.every(line => line.length <= 500)).toBe(true);
		expect(posted.join(" ")).toBe(text);
		await page.close();
	}, 60_000);

	it("says why when the chat has no field to type in", async () => {
		const page = await meetPage(browser, "en", "You");
		await page.evaluate(`document.querySelector('[data-fixture-id="composer"]').remove()`);
		expect(await googleMeet.sendChat!(page, "hello")).toEqual({ outcome: "failed", detail: "I can't find the meeting chat's text field" });
		await page.close();
	}, 30_000);
});

/** A Teams or Zoom chat panel (fixtures/teams-zoom-chat-page.js) where the local participant is `self`. */
async function panelPage(browser: Browser, platform: "teams" | "zoom", self: string): Promise<Page> {
	const page = await browser.newPage();
	await page.setContent("<!doctype html><body></body>");
	await page.evaluate(`window.platform = ${JSON.stringify(platform)}; window.selfLabel = ${JSON.stringify(self)}`);
	await page.addScriptTag({ path: path.join(import.meta.dir, "fixtures/teams-zoom-chat-page.js") });
	return page;
}

describe.skipIf(!chrome)("the Teams and Zoom drivers' chat (Vexa's modules)", () => {
	let browser: Browser;
	beforeAll(async () => {
		browser = await chromium.launch({ executablePath: chrome, args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"] });
	});
	afterAll(() => browser?.close());

	for (const [platform, driver] of [
		["teams", teams],
		["zoom", zoom],
	] as const) {
		it(`${platform}: opens the panel, hands on only new lines from others, posts with trusted typing once the line shows`, async () => {
			const page = await panelPage(browser, platform, "uRun");
			const got = inbox();
			const stop = await driver.readChat!(page, "uRun", got.onMessage);
			await postAs(page, "Bob", "what is the repo link?");
			// The line the panel held when it opened came first: had the reader handed it on, it would be next.
			expect(await got.next()).toMatchObject({ from: "Bob", text: "what is the repo link?" });
			expect(await driver.sendChat!(page, "It is https://github.com/urun-sh/urun-live")).toEqual({ outcome: "sent" });
			expect((await lines(page)).at(-1)).toBe("It is https://github.com/urun-sh/urun-live");
			await postAs(page, "Bob", "thanks");
			expect(await got.next()).toMatchObject({ from: "Bob", text: "thanks" });
			stop();
			await page.close();
		}, 30_000);
	}

	it("says so when a typed message never shows in the chat", async () => {
		const page = await panelPage(browser, "teams", "uRun");
		const stop = await teams.readChat!(page, "uRun", () => {});
		await page.evaluate("window.dropPosts = true");
		expect(await teams.sendChat!(page, "hello")).toEqual({ outcome: "failed", detail: "the message did not show up in the meeting chat" });
		stop();
		await page.close();
	}, 30_000);

	it("says why when the meeting has no chat to type in", async () => {
		const page = await browser.newPage();
		expect(await zoom.sendChat!(page, "hello")).toEqual({ outcome: "failed", detail: "I can't find the meeting chat's text field" });
		await page.close();
	}, 30_000);
});

describe("the bridge's meeting frames", () => {
	it("hands the call the meeting, its chat and post answers, and drops malformed ones", async () => {
		const got: unknown[] = [];
		const server = Bun.serve({
			port: 0,
			fetch: (request, srv) => (srv.upgrade(request) ? undefined : new Response("no", { status: 400 })),
			websocket: {
				open: socket => {
					socket.send(JSON.stringify({ type: "meeting", url: "https://meet.google.com/abc-defg-hij" }));
					socket.send(JSON.stringify({ type: "meeting", url: 5 }));
					socket.send(JSON.stringify({ type: "meeting-chat", from: "Keegan", text: "link please", at: 5 }));
					socket.send(JSON.stringify({ type: "meeting-chat", from: "Keegan", text: "   " }));
					socket.send(JSON.stringify({ type: "meeting-chat-sent", id: "a", ok: false, detail: "chat is off" }));
					socket.send(JSON.stringify({ type: "meeting-chat-sent", id: "b", ok: true }));
				},
				message: () => {},
			},
		});
		const handlers = new Proxy({} as BridgeHandlers, {
			get: (_target, name) =>
				name === "onMeeting"
					? (url: string) => got.push({ url })
					: name === "onMeetingChat"
						? (message: MeetingChat) => got.push(message)
						: name === "onMeetingChatSent"
							? (id: string, ok: boolean, detail: string | undefined) => got.push({ id, ok, detail })
							: () => {},
		});
		const bridge = await BridgeAudio.open(`ws://127.0.0.1:${server.port}/`, handlers);
		// The frames arrive on the socket's own schedule: wait for the last one the server sends.
		for (const end = Date.now() + 3_000; got.length < 4 && Date.now() < end; await Bun.sleep(20));
		bridge.end("done");
		server.stop(true);
		expect(got).toEqual([
			{ url: "https://meet.google.com/abc-defg-hij" },
			{ from: "Keegan", text: "link please", at: 5 },
			{ id: "a", ok: false, detail: "chat is off" },
			{ id: "b", ok: true, detail: undefined },
		]);
	});
});
