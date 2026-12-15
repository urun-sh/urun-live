// bun test test/dexter-held.test.ts: ⚡ fast mode's held Dexter session and its gesture player against a stub hub.
import { afterEach, describe, expect, it } from "bun:test";
import { decode, encode } from "@msgpack/msgpack";
import type { Server, ServerWebSocket } from "bun";

import { PROTOCOL_VERSION, type Row } from "../src/dexter";
import { type DexterScreen, HeldDexter, type PointerCommand } from "../src/dexter-held";

type Stream = { id: string; name: "thin_up" | "thin_down" };
type Up = Record<string, unknown> & { type: string };

const SERVER_CONFIG = {
	type: "server_config",
	protocol_version: PROTOCOL_VERSION,
	control_hz: 30,
	image_schedule: { request_stride: 4, images_per_request: 1, image_stride: 1, image_on_every_capture: true },
	play: { button_threshold: 0.5, cursor_deadzone: 0, scroll_threshold: 0.5, scroll_gain: 1 },
	combine: { name: "play_steps", numbers: {} },
	allowed_features: [],
	model: "dexter-stub",
};

const servers: Server<Stream>[] = [];
afterEach(() => {
	for (const server of servers.splice(0)) server.stop(true);
});

/**
 * A hub that runs each new session at once (hub-1, hub-2, ...) and plays Dexter on its thin streams:
 * config gets server_config, view gets view_set of the whole display, warmup gets warmup_done, and
 * each obs that asks gets the next of `answers`' rows.
 */
function stubHub(answers: Row[][] = []) {
	const created: string[] = [];
	const terminated: string[] = [];
	const up: Record<string, Up[]> = {};
	const streams: Record<string, Partial<Record<Stream["name"], ServerWebSocket<Stream>>>> = {};
	const server = Bun.serve<Stream>({
		port: 0,
		fetch(request, srv) {
			const url = new URL(request.url);
			const stream = url.pathname.match(/^\/stream\/(hub-\d+)\/(thin_up|thin_down)$/);
			if (stream) return srv.upgrade(request, { data: { id: stream[1], name: stream[2] as Stream["name"] } }) ? undefined : new Response("no", { status: 400 });
			if (url.pathname === "/v1/sessions") {
				const id = `hub-${created.length + 1}`;
				created.push(id);
				up[id] = [];
				return Response.json({ session_id: id, shape: "gpu" });
			}
			const session = url.pathname.match(/^\/v1\/sessions\/(hub-\d+)(:terminate)?$/);
			if (session?.[2]) {
				terminated.push(session[1]);
				return Response.json({ state: "completed" });
			}
			if (session) return Response.json({ state: "running", sfu_attach: { url: `http://localhost:${srv.port}/sfu`, gen: 1, token: "grant" } });
			return new Response("unknown", { status: 404 });
		},
		websocket: {
			open(ws) {
				(streams[ws.data.id] ??= {})[ws.data.name] = ws;
			},
			message(ws, data) {
				if (ws.data.name !== "thin_up" || typeof data === "string") return;
				const message = decode(new Uint8Array(data).subarray(2)) as Up;
				up[ws.data.id].push(message);
				const reply = answer(message);
				if (!reply) return;
				const payload = encode(reply);
				const frame = new Uint8Array(payload.length + 2);
				frame.set([0x01, 0x00]);
				frame.set(payload, 2);
				streams[ws.data.id].thin_down?.send(frame);
			},
		},
	});
	const answer = (message: Up): Record<string, unknown> | undefined => {
		switch (message.type) {
			case "config":
				return SERVER_CONFIG;
			case "view":
				return { type: "view_set", capture: message.display };
			case "warmup":
				return { type: "warmup_done" };
			case "session_end":
				return { type: "session_ended", session_id: message.session_id };
			case "obs": {
				const rows = message.request ? answers.shift() : undefined;
				const frame = message.frame_id as number;
				return rows && { type: "actions", session_id: message.session_id, rows, first_frame_id: frame + 1, read_frame_id: frame, inference_ms: 40, step_status: "none" };
			}
			default:
				return undefined;
		}
	};
	servers.push(server);
	return { hubUrl: `http://localhost:${server.port}`, created, terminated, up, streams };
}

/** Waits for `predicate` over a few event-loop turns. */
async function until(predicate: () => boolean, ms = 2_000): Promise<void> {
	for (const end = Date.now() + ms; Date.now() < end && !predicate(); ) await Bun.sleep(5);
	expect(predicate()).toBe(true);
}

const count = (messages: Up[] | undefined, type: string): number => (messages ?? []).filter(m => m.type === type).length;

describe("HeldDexter", () => {
	it("opens at start, keeps the session alive, opens a new one when it drops and terminates it on close", async () => {
		const hub = stubHub();
		const lines: string[] = [];
		const held = new HeldDexter({ apiKey: "key-1", hubUrl: hub.hubUrl, keepaliveMs: 40, reopenMs: [0, 50], log: line => lines.push(line) });
		held.start();

		await until(() => held.sessionId === "hub-1");
		expect(hub.up["hub-1"][0]).toEqual({ type: "config", protocol_version: PROTOCOL_VERSION, package_version: "urun-live", platform: "linux", features: [] });
		await until(() => count(hub.up["hub-1"], "keepalive") >= 2);

		// The GameServer ends the session on its own: a new one opens at once and the old one is terminated.
		hub.streams["hub-1"].thin_down?.close(1001, "session ended on this GameServer");
		await until(() => held.sessionId === "hub-2");
		expect(hub.terminated).toContain("hub-1");
		expect(lines.some(line => line.includes("hub-1 ended (1001 session ended on this GameServer)"))).toBe(true);
		await until(() => count(hub.up["hub-2"], "keepalive") >= 1);

		await held.close();
		expect(held.sessionId).toBeUndefined();
		expect(hub.terminated).toEqual(["hub-1", "hub-2"]);
		const beats = count(hub.up["hub-2"], "keepalive");
		// Nothing to await for "nothing more happens": wait out three keepalive periods and the reopen back-off on the real sockets.
		await Bun.sleep(150);
		expect(hub.created).toEqual(["hub-1", "hub-2"]);
		expect(count(hub.up["hub-2"], "keepalive")).toBe(beats);
	});

	it("plays a gesture's rows as pointer input until its release, then ends the gesture's session", async () => {
		// Move to (0.25, 0.5), press there, drag to (0.75, 0.5) and release.
		const rows: Row[] = [
			[0.25, 0.5, 0, 0, 0],
			[0.25, 0.5, 1, 0, 0],
			[0.5, 0.5, 1, 0, 0],
			[0.75, 0.5, 1, 0, 0],
			[0.9, 0.9, 0, 0, 0],
		];
		const hub = stubHub([rows]);
		const held = new HeldDexter({ apiKey: "key-1", hubUrl: hub.hubUrl });
		const commands: PointerCommand[] = [];
		const screen: DexterScreen = {
			display: { x: 0, y: 0, w: 200, h: 100 },
			frame: async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
			pointer: async command => {
				commands.push(command);
			},
			close() {},
		};
		held.start();
		try {
			const end = await held.play(screen, 'Drag the "a" icon onto "b"', new AbortController().signal);

			// The gesture starts by hovering at the view's centre, the state its first frame reports.
			expect(commands[0]).toEqual({ x: 100, y: 50, left: false, right: false, scroll: 0 });
			// A late frame without input is skipped, so the first move may be; the drag and its release are not.
			expect(commands.filter(c => c.left || c === commands.at(-1)).map(({ x, y, left }) => [x, y, left])).toEqual([
				[50, 50, true],
				[100, 50, true],
				[150, 50, true],
				// The release lands where the drag was, not where its row points.
				[150, 50, false],
			]);
			expect(end).toMatchObject({ moves: commands.length - 1, inferenceMs: [40] });
			expect(end.pressMs).toBeDefined();
			expect(end.roundTripMs).toHaveLength(1);

			const sent = hub.up["hub-1"];
			expect(sent.map(m => m.type).slice(0, 5)).toEqual(["config", "view", "warmup", "session_begin", "instruction"]);
			expect(sent[4]).toMatchObject({ text: 'Drag the "a" icon onto "b"', frame_id: 0 });
			const obs = sent.filter(m => m.type === "obs");
			expect(obs[0]).toMatchObject({ frame_id: 0, request: true, state: [0.5, 0.5, 0, 0, 0] });
			await until(() => count(hub.up["hub-1"], "session_end") === 1);
			expect(hub.up["hub-1"].find(m => m.type === "session_end")?.session_id).toBe(sent[3].session_id);
		} finally {
			await held.close();
		}
		expect(hub.terminated).toEqual(["hub-1"]);
	});
});
