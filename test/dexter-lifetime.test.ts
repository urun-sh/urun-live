// bun test test/dexter-lifetime.test.ts: ⚡ fast mode's held Dexter session ends with the call, however the call
// ends. A stub voice-agent session and Sense lane (one Bun server) and a stub call page (the bridge) run the real
// controller; DexterSession.open hands out scripted connections that record their close (which terminates the
// hub session and closes both streams, test/dexter.test.ts). No hub, no Chromium.
import { afterEach, describe, expect, it } from "bun:test";
import type { ServerWebSocket } from "bun";

import { LiveController } from "../src/controller";
import { type ClientMessage, DexterSession, type ServerMessage } from "../src/dexter";
import type { DexterLink } from "../src/dexter-held";

const SERVER_CONFIG: ServerMessage = {
	type: "server_config",
	protocol_version: 106,
	control_hz: 30,
	image_schedule: { request_stride: 4, images_per_request: 1, image_stride: 1, image_on_every_capture: true },
	play: { button_threshold: 0.5, cursor_deadzone: 0, scroll_threshold: 0.5, scroll_gain: 1 },
	combine: { name: "play_steps", numbers: {} },
	allowed_features: [],
};

/** One Dexter connection that answers the hold's handshake; `closes` counts close() calls. */
class FakeLink implements DexterLink {
	readonly id: string;
	sent: ClientMessage[] = [];
	closes = 0;
	#onMessage: (message: ServerMessage) => void = () => {};
	#onClose: (code: number, reason: string) => void = () => {};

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
		if (this.closes) throw new Error("the dexter connection is closed");
		this.sent.push(message);
		const answer = (reply: ServerMessage) => queueMicrotask(() => this.#onMessage(reply));
		if (message.type === "config") answer(SERVER_CONFIG);
		else if (message.type === "view") answer({ type: "view_set", capture: { x: 0, y: 0, w: 1280, h: 720 } });
		else if (message.type === "warmup") answer({ type: "warmup_done" });
	}

	async close(): Promise<void> {
		this.closes += 1;
		// The hub's terminate is a round trip: a caller that does not wait for it has not seen the session end.
		await Bun.sleep(20);
		this.#onClose(1000, "closed by the client");
	}
}

async function until(predicate: () => boolean): Promise<void> {
	for (let i = 0; i < 600 && !predicate(); i++) await Bun.sleep(5);
	expect(predicate()).toBe(true);
}

const dexterOpen = DexterSession.open;
const servers: { stop(closeActiveConnections?: boolean): unknown }[] = [];
let controller: LiveController | undefined;
afterEach(async () => {
	await controller?.stop();
	controller = undefined;
	for (const server of servers.splice(0)) server.stop(true);
	DexterSession.open = dexterOpen;
});

/** A bridge call on the real controller; `links` are the Dexter connections ⚡ opened. */
async function bridgeCall({ fastMode = true } = {}) {
	const links: FakeLink[] = [];
	DexterSession.open = async () => {
		const link = new FakeLink(`hub-${links.length + 1}`);
		links.push(link);
		return link as unknown as DexterSession;
	};
	let session: ServerWebSocket<unknown> | undefined;
	let page: ServerWebSocket<unknown> | undefined;
	const pageFrames: Record<string, unknown>[] = [];
	const server = Bun.serve<string | null>({
		port: 0,
		fetch: (request, srv) => (srv.upgrade(request, { data: new URL(request.url).searchParams.get("model") }) ? undefined : new Response("no", { status: 400 })),
		websocket: {
			open(ws) {
				if (ws.data !== "sense-latest:bf16") session = ws;
			},
			message(ws, message) {
				if (ws !== session) return;
				const frame = JSON.parse(String(message));
				if (frame.type === "session.start") ws.send(JSON.stringify({ type: "session.started", session: { id: "sess_stub" } }));
			},
		},
	});
	const pageClosed = Promise.withResolvers<void>();
	const bridge = Bun.serve({
		port: 0,
		fetch: (request, srv) => (srv.upgrade(request, { data: undefined }) ? undefined : new Response("no", { status: 400 })),
		websocket: {
			open(ws) {
				page = ws;
			},
			close() {
				pageClosed.resolve();
			},
			message(_ws, message) {
				if (typeof message === "string") pageFrames.push(JSON.parse(message));
			},
		},
	});
	servers.push(server, bridge);
	const live = new LiveController({ events: { emit() {} }, sendUserMessage: async () => {}, sendMessage() {} } as never, { fastMode });
	controller = live;
	const ctx = { ui: { setStatus() {}, setWidget() {}, notify() {} }, isIdle: () => true };
	await live.start(ctx as never, { apiKey: "stub", baseUrl: `http://127.0.0.1:${server.port}`, source: "env" }, { audio: false, bridge: { url: `ws://127.0.0.1:${bridge.port}` } });
	await until(() => Boolean(page && session));
	/** ⚡ on from the page, until the page hears it and Dexter's connection is ready. */
	const fastOn = async (): Promise<FakeLink> => {
		page?.send(JSON.stringify({ type: "fast", on: true }));
		await until(() => pageFrames.some(frame => frame.type === "fast" && frame.on === true) && (links[0]?.sent.some(m => m.type === "warmup") ?? false));
		return links[0];
	};
	return { live, links, fastOn, pageFrames, pageClosed: pageClosed.promise, page: () => page as ServerWebSocket<unknown>, session: () => session as ServerWebSocket<unknown> };
}

describe("a call's held Dexter session", () => {
	it("is terminated when the caller leaves (the page closes the bridge), and nothing reopens it", async () => {
		const call = await bridgeCall();
		const link = await call.fastOn();
		call.page().close();
		await until(() => link.closes === 1);
		await Bun.sleep(50);
		expect(call.links).toHaveLength(1);
	});

	it("is terminated when the voice session closes", async () => {
		const call = await bridgeCall();
		const link = await call.fastOn();
		call.session().close(1011, "the session failed");
		await until(() => link.closes === 1);
		expect(call.live.active).toBe(false);
	});

	it("is terminated before stop() resolves: omp's session_shutdown, the process ending", async () => {
		const call = await bridgeCall();
		const link = await call.fastOn();
		const stopped = call.live.stop();
		controller = undefined;
		let done = false;
		void stopped.then(() => {
			done = true;
		});
		await Bun.sleep(5);
		expect(link.closes).toBe(1);
		expect(done).toBe(false);
		await stopped;
	});
});

describe("a call without fast mode (the extension's)", () => {
	it("never offers it to the page and cannot turn it on", async () => {
		const call = await bridgeCall({ fastMode: false });
		call.live.setFast(true);
		await call.live.stop();
		await call.pageClosed;
		expect(call.live.fast).toBe(false);
		expect(call.links).toHaveLength(0);
		expect(call.pageFrames.filter(frame => frame.type === "fast")).toEqual([]);
		expect(call.pageFrames.length).toBeGreaterThan(0);
	});
});
