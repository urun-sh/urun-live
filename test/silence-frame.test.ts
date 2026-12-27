// bun test test/: each new voice-agent session hears one 100 ms frame of silence right after it starts.
// The hub closes a pooled session that sends no turn within 30 s of attach (urun-sh/hub#1837), and a
// muted call, a meeting bot alone in its meeting, or ⚡'s planner sends no audio of its own. A stub
// session server records what the call sends on each connection; the call has no mic.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Server } from "bun";

import { LiveController } from "../src/controller";
import { SAMPLE_RATE } from "../src/protocol";

type Frame = Record<string, unknown>;
type Socket = { frames: Frame[] };

describe("a new session's silence frame", () => {
	/** Frames the call sent, one list per connection, in connect order. */
	const connections: Frame[][] = [];
	let server: Server<Socket>;
	const controller = new LiveController({ events: { emit() {} }, sendUserMessage: async () => {}, sendMessage() {} } as never);

	const appends = (frames: Frame[] = []): Frame[] => frames.filter(frame => frame.type === "session.input_audio.append");
	/** 100 ms of PCM16 mono silence. */
	const silence = Buffer.alloc((SAMPLE_RATE / 10) * 2).toString("base64");
	// "No more frames" is an absence: nothing to await, so the test gives the socket a real 300 ms to deliver any.
	const QUIET_MS = 300;

	beforeAll(async () => {
		server = Bun.serve<Socket>({
			port: 0,
			fetch: (request, srv) => (srv.upgrade(request, { data: { frames: [] } }) ? undefined : new Response("no", { status: 400 })),
			websocket: {
				open(ws) {
					connections.push(ws.data.frames);
				},
				message(ws, message) {
					const frame = JSON.parse(String(message)) as Frame;
					ws.data.frames.push(frame);
					if (frame.type === "session.start") ws.send(JSON.stringify({ type: "session.started", session: { id: `sess_${connections.length}` } }));
				},
			},
		});
		const ctx = { ui: { setStatus() {}, setWidget() {}, notify() {} }, isIdle: () => true };
		await controller.start(ctx as never, { apiKey: "stub", baseUrl: `http://127.0.0.1:${server.port}`, source: "env" }, { audio: false });
	});

	afterAll(() => {
		controller.stop();
		server?.stop(true);
	});

	it("the first session hears exactly one 100 ms frame of zeros after session.start, and no more while no audio arrives", async () => {
		await Bun.sleep(QUIET_MS);
		expect(connections).toHaveLength(1);
		expect(connections[0]?.[0]?.type).toBe("session.start");
		expect(appends(connections[0]).map(frame => frame.audio)).toEqual([silence]);
	});

	it("a session switch (a voice change) sends the new session exactly one such frame, and the old one no more", async () => {
		await controller.setVoice("Cole");
		await Bun.sleep(QUIET_MS);
		expect(connections).toHaveLength(2);
		expect(appends(connections[0])).toHaveLength(1);
		expect(connections[1]?.[0]?.type).toBe("session.start");
		expect(appends(connections[1]).map(frame => frame.audio)).toEqual([silence]);
	});
});
