// bun test test/: `/urun-live join` — meeting links, CDP over a pipe, and the room between the call and the meeting page.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import type { Page } from "playwright-core";

import { CdpRelay, takeMessages } from "../src/join/cdp-relay";
import { driverFor, type JoinDriver, parseJoinArgs } from "../src/join/driver";
import { googleMeetUrl } from "../src/join/google-meet";
import { jitsiUrl } from "../src/join/jitsi";
import { FLUSH, SPEAK } from "../src/join/page-media";
import { JoinRoom } from "../src/join/room";
import type { MeetingBrowser } from "../src/join/room-browser";
import { tailnetKey } from "../src/join/tailnet";
import { AVATAR_ON, VIDEO_PUSH } from "../src/join/vexa/screen-content";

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
		const target = driverFor("https://webex.example/meet/123");
		expect("refused" in target && target.refused).toContain("Google Meet (meet.google.com)");
		expect("refused" in target && target.refused).toContain("Zoom (zoom.us)");
		const meet = driverFor("meet.google.com/abc-defg-hij");
		expect("driver" in meet && meet.driver.label).toBe("Google Meet");
		const zoom = driverFor("https://us02web.zoom.us/j/123456789?pwd=x");
		expect("driver" in zoom && zoom.driver.label).toBe("Zoom");
		const teams = driverFor("https://teams.microsoft.com/l/meetup-join/19%3ameeting_x");
		expect("driver" in teams && teams.driver.label).toBe("Microsoft Teams");
		const jitsi = driverFor("meet.jit.si/SomeRoom");
		expect("url" in jitsi && jitsi.url).toBe("https://meet.jit.si/SomeRoom");
	});

	it("takes a self-hosted Jitsi only on its own listed host", () => {
		const hosts = ["jitsi.example.ts.net"];
		expect(jitsiUrl("https://jitsi.example.ts.net/Room42#config.startWithVideoMuted=true", hosts)).toBe("https://jitsi.example.ts.net/Room42#config.startWithVideoMuted=true");
		expect(jitsiUrl("https://jitsi.example.ts.net.evil.example/Room42", hosts)).toBeNull();
		expect(jitsiUrl("https://jitsi.example.ts.net/", hosts)).toBeNull();
		expect(jitsiUrl("https://jitsi.example.ts.net/Room42", [])).toBeNull();
	});

	it("reads a tailnet meeting's key from its file, and none off the tailnet", () => {
		const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tailnet-")), "key");
		fs.writeFileSync(file, '{"authkey":"tskey-auth-abc"}\n');
		const env = { URUN_LIVE_TAILNET_AUTHKEY_FILE: file };
		expect(tailnetKey("https://meet.jit.si/Room", env)).toBeUndefined();
		expect(tailnetKey("https://jitsi.example.ts.net/Room", env)).toBe("tskey-auth-abc");
		fs.writeFileSync(file, "tskey-auth-bare\n");
		expect(tailnetKey("https://jitsi.example.ts.net/Room", env)).toBe("tskey-auth-bare");
		fs.writeFileSync(file, '{"authkey":""}');
		expect(() => tailnetKey("https://jitsi.example.ts.net/Room", env)).toThrow("holds no tailnet auth key");
		expect(() => tailnetKey("https://jitsi.example.ts.net/Room", {})).toThrow("URUN_LIVE_TAILNET_AUTHKEY_FILE is not set");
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
	it("splits the pipe's bytes into whole messages, keeping an unfinished one", () => {
		const first = `${JSON.stringify({ id: 1, result: {} })}\0${JSON.stringify({ method: "Page.loadEventFired" })}\0{"id":`;
		const { whole, rest } = takeMessages(first);
		expect(whole.map(message => JSON.parse(message))).toEqual([{ id: 1, result: {} }, { method: "Page.loadEventFired" }]);
		expect(takeMessages(`${rest}2}\0`).whole).toEqual(['{"id":2}']);
	});

	it("refuses the Hosts a sandbox's public address arrives with", async () => {
		const relay = new CdpRelay(async () => {});
		try {
			const url = relay.url.replace("ws:", "http:");
			const upgrade = { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "AAAAAAAAAAAAAAAAAAAAAA==" };
			// The sandbox edge: the public name on an upgrade, its envd.internal rewrite on plain HTTP.
			for (const host of ["40000-sb-test.sea2.dev.cloud.urun.sh", "sb-test.envd.internal"]) {
				expect((await fetch(url, { headers: { host } })).status).toBe(403);
				expect((await fetch(url, { headers: { ...upgrade, host } })).status).toBe(403);
			}
			const own = Promise.withResolvers<boolean>();
			const socket = new WebSocket(relay.url);
			socket.onopen = () => own.resolve(true);
			socket.onerror = () => own.resolve(false);
			expect(await own.promise).toBe(true);
			socket.close();
		} finally {
			relay.close();
		}
	});
});

/** A meeting page as the room uses it, recording what the room evaluates in it. */
function fakeBrowser() {
	const evaluated: string[] = [];
	const exited = Promise.withResolvers<string>();
	let closed = false;
	let ears: ((source: unknown, payload: string) => unknown) | undefined;
	const page = {
		addInitScript: async () => {},
		exposeBinding: async (_name: string, callback: (source: unknown, payload: string) => unknown) => {
			ears = callback;
		},
		evaluate: async (expression: string) => {
			evaluated.push(expression);
			return 250;
		},
		screenshot: async () => Buffer.alloc(0),
	};
	const browser: MeetingBrowser = {
		// The room's whole use of the page is above; a full Playwright Page is not built for a test.
		open: async () => page as unknown as Page,
		exited: exited.promise,
		x11: async () => "",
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
		hear: (pcm: Buffer) => ears?.({}, pcm.toString("base64")),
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
			watch: () => () => {},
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

		// The room asked for video; once the call acks, frames are tagged: 0 the voice, 1 the avatar.
		expect(call.text).toContainEqual({ type: "media", video: "h264" });
		call.socket?.send(JSON.stringify({ type: "media", video: "h264" }));
		call.socket?.send(new Uint8Array([0, 9, 9]));
		await until(() => fake.evaluated.includes(`window.${SPEAK}("CQk=")`));
		call.socket?.send(new Uint8Array([1, 0, 0, 1, 0x65, 0x88]));
		await until(() => fake.evaluated.some(expression => expression.startsWith(`window.${VIDEO_PUSH}(1,"AAABZYg=",`)));
		call.socket?.send(JSON.stringify({ type: "state", mic: "on", camera: "off", botVideo: "on" }));
		await until(() => fake.evaluated.includes(`window.${AVATAR_ON}(true)`));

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
				watch: () => () => {},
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

	it("waits in an empty call, then leaves once everyone who came has gone for the alone time", async () => {
		const fake = fakeBrowser();
		const left: string[] = [];
		let others = 0;
		let counts = 0;
		// The room's alone time is its own wall clock; the test steps on the room's counts, not on sleeps.
		const afterCounts = (n: number) => {
			const target = counts + n;
			return until(() => counts >= target);
		};
		let ended: string | undefined;
		const room = new JoinRoom({
			driver: {
				label: "Test Meet",
				hosts: "test.example",
				match: link => link,
				join: async () => ({ outcome: "admitted", ms: 5 }),
				watch: () => () => {},
				others: async () => {
					counts++;
					return others;
				},
				leave: async () => void left.push("left"),
			},
			url: "https://test.example/abc",
			name: "Bot",
			apiKey: "unused",
			agentDir: "/nonexistent",
			openBrowser: async () => fake.browser,
			startCall: async () => {},
			log: () => {},
			onEnd: (_room, reason) => {
				ended = reason;
			},
			aloneLeaveMs: 200,
		});
		const running = room.run();
		await until(() => room.state === "live");

		// Nobody has come yet: the bot waits well past the alone time (10 counts, 50 ms apart).
		await afterCounts(10);
		expect(room.state).toBe("live");

		// Someone comes, leaves for one count, and comes back: the bot stays.
		others = 1;
		await afterCounts(2);
		others = 0;
		await afterCounts(1);
		others = 1;
		await afterCounts(8);
		expect(room.state).toBe("live");

		// Everyone leaves for good: the bot leaves after the alone time.
		const emptyAt = Date.now();
		others = 0;
		await running;
		expect(Date.now() - emptyAt).toBeGreaterThanOrEqual(200);
		expect(left).toEqual(["left"]);
		expect(fake.closed()).toBe(true);
		expect(ended).toMatch(/^everyone else left \d+ s ago$/);
	});
});
