// bun test test/: the loopback call host behind `/urun-live page`.
import { afterEach, describe, expect, it } from "bun:test";

import { type PageHost, servePage } from "../src/page-host";

type Peer = { socket: WebSocket; frames: unknown[]; next(): Promise<unknown>; closed: Promise<number> };

function connect(url: string, origin?: string): Promise<Peer> {
	// Bun's WebSocket takes { headers }; with the DOM lib (the vendored join layer's page code) it is typed as protocols only.
	const withOrigin: unknown = { headers: { Origin: origin } };
	const socket = origin ? new WebSocket(url, withOrigin as string[]) : new WebSocket(url);
	const frames: unknown[] = [];
	const waiting: ((frame: unknown) => void)[] = [];
	socket.addEventListener("message", event => {
		const frame = typeof event.data === "string" ? JSON.parse(event.data) : "binary";
		const resolve = waiting.shift();
		if (resolve) resolve(frame);
		else frames.push(frame);
	});
	const closed = new Promise<number>(resolve => socket.addEventListener("close", event => resolve(event.code)));
	const next = () => (frames.length ? Promise.resolve(frames.shift()) : new Promise(resolve => waiting.push(resolve)));
	return new Promise((resolve, reject) => {
		socket.addEventListener("open", () => resolve({ socket, frames, next, closed }));
		socket.addEventListener("error", () => reject(new Error(`could not open ${url}`)));
	});
}

describe("servePage", () => {
	let host: PageHost | undefined;
	afterEach(() => host?.stop());

	function serve(startCall: (bridgeUrl: string) => Promise<void>, say: (text: string) => void = () => {}) {
		host = servePage(startCall, say);
		const link = new URL(host.url);
		const code = new URLSearchParams(link.hash.slice(1)).get("t") ?? "";
		return { origin: link.origin, callUrl: `ws://${link.host}/voice/call`, code };
	}

	it("serves the page and its bundle, and nothing else", async () => {
		const { origin } = serve(async () => {});
		const page = await fetch(`${origin}/call`);
		expect(await page.text()).toContain('<script type="module" src="/call.js">');
		expect((await fetch(`${origin}/call.js`)).status).toBe(200);
		expect((await fetch(`${origin}/voice/prewarm`, { method: "POST" })).status).toBe(404);
		expect((await fetch(`${origin}/voice/call`)).status).toBe(403);
	});

	it("refuses a page socket from another origin, and a start without the link's code", async () => {
		const started: string[] = [];
		const { origin, callUrl } = serve(async url => {
			started.push(url);
		});
		await expect(connect(callUrl, "http://evil.example")).rejects.toThrow();

		const page = await connect(callUrl, origin);
		page.socket.send(JSON.stringify({ type: "start", grant: "not-the-code", botId: "local" }));
		expect(await page.next()).toMatchObject({ type: "ended" });
		expect(await page.closed).toBe(4403);
		expect(started).toEqual([]);
	});

	it("pipes text frames between the page and the call's bridge, early ones too, and the mic's binary only to the bridge", async () => {
		let bridgeUrl = "";
		let dialed: () => void = () => {};
		const dialedOnce = new Promise<void>(resolve => (dialed = resolve));
		const { origin, callUrl, code } = serve(async url => {
			bridgeUrl = url;
			dialed();
		});
		const page = await connect(callUrl, origin);
		page.socket.send(JSON.stringify({ type: "start", grant: code, botId: "local" }));
		page.socket.send(JSON.stringify({ type: "mute", muted: true }));
		await dialedOnce;
		expect(bridgeUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/bridge\/[\w-]+$/);

		const bridge = await connect(bridgeUrl);
		expect(await bridge.next()).toEqual({ type: "mute", muted: true });
		page.socket.send(new Uint8Array([1, 2, 3]));
		page.socket.send(JSON.stringify({ type: "control", human: true }));
		expect(await bridge.next()).toBe("binary");
		expect(await bridge.next()).toEqual({ type: "control", human: true });

		bridge.socket.send(new Uint8Array([4, 5, 6]));
		bridge.socket.send(JSON.stringify({ type: "transcript", who: "bot", text: "hi" }));
		expect(await page.next()).toEqual({ type: "transcript", who: "bot", text: "hi" });

		await expect(connect(bridgeUrl)).rejects.toThrow();
		page.socket.close();
		expect(await bridge.closed).toBe(1000);
	});

	it("tells the page why a call could not start", async () => {
		const { origin, callUrl, code } = serve(async () => {
			throw new Error("A uRun Live call is already running here; end it first.");
		});
		const page = await connect(callUrl, origin);
		page.socket.send(JSON.stringify({ type: "start", grant: code, botId: "local" }));
		expect(await page.next()).toEqual({ type: "ended", reason: "A uRun Live call is already running here; end it first." });
		expect(await page.closed).toBe(1000);
	});

	it("puts the caller's chat into the call as typed speech and echoes it, or says why it could not", async () => {
		let bridgeUrl = "";
		let dialed: () => void = () => {};
		const dialedOnce = new Promise<void>(resolve => (dialed = resolve));
		const said: string[] = [];
		let refuse = false;
		const { origin, callUrl, code } = serve(
			async url => {
				bridgeUrl = url;
				dialed();
			},
			text => {
				if (refuse) throw new Error("No live session");
				said.push(text);
			},
		);
		const page = await connect(callUrl, origin);
		page.socket.send(JSON.stringify({ type: "start", grant: code, botId: "local" }));
		await dialedOnce;
		page.socket.send(JSON.stringify({ type: "chat", id: "chat-1", text: "too early" }));
		expect(await page.next()).toEqual({ type: "chat", who: "bot", text: "Not sent: the call is still connecting" });

		const bridge = await connect(bridgeUrl);
		page.socket.send(JSON.stringify({ type: "chat", id: "chat-2", text: "  open my calendar " }));
		expect(await page.next()).toEqual({ type: "chat", who: "you", id: "chat-2", text: "open my calendar" });
		refuse = true;
		page.socket.send(JSON.stringify({ type: "chat", id: "chat-3", text: "and mail" }));
		expect(await page.next()).toEqual({ type: "chat", who: "bot", text: "Not sent: No live session" });
		expect(said).toEqual(["open my calendar"]);

		// Chat stays here; every other frame still goes to the bridge.
		page.socket.send(JSON.stringify({ type: "mute", muted: true }));
		expect(await bridge.next()).toEqual({ type: "mute", muted: true });
		expect(bridge.frames).toEqual([]);
	});
});
