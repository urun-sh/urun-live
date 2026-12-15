// bun test test/browser-activity.test.ts: the agent's input on the shared browser as the call shows it
// (cursor, action log, tab strip), on the call's real headless Chromium (Playwright's, or URUN_LIVE_CHROMIUM).
import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { BrowserTab } from "../src/act";
import { activityLine, type BrowserActivity, parseDrain } from "../src/browser-activity";
import { type CallTab, findChromium, ScreenShare } from "../src/screen";

describe("parseDrain", () => {
	it("keeps well-formed activities, clamps points into the viewport, and drops the rest", () => {
		const json = JSON.stringify({
			title: "  Shop  ",
			events: [
				{ kind: "move", x: 0.5, y: 1.4 },
				{ kind: "press", x: -2, y: 0.25, label: "Buy" },
				{ kind: "press", x: "1", y: 0.5, label: "no x" },
				{ kind: "key", key: "a" },
				{ kind: "key", key: "Enter" },
				{ kind: "type", label: 7 },
				{ kind: "open", url: "https://evil.example/" },
				null,
				{ kind: "scroll" },
			],
		});
		expect(parseDrain(json)).toEqual({
			title: "Shop",
			activities: [
				{ kind: "move", x: 0.5, y: 1 },
				{ kind: "press", x: 0, y: 0.25, label: "Buy" },
				{ kind: "key", key: "Enter" },
				{ kind: "type", label: "" },
				{ kind: "scroll" },
			],
		});
	});

	it("reads nothing from a drain that is not JSON", () => {
		expect(parseDrain("undefined")).toEqual({ title: "", activities: [] });
	});
});

describe("activityLine", () => {
	it("names what was clicked, typed in, chosen or opened; moves and unnamed clicks have no line", () => {
		expect(activityLine({ kind: "move", x: 0, y: 0 })).toBeUndefined();
		expect(activityLine({ kind: "press", x: 0, y: 0, label: "" })).toBeUndefined();
		expect(activityLine({ kind: "press", x: 0, y: 0, label: "Sign in" })).toBe("Clicked “Sign in”");
		expect(activityLine({ kind: "type", label: "" })).toBe("Typing in a field");
		expect(activityLine({ kind: "select", label: "Size" })).toBe("Chose an option in “Size”");
		expect(activityLine({ kind: "open", url: "https://example.com/" })).toBe("Opened example.com");
		expect(activityLine({ kind: "open", url: `https://example.com/${"a".repeat(100)}` })).toHaveLength(87);
		expect(activityLine({ kind: "open", url: "data:text/html,hi" })).toBeUndefined();
	});
});

const PAGE = `<!doctype html><title>Checkout</title><body style="margin:0">
<button id="pay" style="position:absolute;left:100px;top:100px;width:200px;height:60px">Pay now</button>
<input id="email" aria-label="Email" style="position:absolute;left:100px;top:300px;width:300px;height:40px">
<button id="hidden" style="position:absolute;left:600px;top:100px" aria-label="Untrusted">x</button>
<script>window.seen = typeof window.__urunLiveActivity;</script>
</body>`;

const chrome = findChromium();

describe.skipIf(!chrome)("the shared browser's activity", () => {
	const server = Bun.serve({ port: 0, fetch: () => new Response(PAGE, { headers: { "content-type": "text/html" } }) });
	const activities: BrowserActivity[] = [];
	const tabs: { tabs: CallTab[]; shown?: string }[] = [];
	const share = new ScreenShare({
		state: () => {},
		h264: () => {},
		failed: () => {},
		activity: activity => activities.push(activity),
		tabs: (list, shown) => tabs.push({ tabs: list, shown }),
	});
	let tab: BrowserTab;
	const url = `http://127.0.0.1:${server.port}/checkout`;

	// Chromium reports on its own clock (target events, the 100 ms drain): wait for what it sends.
	async function until<T>(read: () => T | undefined, ms = 5_000): Promise<T> {
		for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) {
			const value = read();
			if (value !== undefined) return value;
		}
		throw new Error("timed out");
	}

	beforeAll(async () => {
		await share.startBrowser(chrome as string);
		await fetch(`${share.cdpUrl}/json/new?${url}`, { method: "PUT" });
		await until(() => tabs.find(sent => sent.tabs.some(entry => entry.url === url && entry.title === "Checkout") && sent.shown));
		tab = (await share.browserTab()) as BrowserTab;
		await until(() => activities.find(activity => activity.kind === "open"));
	}, 60_000);

	afterAll(() => {
		share.stop();
		server.stop(true);
	});

	it("lists the opened tab, without the start page, as the one shown", () => {
		const last = tabs[tabs.length - 1];
		expect(last.tabs).toEqual([{ id: last.shown as string, title: "Checkout", url }]);
		expect(activities.filter(activity => activity.kind === "open").map(activity => activityLine(activity))).toContain(`Opened 127.0.0.1:${server.port}/checkout`);
	});

	it("reports trusted pointer, typing and keys, and nothing the page script does or can see", async () => {
		activities.length = 0;
		const mouse = (type: string, x: number, y: number) => tab.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
		// The page's own click is no trusted input.
		await tab.send("Runtime.evaluate", { expression: "document.getElementById('hidden').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))" });
		await mouse("mouseMoved", 150, 120);
		await mouse("mousePressed", 200, 130);
		await mouse("mouseReleased", 200, 130);
		await mouse("mousePressed", 250, 320);
		await mouse("mouseReleased", 250, 320);
		await tab.send("Input.insertText", { text: "me@example.com" });
		await tab.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
		await tab.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });

		await until(() => (activities.some(activity => activity.kind === "key") ? true : undefined));
		const { result } = (await tab.send("Runtime.evaluate", { expression: "window.seen + ' ' + typeof window.__urunLiveActivity", returnByValue: true })) as { result: { value: string } };
		expect(result.value).toBe("undefined undefined");

		const { result: viewport } = (await tab.send("Runtime.evaluate", { expression: "[innerWidth, innerHeight]", returnByValue: true })) as { result: { value: [number, number] } };
		const [width, height] = viewport.value;
		const move = activities.find(activity => activity.kind === "move");
		expect(move).toEqual({ kind: "move", x: 150 / width, y: 120 / height });
		expect(activities.filter(activity => activity.kind !== "move").map(activity => activityLine(activity) ?? activity.kind)).toEqual([
			"Clicked “Pay now”",
			"Clicked “Email”",
			"Typing in “Email”",
			"Pressed Enter",
		]);
	});

	it("leaves the tab strip empty once the browser is off", () => {
		share.stopBrowser();
		expect(tabs[tabs.length - 1]).toEqual({ tabs: [], shown: undefined });
	});
});
