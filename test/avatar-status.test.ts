// bun test test/avatar-status.test.ts: the lines a caller reads while the bot's video waits, or stops.
import { describe, expect, it } from "bun:test";

import { avatarEndedStatus, avatarWaitingStatus, idleStatusLine } from "../src/avatar-video";

describe("avatarWaitingStatus", () => {
	it("says video is still starting, may take minutes, and voice works meanwhile", () => {
		expect(avatarWaitingStatus()).toBe("Bot video is still starting and may take several minutes. Voice works meanwhile.");
	});
});

describe("avatarEndedStatus", () => {
	it("names no video machine as the plain cause when the queue gave up", () => {
		expect(avatarEndedStatus("the LTX realtime socket closed (close 4000: queue_timeout)")).toBe(
			"Bot video stopped: no video machine was free. Voice is still on.",
		);
	});

	it("names a missing media grant", () => {
		expect(avatarEndedStatus("the LTX runtime sent no media grant (session.media)")).toBe(
			"Bot video stopped: the video machine did not send its media. Voice is still on.",
		);
	});

	it("names the session time limit", () => {
		expect(avatarEndedStatus("the LTX session reached its time limit")).toBe(
			"Bot video stopped: the video session reached its time limit. Voice is still on.",
		);
	});

	it("names missing configuration", () => {
		expect(avatarEndedStatus("URUN_LTX_KEY and URUN_LTX_URL are required")).toBe(
			"Bot video stopped: video is not set up on this bot. Voice is still on.",
		);
	});

	it("falls back to a generic cause for a child exit it does not know", () => {
		expect(avatarEndedStatus("avatar video exited (1)")).toBe(
			"Bot video stopped: the video connection was lost. Voice is still on.",
		);
	});

	it("never shows the child's own text to the caller", () => {
		expect(avatarEndedStatus("avatar video exited (1)")).not.toContain("exited");
	});
});

describe("idleStatusLine", () => {
	it("shows muted over the video wait", () => {
		expect(idleStatusLine({ muted: true, videoWaiting: true, listening: true })).toBe("muted");
	});

	it("keeps the video wait line while the caller can talk, so a turn's status does not drop it", () => {
		expect(idleStatusLine({ muted: false, videoWaiting: true, listening: true })).toBe(avatarWaitingStatus());
	});

	it("shows the mic state once the video is live", () => {
		expect(idleStatusLine({ muted: false, videoWaiting: false, listening: true })).toBe("listening");
	});

	it("shows text mode when there is no mic and no wait", () => {
		expect(idleStatusLine({ muted: false, videoWaiting: false, listening: false })).toBe("connected (text mode)");
	});
});
