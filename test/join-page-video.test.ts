// bun test test/join-page-video.test.ts: the room's side of the meeting page's camera and screen.
import { describe, expect, it } from "bun:test";

import type { CdpTab } from "../src/join/cdp";
import type { JoinDriver } from "../src/join/driver";
import { isKeyframe, PageVideo, SCREEN_ON, TAG_AVATAR, TAG_SCREEN, VIDEO_PUSH } from "../src/join/page-video";

const AUD = [0, 0, 0, 1, 0x09, 0xf0];
const KEY = Uint8Array.from([...AUD, 0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0, 0, 0, 1, 0x68, 0xce, 0, 0, 1, 0x65, 0x88]);
const DELTA = Uint8Array.from([...AUD, 0, 0, 1, 0x41, 0x9a]);

/** A page that answers each command when told to, and records what it was asked. */
function fakeTab() {
	const pushes: { expression: string; answer(): void }[] = [];
	const evaluated: string[] = [];
	const tab = {
		send(_method: string, params: { expression: string }) {
			const { promise, resolve } = Promise.withResolvers<unknown>();
			pushes.push({ expression: params.expression, answer: () => resolve({}) });
			return promise;
		},
		async evaluate(expression: string) {
			evaluated.push(expression);
			return true;
		},
	};
	return { tab: tab as unknown as CdpTab, pushes, evaluated };
}

/** Lets every pending promise chain run to its end. */
async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
}

function fakeDriver(steps: string[]): JoinDriver {
	return {
		label: "Test",
		hosts: "test",
		match: () => null,
		join: async () => ({ outcome: "admitted", ms: 0 }),
		gone: async () => null,
		leave: async () => {},
		startPresenting: async () => {
			steps.push("start");
			return true;
		},
		stopPresenting: async () => {
			steps.push("stop");
			return true;
		},
	};
}

describe("isKeyframe", () => {
	it("finds the IDR slice behind the delimiter and parameter sets, in 3- and 4-byte start codes", () => {
		expect(isKeyframe(KEY)).toBe(true);
		expect(isKeyframe(DELTA)).toBe(false);
	});
});

describe("PageVideo", () => {
	it("sends each unit to the page in order with its tag", () => {
		const { tab, pushes } = fakeTab();
		const video = new PageVideo(tab, fakeDriver([]), () => {});
		video.push(TAG_AVATAR, KEY);
		video.push(TAG_SCREEN, DELTA);
		video.push(7, KEY);
		expect(pushes.map(push => push.expression)).toEqual([
			`window.${VIDEO_PUSH}(1,${JSON.stringify(Buffer.from(KEY).toString("base64"))})`,
			`window.${VIDEO_PUSH}(2,${JSON.stringify(Buffer.from(DELTA).toString("base64"))})`,
		]);
	});

	it("drops the avatar to its next keyframe while the page is behind, then resumes", async () => {
		const { tab, pushes } = fakeTab();
		const video = new PageVideo(tab, fakeDriver([]), () => {});
		video.push(TAG_AVATAR, KEY);
		for (let i = 0; i < 20; i++) video.push(TAG_AVATAR, DELTA);
		const sent = pushes.length;
		expect(sent).toBeLessThan(21);
		expect(video.dropped).toBe(21 - sent);
		for (const push of pushes) push.answer();
		await settle();
		// Caught up, but a delta after a gap cannot decode: still waiting for a keyframe.
		video.push(TAG_AVATAR, DELTA);
		expect(pushes.length).toBe(sent);
		video.push(TAG_AVATAR, KEY);
		video.push(TAG_AVATAR, DELTA);
		expect(pushes.length).toBe(sent + 2);
	});

	it("presents once the call shares a screen and stops when it stops, in the order asked", async () => {
		const { tab, evaluated } = fakeTab();
		const steps: string[] = [];
		const video = new PageVideo(tab, fakeDriver(steps), () => {});
		video.fromCall({ type: "screen", on: true, title: "Browser", source: "browser" });
		// A title change is not a new share.
		video.fromCall({ type: "screen", on: true, title: "Docs", source: "browser" });
		await settle();
		expect(steps).toEqual(["start"]);
		expect(evaluated).toContain(`window.${SCREEN_ON}(true, 5000)`);
		video.fromCall({ type: "screen", on: false, title: "", source: "browser" });
		video.fromCall({ type: "screen", on: true, title: "Browser", source: "browser" });
		video.fromCall({ type: "screen", on: false, title: "", source: "browser" });
		await settle();
		expect(steps.at(-1)).toBe("stop");
		expect(evaluated.at(-1)).toBe(`window.${SCREEN_ON}(false)`);
	});
});
