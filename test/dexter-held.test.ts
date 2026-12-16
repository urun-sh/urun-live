// bun test test/dexter-held.test.ts: ⚡ fast mode's held Dexter session against a scripted Dexter; no hub, no screen.
import { describe, expect, it } from "bun:test";

import type { ClientMessage, Row, ServerMessage } from "../src/dexter";
import { blankJpeg, type DexterLink, type DexterScreen, dropTarget, HeldDexter, VIEW } from "../src/dexter-held";

const SERVER_CONFIG: ServerMessage = {
	type: "server_config",
	protocol_version: 106,
	control_hz: 30,
	image_schedule: { request_stride: 4, images_per_request: 1, image_stride: 1, image_on_every_capture: true },
	play: { button_threshold: 0.5, cursor_deadzone: 0, scroll_threshold: 0.5, scroll_gain: 1 },
	combine: { name: "play_steps", numbers: {} },
	allowed_features: [],
	model: "dexter-1-0.8b",
};

/** A drag from a quarter of the way across to three quarters, released there. */
const DRAG: Row[] = [
	[0.25, 0.5, 0, 0, 0],
	[0.25, 0.5, 1, 0, 0],
	[0.5, 0.5, 1, 0, 0],
	[0.75, 0.5, 1, 0, 0],
	[0.75, 0.5, 0, 0, 0],
	[0.9, 0.9, 0, 0, 0],
];

/** One Dexter connection that answers as Dexter does: the handshake, a step's session, and DRAG for its first request. */
class FakeLink implements DexterLink {
	readonly id: string;
	sent: ClientMessage[] = [];
	closes = 0;
	#onMessage: (message: ServerMessage) => void = () => {};
	#onClose: (code: number, reason: string) => void = () => {};
	#ended = false;

	constructor(id: string) {
		this.id = id;
	}

	onMessage(listener: (message: ServerMessage) => void): void {
		this.#onMessage = listener;
	}

	onClose(listener: (code: number, reason: string) => void): void {
		this.#onClose = listener;
	}

	send(message: ClientMessage): void {
		if (this.#ended) throw new Error("the dexter connection is closed");
		this.sent.push(message);
		const answer = (reply: ServerMessage) => queueMicrotask(() => this.#onMessage(reply));
		if (message.type === "config") answer(SERVER_CONFIG);
		else if (message.type === "view") answer({ type: "view_set", capture: { x: 0, y: 0, w: VIEW.w, h: VIEW.h } });
		else if (message.type === "warmup") answer({ type: "warmup_done" });
		else if (message.type === "session_begin") answer({ type: "session_ready", session_id: message.session_id });
		else if (message.type === "session_end") answer({ type: "session_ended", session_id: message.session_id });
		else if (message.type === "obs" && message.request && message.frame_id === 0)
			answer({ type: "actions", session_id: message.session_id, rows: DRAG, first_frame_id: 1, read_frame_id: 0, inference_ms: 40 });
	}

	/** Dexter or the hub ends the connection. */
	drop(code: number, reason: string): void {
		this.#ended = true;
		this.#onClose(code, reason);
	}

	close(): Promise<void> {
		this.closes += 1;
		if (!this.#ended) this.drop(1000, "closed by the client");
		return Promise.resolve();
	}

	types(): string[] {
		return this.sent.map(message => message.type);
	}
}

function fakeHub(gate?: Promise<void>) {
	const links: FakeLink[] = [];
	const open = async (): Promise<FakeLink> => {
		const link = new FakeLink(`hub-${links.length + 1}`);
		links.push(link);
		await gate;
		return link;
	};
	return { links, open };
}

/** A screen that records each pointer command as [x, y, left, right, ticks]. */
function fakeScreen() {
	const pointer: [number, number, boolean, boolean, number][] = [];
	let closed = false;
	const screen: DexterScreen = {
		watch: () => ({ newest: () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), stop: () => {} }),
		pointer: async (x, y, left, right, ticks) => {
			pointer.push([x, y, left, right, ticks]);
		},
		close: () => {
			closed = true;
		},
	};
	return { screen, pointer, closed: () => closed };
}

async function until(predicate: () => boolean): Promise<void> {
	for (let i = 0; i < 400 && !predicate(); i++) await Bun.sleep(5);
	expect(predicate()).toBe(true);
}

describe("HeldDexter", () => {
	it("opens one session at once, keeps it alive while idle, reopens it when it drops and terminates it on close", async () => {
		const hub = fakeHub();
		const log: string[] = [];
		const held = new HeldDexter({ apiKey: "key-1", log: line => log.push(line), attached: () => true, open: hub.open, keepaliveMs: 20 });
		await until(() => held.sessionId === "hub-1");
		const [first] = hub.links;
		expect(first.types()).toEqual(["config", "view", "warmup"]);
		const warmup = first.sent[2] as Extract<ClientMessage, { type: "warmup" }>;
		expect(warmup.frame).toEqual(blankJpeg(VIEW.w, VIEW.h));

		// Idle: a keepalive and a view, whose view_set keeps the down stream busy, every keepaliveMs.
		await until(() => first.types().filter(type => type === "keepalive").length >= 2);
		expect(first.types().slice(3, 5)).toEqual(["keepalive", "view"]);

		first.drop(1011, "the worker restarted");
		await until(() => held.sessionId === "hub-2");
		expect(hub.links[1].types().slice(0, 3)).toEqual(["config", "view", "warmup"]);
		expect(log.join("\n")).toContain("dropped (1011 the worker restarted); reopening");

		await held.close();
		expect(hub.links[1].closes).toBe(1);
		expect(held.sessionId).toBeUndefined();
		expect(hub.links).toHaveLength(2);
		expect(hub.links[1].types().slice(3).every(type => type === "keepalive" || type === "view")).toBe(true);
	});

	it("terminates a session that finishes opening after close", async () => {
		const gate = Promise.withResolvers<void>();
		const hub = fakeHub(gate.promise);
		const held = new HeldDexter({ apiKey: "key-1", log: () => {}, attached: () => true, open: hub.open });
		await until(() => hub.links.length === 1);
		const closed = held.close();
		gate.resolve();
		await closed;
		expect(hub.links[0].closes).toBe(1);
		expect(hub.links[0].sent).toEqual([]);
		expect(hub.links).toHaveLength(1);
	});

	it("stops reopening when Dexter refuses the client", async () => {
		const hub = fakeHub();
		const log: string[] = [];
		const held = new HeldDexter({ apiKey: "key-1", log: line => log.push(line), attached: () => true, open: hub.open });
		await until(() => held.sessionId === "hub-1");
		hub.links[0].drop(4401, "key refused");
		await until(() => log.some(line => line.includes("refused this client (4401 key refused)")));
		await held.close();
		expect(hub.links).toHaveLength(1);
	});

	it("renews the session before Dexter ends it, after the step playing on the old one", async () => {
		const hub = fakeHub();
		const held = new HeldDexter({ apiKey: "key-1", log: () => {}, attached: () => true, open: hub.open, renewMs: 40 });
		await until(() => held.sessionId === "hub-1");
		const { screen } = fakeScreen();
		// The drag outlasts renewMs: its replacement is ready meanwhile and waits for it.
		const result = await held.play('Drag the "report.txt" icon onto the "Trash" icon', screen, new AbortController().signal);
		expect(result.how).toBe("released");
		expect(hub.links[0].types().at(-1)).toBe("session_end");
		await until(() => hub.links[0].closes === 1);
		expect(held.sessionId).not.toBe("hub-1");
		expect(hub.links[1].types().slice(0, 3)).toEqual(["config", "view", "warmup"]);
		await held.close();
		expect(held.sessionId).toBeUndefined();
		expect(hub.links.every(link => link.closes === 1)).toBe(true);
	});

	it("plays a drag's rows frame by frame and ends at the release, where the press last moved", async () => {
		const hub = fakeHub();
		const held = new HeldDexter({ apiKey: "key-1", log: () => {}, attached: () => true, open: hub.open });
		const { screen, pointer, closed } = fakeScreen();
		const result = await held.play('Drag the "report.txt" icon onto the "Trash" icon', screen, new AbortController().signal);

		expect(result.how).toBe("released");
		expect(pointer).toEqual([
			[0.25, 0.5, false, false, 0],
			[0.25, 0.5, true, false, 0],
			[0.5, 0.5, true, false, 0],
			[0.75, 0.5, true, false, 0],
			[0.75, 0.5, false, false, 0],
		]);
		expect(result.moves).toBe(5);
		expect(result.rttMs).toHaveLength(1);
		expect(result.inferenceMs).toEqual([40]);
		expect(result.pressMs).toBeLessThan(result.releaseMs as number);
		expect(result.release).toEqual([0.75, 0.5]);
		expect(closed()).toBe(true);

		const link = hub.links[0];
		const types = link.types().filter(type => type !== "keepalive" && type !== "view");
		expect(types.slice(0, 4)).toEqual(["config", "warmup", "session_begin", "instruction"]);
		expect(types.at(-1)).toBe("session_end");
		const obs = link.sent.filter(message => message.type === "obs");
		expect(obs[0]).toMatchObject({ frame_id: 0, request: true, state: [0.5, 0.5, 0, 0, 0] });
		// The obs after the press reports the button down at the pressed point.
		expect(obs.find(message => message.frame_id === 3)).toMatchObject({ state: [0.5, 0.5, 1, 0, 0] });
		await held.close();
		expect(link.closes).toBe(1);
	});

	it("terminates its session once no call was attached for idleMs, and opens no other", async () => {
		const hub = fakeHub();
		const log: string[] = [];
		let attached = true;
		const held = new HeldDexter({ apiKey: "key-1", log: line => log.push(line), attached: () => attached, open: hub.open, keepaliveMs: 10, idleMs: 100 });
		await until(() => held.sessionId === "hub-1");
		// Attached, the hold stays past idleMs.
		await Bun.sleep(150);
		expect(hub.links[0].closes).toBe(0);
		attached = false;
		await until(() => hub.links[0].closes === 1);
		expect(held.sessionId).toBeUndefined();
		expect(log.join("\n")).toContain("no call attached to the held Dexter session");
		await Bun.sleep(50);
		expect(hub.links).toHaveLength(1);
		await held.close();
	});
});

describe("dropTarget", () => {
	it("is a drag's last quoted name, and nothing for other gestures", () => {
		expect(dropTarget('Drag the "report.txt" icon onto the "Trash" icon at the bottom right')).toBe("Trash");
		expect(dropTarget('Click the "Trash" icon')).toBeUndefined();
		expect(dropTarget("Drag a selection box around the photos")).toBeUndefined();
	});
});
