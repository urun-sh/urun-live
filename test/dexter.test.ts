// bun test test/dexter.test.ts: Dexter's thin-protocol wire against a stub hub and SFU.
import { afterEach, describe, expect, it } from "bun:test";
import { decode, encode } from "@msgpack/msgpack";
import type { Server, ServerWebSocket } from "bun";

import { DexterSession, decodeMessage, envelopes, MAX_ENVELOPE_BYTES, PROTOCOL_VERSION, type ServerMessage } from "../src/dexter";

type Stream = { name: string; query: URLSearchParams; protocol: string | null };

const SERVER_CONFIG = {
	type: "server_config",
	protocol_version: PROTOCOL_VERSION,
	control_hz: 15,
	image_schedule: { request_stride: 8, images_per_request: 1, image_stride: 8, image_on_every_capture: false },
	play: { button_threshold: 0.5, cursor_deadzone: 0.002, scroll_threshold: 0.5, scroll_gain: 1.0 },
	combine: { name: "replace", numbers: {} },
	allowed_features: ["step_mode"],
	model: "dexter-1-0.8b",
};
const ACTIONS = { type: "actions", session_id: "s1", rows: [[0.5, 0.25, 1, 0, 0]], first_frame_id: 4, read_frame_id: 3, inference_ms: 41.5 };

const servers: Server<Stream>[] = [];
afterEach(() => {
	for (const server of servers.splice(0)) server.stop(true);
});

/**
 * A hub that queues the session for `queued` polls, then runs it with an SFU grant on its own port, or fails it.
 * A `stuck` stream's upgrade never answers: it neither opens nor fails.
 */
function stubHub(queued: number, then: "running" | "failed" = "running", stuck?: string) {
	const calls: { method: string; path: string; auth: string | null; body: unknown }[] = [];
	const streams: Record<string, ServerWebSocket<Stream>> = {};
	/** The streams dialed, and those the client closed. */
	const dialed: string[] = [];
	const closed: string[] = [];
	const up: Uint8Array[] = [];
	let polls = 0;
	let opened = () => {};
	const bothOpen = new Promise<void>(resolve => {
		opened = resolve;
	});
	const server = Bun.serve<Stream>({
		port: 0,
		async fetch(request, srv) {
			const url = new URL(request.url);
			const stream = url.pathname.match(/^\/stream\/hub-1\/(thin_up|thin_down)$/);
			if (stream) {
				dialed.push(stream[1]);
				if (stream[1] === stuck) return new Promise<Response>(() => {});
				const protocol = request.headers.get("sec-websocket-protocol");
				const data: Stream = { name: stream[1], query: url.searchParams, protocol };
				return srv.upgrade(request, { data }) ? undefined : new Response("no", { status: 400 });
			}
			const body = request.method === "POST" ? await request.json().catch(() => null) : null;
			calls.push({ method: request.method, path: url.pathname, auth: request.headers.get("authorization"), body });
			if (url.pathname === "/v1/sessions") return Response.json({ session_id: "hub-1", shape: "gpu" });
			if (url.pathname === "/v1/sessions/hub-1")
				return Response.json(
					++polls <= queued
						? { state: "queued" }
						: then === "failed"
							? { state: "failed", terminal_reason: "no gpu" }
							: { state: "running", sfu_attach: { url: `http://localhost:${srv.port}/sfu`, gen: 7, token: "grant-1" } },
				);
			if (url.pathname === "/v1/sessions/hub-1:terminate") return Response.json({ state: "completed" });
			return new Response("unknown", { status: 404 });
		},
		websocket: {
			open(ws) {
				streams[ws.data.name] = ws;
				if (streams.thin_up && streams.thin_down) opened();
			},
			message(ws, data) {
				if (ws.data.name === "thin_up" && typeof data !== "string") up.push(new Uint8Array(data));
			},
			close(ws) {
				closed.push(ws.data.name);
			},
		},
	});
	servers.push(server);
	const hubUrl = `http://localhost:${server.port}`;
	/** Sends one envelope down `thin_down`. */
	const down = (kind: number, payload: Uint8Array): void => {
		const frame = new Uint8Array(payload.length + 2);
		frame[0] = 0x01;
		frame[1] = kind;
		frame.set(payload, 2);
		streams.thin_down.send(frame);
	};
	return { hubUrl, calls, streams, dialed, closed, up, bothOpen, down };
}

/** Waits for `predicate` over a few event-loop turns. */
async function until(predicate: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !predicate(); i++) await Bun.sleep(5);
	expect(predicate()).toBe(true);
}

describe("DexterSession", () => {
	it("opens a queued dexter session and carries thin messages both ways", async () => {
		const hub = stubHub(1);
		const session = await DexterSession.open({ apiKey: "key-1", hubUrl: hub.hubUrl });
		await hub.bothOpen;
		const received: ServerMessage[] = [];
		session.onMessage(message => received.push(message));

		const create = hub.calls[0];
		expect(create.method).toBe("POST");
		expect(create.auth).toBe("Bearer key-1");
		expect(create.body).toMatchObject({ metadata: { app: "dexter", function: "serve" } });
		expect(hub.calls.filter(c => c.path === "/v1/sessions/hub-1")).toHaveLength(2);
		for (const name of ["thin_up", "thin_down"]) {
			const stream = hub.streams[name].data;
			expect(stream.protocol).toBe("urun-stream-v1");
			expect(Object.fromEntries(stream.query)).toEqual({ gen: "7", token: "grant-1", peer: "client" });
		}

		session.send({ type: "config", protocol_version: PROTOCOL_VERSION, package_version: "urun-live", platform: "linux", features: ["step_mode"] });
		await until(() => hub.up.length === 1);
		expect([...hub.up[0].subarray(0, 2)]).toEqual([0x01, 0x00]);
		expect(decode(hub.up[0].subarray(2))).toEqual({
			type: "config",
			protocol_version: PROTOCOL_VERSION,
			package_version: "urun-live",
			platform: "linux",
			features: ["step_mode"],
		});

		hub.down(0x00, encode(SERVER_CONFIG));
		await until(() => received.length === 1);
		expect(received[0]).toEqual(SERVER_CONFIG as ServerMessage);
		await session.close();
	}, 10_000);

	it("sends a frame past the envelope limit as chunks and rejoins one sent down the same way", async () => {
		const hub = stubHub(0);
		const session = await DexterSession.open({ apiKey: "key-1", hubUrl: hub.hubUrl });
		await hub.bothOpen;
		const received: ServerMessage[] = [];
		session.onMessage(message => received.push(message));

		const frame = new Uint8Array(600_000).map((_, i) => i % 251);
		session.send({ type: "warmup", frame });
		await until(() => hub.up.length === 3);
		expect(hub.up.map(e => [e[1], e.length])).toEqual([
			[0x04, MAX_ENVELOPE_BYTES],
			[0x04, MAX_ENVELOPE_BYTES],
			[0x00, hub.up[2].length],
		]);
		const whole = new Uint8Array(hub.up.reduce((n, e) => n + e.length - 2, 0));
		let offset = 0;
		for (const e of hub.up) {
			whole.set(e.subarray(2), offset);
			offset += e.length - 2;
		}
		expect(decode(whole)).toEqual({ type: "warmup", frame });

		const actions = encode(ACTIONS);
		hub.down(0x04, actions.subarray(0, 10));
		hub.down(0x00, actions.subarray(10));
		await until(() => received.length === 1);
		expect(received[0]).toEqual(ACTIONS as ServerMessage);
		await session.close();
	});

	it("closes with Dexter's own close code and terminates the hub session", async () => {
		const hub = stubHub(0);
		const session = await DexterSession.open({ apiKey: "key-1", hubUrl: hub.hubUrl });
		await hub.bothOpen;
		const closes: [number, string][] = [];
		session.onClose((code, reason) => closes.push([code, reason]));

		hub.down(0x02, new TextEncoder().encode(JSON.stringify({ close: 4410, reason: "session over" })));
		await until(() => closes.length === 1);
		expect(closes).toEqual([[4410, "session over"]]);
		await until(() => hub.calls.some(c => c.path === "/v1/sessions/hub-1:terminate"));
		expect(() => session.send({ type: "keepalive" })).toThrow("closed");
		await session.close();
		expect(hub.calls.filter(c => c.path === "/v1/sessions/hub-1:terminate")).toHaveLength(1);
	});

	it("terminates a session that fails while queued", async () => {
		const hub = stubHub(0, "failed");
		await expect(DexterSession.open({ apiKey: "key-1", hubUrl: hub.hubUrl })).rejects.toThrow("dexter session hub-1 failed: no gpu");
		expect(hub.calls.map(c => c.path)).toContain("/v1/sessions/hub-1:terminate");
	});

	it("terminates the session and closes its streams when stopped while a stream is still opening", async () => {
		const hub = stubHub(0, "running", "thin_down");
		const stop = new AbortController();
		const opening = DexterSession.open({ apiKey: "key-1", hubUrl: hub.hubUrl, signal: stop.signal });
		await until(() => hub.dialed.includes("thin_down"));
		stop.abort();
		await expect(opening).rejects.toThrow("dexter stream thin_down did not open: stopped");
		expect(hub.calls.filter(c => c.path === "/v1/sessions/hub-1:terminate")).toHaveLength(1);
		await until(() => hub.closed.includes("thin_up"));
	});
});

describe("decodeMessage", () => {
	it("refuses what upstream's decoder refuses", () => {
		expect(() => decodeMessage(encode({ ...ACTIONS, first_frame_id: 3 }))).toThrow("is not after read_frame_id");
		expect(() => decodeMessage(encode({ ...ACTIONS, rows: [[0.5, 0.25, 1, 0]] }))).toThrow("5 values");
		expect(() => decodeMessage(encode({ ...ACTIONS, rows: [] }))).toThrow("no rows");
		expect(() => decodeMessage(encode({ ...ACTIONS, step_status: "done" }))).toThrow("unknown step_status");
		expect(() => decodeMessage(encode({ ...ACTIONS, session_id: "a b" }))).toThrow("bad session id");
		expect(() => decodeMessage(encode({ ...SERVER_CONFIG, protocol_version: 105 }))).toThrow("protocol version 105");
		expect(() => decodeMessage(encode({ ...SERVER_CONFIG, allowed_features: ["step_mode", "step_mode"] }))).toThrow("twice");
		expect(() => decodeMessage(encode({ type: "view_set", capture: { x: 0, y: 0, w: 0, h: 10 } }))).toThrow("at least 1");
		expect(() => decodeMessage(encode({ type: "obs" }))).toThrow("unknown thin message type obs");
	});

	it("keeps a single envelope byte-for-byte when it fits", () => {
		const payload = encode({ type: "keepalive" });
		expect(envelopes(payload)).toEqual([new Uint8Array([0x01, 0x00, ...payload])]);
	});
});
