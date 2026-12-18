// bun test test/: `/urun-live join` — meeting links, CDP over a pipe, and the room between the call and the meeting page.
import { afterEach, describe, expect, it } from "bun:test";

import { Cdp } from "../src/join/cdp";
import { driverFor, type JoinDriver, parseJoinArgs } from "../src/join/driver";
import { googleMeetUrl } from "../src/join/google-meet";
import { EARS_BINDING, FLUSH, SPEAK } from "../src/join/page-media";
import { JoinRoom } from "../src/join/room";
import type { MeetingBrowser } from "../src/join/room-browser";

describe("meeting links", () => {
	it("normalises what people paste as a Google Meet link", () => {
		expect(googleMeetUrl("https://meet.google.com/abc-defg-hij")).toBe("https://meet.google.com/abc-defg-hij");
		expect(googleMeetUrl("meet.google.com/ABC-DEFG-HIJ?authuser=0")).toBe("https://meet.google.com/abc-defg-hij");
		expect(googleMeetUrl("<https://meet.google.com/abc-defg-hij|meet>")).toBe("https://meet.google.com/abc-defg-hij");
		expect(googleMeetUrl("https://meet.google.com/meet/abc-defg-hij/")).toBe("https://meet.google.com/abc-defg-hij");
		expect(googleMeetUrl("https://meet.google.com.evil.example/abc-defg-hij")).toBeNull();
		expect(googleMeetUrl("https://meet.google.com/")).toBeNull();
	});

	it("refuses an unsupported link with the supported list", () => {
		const target = driverFor("https://zoom.us/j/123");
		expect("refused" in target && target.refused).toContain("Google Meet (meet.google.com)");
		const meet = driverFor("meet.google.com/abc-defg-hij");
		expect("driver" in meet && meet.driver.label).toBe("Google Meet");
	});

	it("reads the join command's link, name and relay", () => {
		expect(parseJoinArgs("meet.google.com/abc-defg-hij --name Orca Bot --relay ws://127.0.0.1:9/bridge/x")).toEqual({
			link: "meet.google.com/abc-defg-hij",
			name: "Orca Bot",
			relay: "ws://127.0.0.1:9/bridge/x",
		});
		expect(parseJoinArgs("")).toBeUndefined();
		expect(parseJoinArgs("meet.google.com/abc-defg-hij --relay http://x")).toBeUndefined();
		expect(parseJoinArgs("meet.google.com/abc-defg-hij --name")).toBeUndefined();
	});
});

describe("CDP over a pipe", () => {
	it("answers commands from replies split across chunks, and passes events on", async () => {
		const sent: string[] = [];
		const cdp = new Cdp(async data => void sent.push(data));
		const events: unknown[] = [];
		cdp.on("Page.loadEventFired", params => events.push(params));
		const version = cdp.send<{ product: string }>("Browser.getVersion");
		expect(sent).toEqual([`${JSON.stringify({ id: 1, method: "Browser.getVersion", params: {} })}\0`]);
		const reply = `${JSON.stringify({ id: 1, result: { product: "Chrome/143" } })}\0${JSON.stringify({ method: "Page.loadEventFired", params: { t: 1 } })}\0`;
		cdp.feed(reply.slice(0, 10));
		cdp.feed(reply.slice(10));
		expect((await version).product).toBe("Chrome/143");
		expect(events).toEqual([{ t: 1 }]);
	});

	it("fails commands in flight when the browser goes", async () => {
		const cdp = new Cdp(async () => {});
		const pending = cdp.send("Browser.getVersion");
		cdp.close(new Error("the meeting browser exited (0)"));
		await expect(pending).rejects.toThrow("exited");
		await expect(cdp.send("Page.enable")).rejects.toThrow("exited");
	});
});

/** A browser that answers CDP like one page would, recording what the room evaluates in it. */
function fakeBrowser() {
	const evaluated: string[] = [];
	const exited = Promise.withResolvers<string>();
	let closed = false;
	const cdp: Cdp = new Cdp(async data => {
		for (const message of data.split("\0").filter(Boolean)) {
			const { id, method, params, sessionId } = JSON.parse(message);
			let result: unknown = {};
			if (method === "Target.getTargets") result = { targetInfos: [{ targetId: "t1", type: "page" }] };
			else if (method === "Target.attachToTarget") result = { sessionId: "s1" };
			else if (method === "Browser.getVersion") result = { userAgent: "HeadlessChrome/143" };
			else if (method === "Runtime.evaluate") {
				evaluated.push(params.expression);
				result = { result: { value: 250 } };
			}
			queueMicrotask(() => cdp.feed(`${JSON.stringify({ id, result, sessionId })}\0`));
		}
	});
	const browser: MeetingBrowser = {
		cdp,
		exited: exited.promise,
		rss: async () => "1 MiB",
		close: async () => {
			closed = true;
		},
	};
	return {
		browser,
		evaluated,
		closed: () => closed,
		/** The page's ears hand the room ~100 ms of meeting audio. */
		hear: (pcm: Buffer) =>
			cdp.feed(`${JSON.stringify({ method: "Runtime.bindingCalled", params: { name: EARS_BINDING, payload: pcm.toString("base64") }, sessionId: "s1" })}\0`),
	};
}

/** Real sockets and a real loopback server carry these frames, so the test waits on their arrival, not on a clock it could fake. */
function until(check: () => boolean, ms = 3_000): Promise<void> {
	const deadline = Date.now() + ms;
	return new Promise((resolve, reject) => {
		const poll = () => (check() ? resolve() : Date.now() > deadline ? reject(new Error("timed out")) : setTimeout(poll, 10));
		poll();
	});
}

describe("the room", () => {
	const servers: { stop(force?: boolean): void }[] = [];
	afterEach(() => {
		for (const server of servers.splice(0)) server.stop(true);
	});

	it("bridges call audio both ways, cuts on barge-in, relays text and leaves on the host's stop", async () => {
		// The call host's relay (Orca): records every frame and can tell the room to leave.
		const relayed: Record<string, unknown>[] = [];
		let hostSocket: { send(text: string): void } | undefined;
		const host = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: (request, server) => (server.upgrade(request) ? undefined : new Response("no", { status: 400 })),
			websocket: {
				open: socket => {
					hostSocket = socket;
				},
				message: (_socket, message) => void relayed.push(JSON.parse(String(message))),
			},
		});
		servers.push(host);

		const fake = fakeBrowser();
		const left: string[] = [];
		const driver: JoinDriver = {
			label: "Test Meet",
			hosts: "test.example",
			match: link => link,
			join: async () => ({ outcome: "admitted", ms: 5 }),
			gone: async () => null,
			leave: async () => void left.push("left"),
		};
		// The voice call: connects to the room's bridge as the controller does.
		const call: { socket?: WebSocket; binary: Buffer[]; text: Record<string, unknown>[] } = { binary: [], text: [] };
		let ended: string | undefined;
		const room = new JoinRoom({
			driver,
			url: "https://test.example/abc",
			name: "Bot",
			apiKey: "unused",
			agentDir: "/nonexistent",
			relay: `ws://127.0.0.1:${host.port}/bridge/x`,
			openBrowser: async () => fake.browser,
			startCall: async url => {
				const socket = new WebSocket(url);
				socket.binaryType = "arraybuffer";
				socket.addEventListener("message", event => {
					if (typeof event.data === "string") call.text.push(JSON.parse(event.data));
					else call.binary.push(Buffer.from(event.data as ArrayBuffer));
				});
				await new Promise(resolve => socket.addEventListener("open", resolve, { once: true }));
				call.socket = socket;
			},
			log: () => {},
			onEnd: (_room, reason) => {
				ended = reason;
			},
		});
		const running = room.run();
		await until(() => room.state === "live");

		// Meeting audio reaches the call as untagged PCM.
		fake.hear(Buffer.from([1, 2, 3, 4]));
		await until(() => call.binary.length === 1);
		expect([...call.binary[0]]).toEqual([1, 2, 3, 4]);

		// The bot's voice goes to the page's mouth; the caller speaking over it flushes the queue.
		call.socket?.send(new Uint8Array([5, 6, 7, 8]));
		await until(() => fake.evaluated.some(expression => expression.startsWith(`window.${SPEAK}(`)));
		call.socket?.send(JSON.stringify({ type: "transcript", who: "you", text: "stop, leave please" }));
		await until(() => fake.evaluated.includes(`window.${FLUSH}()`));
		await until(() => relayed.some(frame => frame.type === "transcript" && frame.text === "stop, leave please"));
		expect(call.binary.length).toBe(1);

		// The host's stop: the call is told to stop, the meeting left, the browser closed.
		hostSocket?.send(JSON.stringify({ type: "stop" }));
		await running;
		await until(() => call.text.some(frame => frame.type === "stop"));
		expect(left).toEqual(["left"]);
		expect(fake.closed()).toBe(true);
		expect(ended).toBe("asked to leave");
		expect(room.state).toBe("ended");
		await until(() => relayed.some(frame => frame.type === "ended"));
	});

	it("ends without a call when the meeting refuses the guest", async () => {
		const fake = fakeBrowser();
		let started = false;
		let ended: string | undefined;
		const room = new JoinRoom({
			driver: {
				label: "Test Meet",
				hosts: "test.example",
				match: link => link,
				join: async () => ({ outcome: "join_failure", detail: 'Meet says "you can\'t join this video call"' }),
				gone: async () => null,
				leave: async () => {},
			},
			url: "https://test.example/abc",
			name: "Bot",
			apiKey: "unused",
			agentDir: "/nonexistent",
			openBrowser: async () => fake.browser,
			startCall: async () => {
				started = true;
			},
			log: () => {},
			onEnd: (_room, reason) => {
				ended = reason;
			},
		});
		await room.run();
		expect(started).toBe(false);
		expect(fake.closed()).toBe(true);
		expect(ended).toContain("you can't join this video call");
	});
});
