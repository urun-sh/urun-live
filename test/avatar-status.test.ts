// bun test test/avatar-status.test.ts: the lines a caller reads while the bot's video waits, or stops.
import { describe, expect, it } from "bun:test";

import { avatarEndedStatus, avatarWaitingStatus } from "../src/avatar-video";

describe("avatarWaitingStatus", () => {
	it("says video is still starting, may take minutes, and voice works meanwhile", () => {
		expect(avatarWaitingStatus()).toBe("Bot video is still starting and may take several minutes. Voice works meanwhile.");
	});
});

describe("avatarEndedStatus", () => {
	it("says the video stopped and voice is on, in plain words", () => {
		expect(avatarEndedStatus()).toBe("Bot video stopped. Voice is still on.");
	});
});
