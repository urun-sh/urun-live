// bun test test/video-paused.test.ts: while AvatarVideo.paused, a call starts no video session.
// The real LiveController on a bridge call, with the voice session, the bridge and the tap faked.
import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

import { AvatarVideo } from "../src/avatar-video";
import { BridgeAudio } from "../src/bridge-audio";
import { LiveConnection } from "../src/connection";
import { LiveController } from "../src/controller";

const VIDEO_LINE = "Avatar video is paused. Voice still works.";
const SHOTS_LINE = "Video shots are paused.";
// Video refuses to start without the tap's installed SDK; a stand-in lets an unpaused call reach the tap.
const sdkDir = path.join(import.meta.dir, "..", "video", "node_modules", "@urun-sh", "openai");
const created = fs.mkdirSync(sdkDir, { recursive: true });
const real = { connect: LiveConnection.connect, open: BridgeAudio.open, start: AvatarVideo.start };
afterAll(() => {
	LiveConnection.connect = real.connect;
	BridgeAudio.open = real.open;
	AvatarVideo.start = real.start;
	if (created) fs.rmSync(created, { recursive: true, force: true });
});

describe("video paused", () => {
	it("starts no video session from the page, the agent or Create mode, and says so", async () => {
		const sent: { type: string; text?: string; botVideo?: string }[] = [];
		let dials = 0;
		let page!: Parameters<typeof BridgeAudio.open>[1];
		LiveConnection.connect = (async () => ({ open: true, sessionId: "live_1", send() {}, close() {} })) as unknown as typeof real.connect;
		BridgeAudio.open = (async (_url: string, handlers: Parameters<typeof BridgeAudio.open>[1]) => {
			page = handlers;
			return { open: true, send: (event: (typeof sent)[number]) => sent.push(event), sendAudio() {}, sendH264: () => true, resetScreen() {}, ackMedia() {}, end() {} };
		}) as unknown as typeof real.open;
		AvatarVideo.start = (() => {
			dials++;
			return { running: true, set() {}, params() {}, stop() {} };
		}) as unknown as typeof real.start;

		const pi = { events: { emit() {} }, sendUserMessage() {} } as unknown as ExtensionAPI;
		const ctx = { model: { provider: "test" }, ui: { setStatus() {}, setWidget() {}, notify() {} }, isIdle: () => true } as unknown as ExtensionContext;
		const controller = new LiveController(pi);
		try {
			await controller.start(ctx, { apiKey: "k", baseUrl: "http://127.0.0.1:1", source: "env" }, { audio: false, bridge: { url: "ws://127.0.0.1:1/bridge" } });

			page.onVideoEnable("bot", true);
			expect(dials).toBe(0);
			expect(sent.findLast(event => event.type === "status")?.text).toBe(VIDEO_LINE);
			expect(sent.findLast(event => event.type === "state")?.botVideo).toBe("off");
			expect(() => controller.setVideo(true)).toThrow(VIDEO_LINE);
			expect(() => controller.setCreate(true, "ad")).toThrow(SHOTS_LINE);
			page.onCreate?.({ type: "create", on: true });
			expect(sent.findLast(event => event.type === "status")?.text).toBe(SHOTS_LINE);
			expect(dials).toBe(0);
			expect(controller.active).toBe(true);
		} finally {
			controller.stop();
		}
	});
});
