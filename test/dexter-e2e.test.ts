// DEXTER_E2E=1 bun test test/dexter-e2e.test.ts: ⚡ fast mode's held Dexter against the real `dexter` app on
// prod lax (URUN_API_KEY, else the key in ~/.config/urun/credentials.json; a Chromium and ffmpeg). The hold
// plays the desk drag REPS times on the call's own Chromium share, idles 5 minutes on its one session (a
// session without a present client was ended at ~2.5), plays once more, and terminates it.
// Prints one JSON line of timings per step.
import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { BrowserTab } from "../src/act";
import { DEXTER_HUB_URL } from "../src/dexter";
import { browserDexterScreen, HeldDexter } from "../src/dexter-held";
import { findChromium, ScreenShare } from "../src/screen";

const REPS = 10;
const IDLE_MS = 300_000;
const INSTRUCTION = 'Drag the "report.txt" icon onto the "Trash" icon at the bottom right';

function apiKey(): string | undefined {
	if (process.env.URUN_API_KEY) return process.env.URUN_API_KEY;
	try {
		return JSON.parse(fs.readFileSync(path.join(os.homedir(), ".config/urun/credentials.json"), "utf8")).api_key;
	} catch {
		return undefined;
	}
}

/** The pilot's desk (one canvas, no DOM controls), laid out for a 1280x720 screen and scaled to the viewport. */
const DESK = `<!doctype html><html><body style="margin:0;overflow:hidden"><canvas id="cv"></canvas><script>
const cv = document.getElementById("cv"); cv.width = innerWidth; cv.height = innerHeight;
const g = cv.getContext("2d"), s = innerWidth / 1280;
let file = { x: 120 * s, y: 120 * s }, drag = null, trashed = false;
const TRASH = { x: 1100 * s, y: 560 * s };
const icon = (x, y, color, label) => { g.fillStyle = color; g.fillRect(x - 32 * s, y - 40 * s, 64 * s, 72 * s); g.fillStyle = "#fff"; g.font = 14 * s + "px sans-serif"; g.textAlign = "center"; g.fillText(label, x, y + 56 * s); };
const paint = () => {
	g.fillStyle = "#2d5d8a"; g.fillRect(0, 0, cv.width, cv.height);
	g.fillStyle = "#1d1d1f"; g.fillRect(0, cv.height - 40 * s, cv.width, 40 * s);
	icon(TRASH.x, TRASH.y, trashed ? "#8e8e93" : "#c7c7cc", trashed ? "Trash (1)" : "Trash");
	if (!trashed) icon(file.x, file.y, "#f5f5f7", "report.txt");
};
cv.onmousedown = e => { if (!trashed && Math.abs(e.clientX - file.x) < 40 * s && Math.abs(e.clientY - file.y) < 48 * s) drag = [e.clientX - file.x, e.clientY - file.y]; };
cv.onmousemove = e => { if (drag) { file = { x: e.clientX - drag[0], y: e.clientY - drag[1] }; paint(); } };
cv.onmouseup = () => { if (drag && Math.abs(file.x - TRASH.x) < 70 * s && Math.abs(file.y - TRASH.y) < 70 * s) trashed = true; drag = null; paint(); };
paint();
window.__trashed = () => trashed;
</script></body></html>`;

const key = apiKey();
const chrome = findChromium();

describe.skipIf(!process.env.DEXTER_E2E || !key || !chrome)("held Dexter on prod lax", () => {
	const server = Bun.serve({ port: 0, fetch: () => new Response(DESK, { headers: { "content-type": "text/html" } }) });
	const share = new ScreenShare({ state: () => {}, h264: () => {}, failed: () => {} });
	const held: HeldDexter[] = [];
	afterAll(async () => {
		await Promise.all(held.map(dexter => dexter.close()));
		share.stop();
		server.stop(true);
	});

	async function freshDesk(): Promise<BrowserTab> {
		const tab = (await share.browserTab()) as BrowserTab;
		await tab.send("Page.navigate", { url: `http://127.0.0.1:${server.port}/desk?${Date.now()}` });
		for (let i = 0; i < 100; i++) {
			const { result } = (await tab.send("Runtime.evaluate", { expression: "typeof window.__trashed", returnByValue: true })) as { result: { value?: unknown } };
			if (result.value === "function") return tab;
			await Bun.sleep(50);
		}
		throw new Error("the desk did not load");
	}

	async function trashed(tab: BrowserTab): Promise<boolean> {
		const { result } = (await tab.send("Runtime.evaluate", { expression: "window.__trashed()", returnByValue: true })) as { result: { value?: unknown } };
		return result.value === true;
	}

	it(
		"holds one session through the desk drag, an idle past Dexter's close, and one drag more",
		async () => {
			await share.startBrowser(chrome as string);
			await fetch(`${share.cdpUrl}/json/new?http://127.0.0.1:${server.port}/desk`, { method: "PUT" });
			for (let i = 0; i < 100 && !(await share.browserTab().catch(() => undefined)); i++) await Bun.sleep(100);

			const log: string[] = [];
			const opened = Date.now();
			const dexter = new HeldDexter({ apiKey: key as string, log: line => log.push(line) });
			held.push(dexter);
			while (!dexter.sessionId) {
				if (Date.now() - opened > 600_000) throw new Error(`Dexter did not get ready: ${log.join(" | ")}`);
				await Bun.sleep(100);
			}
			const sessions = new Set([dexter.sessionId]);
			console.log(JSON.stringify({ ready_ms: Date.now() - opened, session: dexter.sessionId }));

			const play = async (rep: number | string): Promise<boolean> => {
				const tab = await freshDesk();
				const result = await dexter.play(INSTRUCTION, await browserDexterScreen(tab), new AbortController().signal);
				const ok = await trashed(tab);
				console.log(JSON.stringify({ rep, ok, ...result }));
				return ok;
			};
			const wins: boolean[] = [];
			for (let rep = 1; rep <= REPS; rep++) wins.push(await play(rep));

			const idleFrom = Date.now();
			while (Date.now() - idleFrom < IDLE_MS) {
				sessions.add(dexter.sessionId);
				await Bun.sleep(1000);
			}
			console.log(JSON.stringify({ idle_ms: Date.now() - idleFrom, sessions: [...sessions], log }));
			// One session, never dropped: ready the whole time.
			expect(sessions.has(undefined)).toBe(false);
			expect(sessions.size).toBe(1);
			wins.push(await play("after-idle"));
			sessions.add(dexter.sessionId);
			expect(sessions.size).toBe(1);
			expect(log).toHaveLength(1);
			expect(log[0]).toMatch(/ready; a view round trip takes \d+ ms/);

			await dexter.close();
			for (const id of sessions) {
				const response = await fetch(`${DEXTER_HUB_URL}/v1/sessions/${id}`, { headers: { authorization: `Bearer ${key}` } });
				const { state, terminal_reason } = (await response.json()) as { state?: string; terminal_reason?: string };
				console.log(JSON.stringify({ session: id, state_after_close: state, terminal_reason }));
				expect(state).not.toBe("running");
			}
			expect(wins.filter(Boolean).length).toBeGreaterThanOrEqual(REPS);
		},
		{ timeout: 900_000 },
	);
});
