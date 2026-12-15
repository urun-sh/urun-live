// URUN_LIVE_DEXTER_E2E_KEY=<key> bun test test/dexter-live.test.ts: ⚡ fast mode's dexter(...) steps on a
// real Dexter session (the prod lax hub, or URUN_LIVE_DEXTER_HUB), played on the call's real headless
// Chromium; the voice session, Sense and the call page are stubs. Skipped without the key or a Chromium.
// URUN_LIVE_DEXTER_E2E_REPS runs the desk drag that many times on the one held session (default 1).
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Server, ServerWebSocket } from "bun";

import { LiveController } from "../src/controller";
import { DEXTER_HUB_URL } from "../src/dexter";
import { findChromium } from "../src/screen";

type Frame = Record<string, unknown>;

/** Frames one side received, awaitable by shape. */
class Inbox {
	frames: Frame[] = [];
	#waiters: { match: (frame: Frame) => boolean; resolve: (frame: Frame) => void }[] = [];

	push(frame: Frame): void {
		this.frames.push(frame);
		for (const waiter of [...this.#waiters]) {
			if (!waiter.match(frame)) continue;
			this.#waiters.splice(this.#waiters.indexOf(waiter), 1);
			waiter.resolve(frame);
		}
	}

	/** The first frame from index `from` on that matches. */
	next(match: (frame: Frame) => boolean, from = 0, timeoutMs = 20_000): Promise<Frame> {
		const seen = this.frames.slice(from).find(match);
		if (seen) return Promise.resolve(seen);
		const { promise, resolve, reject } = Promise.withResolvers<Frame>();
		const timer = setTimeout(() => reject(new Error(`no matching frame within ${timeoutMs} ms; got ${JSON.stringify(this.frames.slice(from).slice(-8))}`)), timeoutMs);
		this.#waiters.push({ match, resolve: frame => (clearTimeout(timer), resolve(frame)) });
		return promise;
	}
}

/** A desktop with no DOM controls: one canvas, only a pointer can drag report.txt onto the Trash. */
const DESK = `<!doctype html><title>desk</title><body style="margin:0;overflow:hidden"><canvas id="cv"></canvas><script>
const cv = document.getElementById("cv"); cv.width = innerWidth; cv.height = innerHeight;
const g = cv.getContext("2d");
const TRASH = { x: innerWidth - 180, y: innerHeight - 160 };
let file, drag, trashed, events;
const icon = (x, y, color, label) => { g.fillStyle = color; g.fillRect(x - 32, y - 40, 64, 72); g.fillStyle = "#fff"; g.font = "14px sans-serif"; g.textAlign = "center"; g.fillText(label, x, y + 56); };
const paint = () => {
	g.fillStyle = "#2d5d8a"; g.fillRect(0, 0, cv.width, cv.height);
	g.fillStyle = "#1d1d1f"; g.fillRect(0, cv.height - 40, cv.width, 40);
	icon(TRASH.x, TRASH.y, trashed ? "#8e8e93" : "#c7c7cc", trashed ? "Trash (1)" : "Trash");
	if (!trashed) icon(file.x, file.y, "#f5f5f7", "report.txt");
};
cv.onmousedown = e => { events.push(["down", e.clientX, e.clientY]); if (!trashed && Math.abs(e.clientX - file.x) < 40 && Math.abs(e.clientY - file.y) < 48) drag = [e.clientX - file.x, e.clientY - file.y]; };
cv.onmousemove = e => { if (drag) { file = { x: e.clientX - drag[0], y: e.clientY - drag[1] }; paint(); } };
cv.onmouseup = e => { events.push(["up", e.clientX, e.clientY]); if (drag && Math.abs(file.x - TRASH.x) < 70 && Math.abs(file.y - TRASH.y) < 70) trashed = true; drag = null; paint(); };
window.reset = () => { file = { x: 120, y: 120 }; drag = null; trashed = false; events = []; paint(); };
reset();
</script></body>`;

const PROGRAM = [
	"```python",
	`step("trash", until="Is the 'report.txt' icon gone from the desktop?", do=lambda: dexter('Drag the "report.txt" icon onto the "Trash" icon at the bottom right'))`,
	"done()",
	"```",
].join("\n");

const key = process.env.URUN_LIVE_DEXTER_E2E_KEY;
const reps = Number(process.env.URUN_LIVE_DEXTER_E2E_REPS || 1);
const hubUrl = process.env.URUN_LIVE_DEXTER_HUB || DEXTER_HUB_URL;
/** A hub queue for a Dexter seat can run for minutes. */
const SEAT_MS = 6 * 60_000;
const chrome = findChromium();

describe.skipIf(!chrome || !key)("dexter(...) steps on a real held Dexter session", () => {
	const session = new Inbox();
	const page = new Inbox();
	const notices = new Inbox();
	let sessionSocket: ServerWebSocket<unknown> | undefined;
	let pageSocket: ServerWebSocket<unknown> | undefined;
	let server: Server<unknown>;
	let bridge: Server<unknown>;
	const controller = new LiveController({ events: { emit() {} }, sendUserMessage: async () => {}, sendMessage() {} } as never);
	let evaluate: (expression: string) => Promise<unknown>;
	let hubSession = "";

	beforeAll(async () => {
		server = Bun.serve({
			port: 0,
			fetch(request, srv) {
				const { pathname, searchParams } = new URL(request.url);
				if (pathname === "/desk") return new Response(DESK, { headers: { "content-type": "text/html" } });
				// Sense's check says yes: the page's own truth is what this test reads.
				if (pathname === "/v1/systemone") return Response.json({ answers: { q: { type: "noul", choice: "true" } } });
				const data = searchParams.get("model") === "sense-latest:bf16" ? "sense" : "session";
				return srv.upgrade(request, { data }) ? undefined : new Response("no", { status: 400 });
			},
			websocket: {
				open(ws) {
					if (ws.data === "session") sessionSocket = ws;
				},
				message(ws, message) {
					if (ws.data !== "session") return;
					const frame = JSON.parse(String(message)) as Frame;
					session.push(frame);
					if (frame.type === "session.start") ws.send(JSON.stringify({ type: "session.started", session: { id: "sess_stub" } }));
				},
			},
		});
		bridge = Bun.serve({
			port: 0,
			fetch: (request, srv) => (srv.upgrade(request) ? undefined : new Response("no", { status: 400 })),
			websocket: {
				open(ws) {
					pageSocket = ws;
				},
				message(_ws, message) {
					if (typeof message === "string") page.push(JSON.parse(message) as Frame);
				},
			},
		});
		const ctx = { ui: { setStatus() {}, setWidget() {}, notify: (message: string) => notices.push({ text: message }) }, isIdle: () => true };
		await controller.start(ctx as never, { apiKey: key as string, baseUrl: `http://127.0.0.1:${server.port}`, source: "env" }, { audio: false, bridge: { url: `ws://127.0.0.1:${bridge.port}` } });
		const { cdpUrl } = await controller.setShare("browser", true);
		const opened = (await (await fetch(`${cdpUrl}/json/new?http://127.0.0.1:${server.port}/desk`, { method: "PUT" })).json()) as { webSocketDebuggerUrl: string };
		await page.next(frame => frame.type === "screen" && String(frame.title).endsWith("/desk"));
		const socket = new WebSocket(opened.webSocketDebuggerUrl);
		const open = Promise.withResolvers<void>();
		socket.addEventListener("open", () => open.resolve());
		await open.promise;
		let id = 0;
		evaluate = expression => {
			const ask = ++id;
			const { promise, resolve } = Promise.withResolvers<unknown>();
			const onMessage = (event: MessageEvent): void => {
				const reply = JSON.parse(String(event.data));
				if (reply.id !== ask) return;
				socket.removeEventListener("message", onMessage);
				resolve(reply.result?.result?.value);
			};
			socket.addEventListener("message", onMessage);
			socket.send(JSON.stringify({ id: ask, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
			return promise;
		};
	}, 90_000);

	afterAll(() => {
		controller.stop();
		server?.stop(true);
		bridge?.stop(true);
	});

	it("⚡ on opens one Dexter session beside the planner and warms it up on the shared tab", async () => {
		const from = page.frames.length;
		pageSocket?.send(JSON.stringify({ type: "fast", on: true }));
		expect(await page.next(frame => frame.type === "fast", from)).toEqual({ type: "fast", on: true });
		const ready = await notices.next(frame => /^\[dexter\] session \S+ ready/.test(String(frame.text)), 0, SEAT_MS);
		hubSession = String(ready.text).split(" ")[2];
		// The view is the tab's page: 1920 wide, as tall as the window leaves it.
		await notices.next(frame => String(frame.text).startsWith("[dexter] view 1920x"));
	}, SEAT_MS + 30_000);

	it(`plays the desk drag on the held session ${reps} time(s)`, async () => {
		for (let rep = 0; rep < reps; rep++) {
			await evaluate("reset()");
			const from = notices.frames.length;
			for (let i = 0; i < PROGRAM.length; i += 7) sessionSocket?.send(JSON.stringify({ type: "session.output_transcript.delta", delta: PROGRAM.slice(i, i + 7) }));
			const played = await notices.next(frame => /^\[dexter\] released|^\[fast loop\]/.test(String(frame.text)), from, 40_000);
			console.log(`rep ${rep + 1}/${reps}: ${String(played.text)}; page pointer ${String(await evaluate("JSON.stringify(events)"))}`);
			expect(String(played.text)).toStartWith("[dexter] released");
			await notices.next(frame => frame.text === "uRun Live fast mode: the task is done.", from, 30_000);
			expect(await evaluate("trashed")).toBe(true);
			// Every rep on the one session ⚡ on opened: no reopen in between.
			expect(notices.frames.slice(from).filter(frame => /^\[dexter\] session \S+ (ready|ended)/.test(String(frame.text)))).toEqual([]);
		}
	}, reps * 60_000);

	it("⚡ off terminates the held session", async () => {
		const from = page.frames.length;
		pageSocket?.send(JSON.stringify({ type: "fast", on: false }));
		expect(await page.next(frame => frame.type === "fast", from)).toEqual({ type: "fast", on: false });
		// The hub has no event to await: poll its view until it leaves `running` (terminating, then paused).
		let view: { state?: string } = { state: "running" };
		for (let i = 0; i < 40 && view.state === "running"; i++) {
			await Bun.sleep(250);
			view = (await (await fetch(`${hubUrl}/v1/sessions/${hubSession}`, { headers: { authorization: `Bearer ${key}` } })).json()) as typeof view;
		}
		expect(["terminating", "paused", "completed"]).toContain(view.state as string);
	}, 30_000);
});
