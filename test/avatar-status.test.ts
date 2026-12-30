// bun test test/avatar-status.test.ts: the lines a caller reads while the bot's video queues, starts or stops.
import { describe, expect, it } from "bun:test";

import { avatarEndedStatus, avatarQueuedStatus } from "../src/avatar-video";

describe("avatarQueuedStatus", () => {
	it("names the queue position when the GPU queue reports it", () => {
		expect(avatarQueuedStatus(3, 5)).toBe("Bot video is queued, position 3 of 5…");
	});

	it("never shows a placeholder when the position is unknown", () => {
		expect(avatarQueuedStatus(null, null)).toBe("Bot video is queued…");
		expect(avatarQueuedStatus(2, null)).toBe("Bot video is queued…");
	});
});

describe("avatarEndedStatus", () => {
	it("gives the reason in plain words", () => {
		expect(avatarEndedStatus("no GPU worker was free")).toBe("Bot video stopped: no GPU worker was free");
	});
});
