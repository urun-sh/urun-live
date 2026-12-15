// bun test test/dexter-drop.test.ts: a dexter() drag's release checked against the drop target the page
// shows, on the call's real headless Chromium (Playwright's, or URUN_LIVE_CHROMIUM).
import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { BrowserTab } from "../src/act";
import { dropOnPage, VIEW } from "../src/dexter-held";
import { findChromium, ScreenShare } from "../src/screen";

const DESKTOP = `<!doctype html><body style="margin:0;min-height:100vh;background:#2d5d8a">
<div style="position:absolute;left:100px;top:100px;width:64px;height:80px">report.txt</div>
<div id="trash" style="position:absolute;left:600px;top:300px;width:140px;height:140px"><img alt="" width="64" height="64"><span>Trash</span></div>
</body>`;
const CANVAS = `<!doctype html><body style="margin:0"><canvas width="1280" height="720"></canvas></body>`;

const chrome = findChromium();

describe.skipIf(!chrome)("dropOnPage", () => {
	const server = Bun.serve({ port: 0, fetch: request => new Response(new URL(request.url).pathname === "/canvas" ? CANVAS : DESKTOP, { headers: { "content-type": "text/html" } }) });
	const share = new ScreenShare({ state: () => {}, h264: () => {}, failed: () => {}, activity: () => {}, tabs: () => {} });
	let tab: BrowserTab;

	beforeAll(async () => {
		await share.startBrowser(chrome as string);
		await fetch(`${share.cdpUrl}/json/new?http://127.0.0.1:${server.port}/`, { method: "PUT" });
		for (let i = 0; i < 100 && !(await share.browserTab().catch(() => undefined)); i++) await Bun.sleep(100);
		tab = (await share.browserTab()) as BrowserTab;
	}, 60_000);

	afterAll(() => {
		share.stop();
		server.stop(true);
	});

	async function open(path: string): Promise<void> {
		await tab.send("Page.navigate", { url: `http://127.0.0.1:${server.port}${path}?${Date.now()}` });
		for (let i = 0; i < 100; i++) {
			const { result } = (await tab.send("Runtime.evaluate", { expression: "document.readyState", returnByValue: true })) as { result: { value?: unknown } };
			if (result.value === "complete") return;
			await Bun.sleep(50);
		}
	}

	/** A CSS pixel of the page as Dexter's fractions of the screen: its top 16:9 at the page's width. */
	async function at(x: number, y: number): Promise<[number, number]> {
		const { result } = (await tab.send("Runtime.evaluate", { expression: "innerWidth", returnByValue: true })) as { result: { value: number } };
		const width = result.value;
		return [x / width, y / ((width * VIEW.h) / VIEW.w)];
	}

	it("confirms a release on the target's icon or label", async () => {
		await open("/");
		expect(await dropOnPage(tab, "Trash", await at(630, 330))).toMatchObject({ on: true });
		expect(await dropOnPage(tab, "trash", await at(700, 430))).toMatchObject({ on: true });
	});

	it("refuses a release 7 px outside the target, naming what it landed on", async () => {
		await open("/");
		expect(await dropOnPage(tab, "Trash", await at(747, 370))).toEqual({ on: false, under: "body", x: 747, y: 370 });
	});

	it("cannot tell on a page that shows no such target", async () => {
		await open("/canvas");
		expect(await dropOnPage(tab, "Trash", await at(630, 330))).toBeUndefined();
	});
});
