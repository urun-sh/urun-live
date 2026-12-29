// bun test test/: a call in a meeting it joined tells the voice it can leave. Without that the voice says it cannot end
// the call, and nobody in the meeting can ask it out. A stub server stands for the voice-agent and the meeting bridge.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Server } from "bun";

import { LiveController } from "../src/controller";
import { MEETING_INSTRUCTIONS } from "../src/prompts";

type Frame = { type?: string; session?: { instructions?: string } };

describe("a meeting call's instructions", () => {
	const starts: Frame[] = [];
	let server: Server<undefined>;
	const controller = new LiveController({ events: { emit() {} }, sendUserMessage: async () => {}, sendMessage() {} } as never);
	const ctx = { ui: { setStatus() {}, setWidget() {}, notify() {} }, isIdle: () => true };
	const call = (meeting: boolean): Promise<void> =>
		controller.start(ctx as never, { apiKey: "stub", baseUrl: `http://127.0.0.1:${server.port}`, source: "env" }, { audio: false, bridge: { url: `ws://127.0.0.1:${server.port}/bridge`, meeting } });

	beforeAll(() => {
		server = Bun.serve<undefined>({
			port: 0,
			fetch: (request, srv) => (srv.upgrade(request, { data: undefined }) ? undefined : new Response("no", { status: 400 })),
			websocket: {
				message(ws, message) {
					if (typeof message !== "string") return;
					const frame = JSON.parse(message) as Frame;
					if (frame.type !== "session.start") return;
					starts.push(frame);
					ws.send(JSON.stringify({ type: "session.started", session: { id: `sess_${starts.length}` } }));
				},
			},
		});
	});

	afterAll(() => {
		controller.stop();
		server?.stop(true);
	});

	it("are on the session of a meeting call, not on the next ordinary call's", async () => {
		await call(true);
		controller.stop();
		await call(false);
		expect(starts.map(start => start.session?.instructions?.includes(MEETING_INSTRUCTIONS))).toEqual([true, false]);
	});
});
