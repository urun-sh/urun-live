// bun test test/join-page-video.test.ts: the room's side of the meeting page's camera and screen.
import { describe, expect, it } from "bun:test";
import type { Page } from "playwright-core";

import { isKeyframe, PageVideo } from "../src/join/page-video";
import type { ScreenShare } from "../src/join/vexa/screen-share";

const AUD = [0, 0, 0, 1, 0x09, 0xf0];
const KEY = Uint8Array.from([...AUD, 0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0, 0, 0, 1, 0x68, 0xce, 0, 0, 1, 0x65, 0x88]);
const DELTA = Uint8Array.from([...AUD, 0, 0, 1, 0x41, 0x9a]);

/** A page recording every expression; while `hold` is set evaluate answers only on `answer()`, else at once with true. */
function fakePage() {
	const calls: string[] = [];
	const pending: ((value: unknown) => void)[] = [];
	const state = { hold: true };
	const page = {
		evaluate(expression: string) {
			calls.push(expression);
			if (!state.hold) return Promise.resolve(true);
			const { promise, resolve } = Promise.withResolvers<unknown>();
			pending.push(resolve);
			return promise;
		},
	};
	const answer = (value: unknown = undefined) => {
		for (const resolve of pending.splice(0)) resolve(value);
	};
	return { page: page as unknown as Page, calls, answer, state };
}

function fakeShare(steps: string[]): ScreenShare {
	return {
		start: async () => {
			steps.push("start");
			return true;
		},
		stop: async () => {
			steps.push("stop");
			return true;
		},
	};
}

const quiet = () => {};

describe("isKeyframe", () => {
	it("finds the IDR slice behind the delimiter and parameter sets, in 3- and 4-byte start codes", () => {
		expect(isKeyframe(KEY)).toBe(true);
		expect(isKeyframe(DELTA)).toBe(false);
	});
});

describe("PageVideo.push", () => {
	it("sends each unit in order with its tag, and the outside voice's wait with avatar units only", () => {
		const { page, calls } = fakePage();
		const video = new PageVideo(page, null, quiet, { waitMs: () => 150 });
		video.push(1, KEY);
		video.push(2, KEY);
		video.push(0, DELTA);
		expect(calls).toHaveLength(2);
		expect(calls[0]).toStartWith("window.__urunJoinVideo(1,");
		expect(calls[0]).toEndWith(",150)");
		expect(calls[1]).toStartWith("window.__urunJoinVideo(2,");
		expect(calls[1]).toEndWith(",0)");
	});

	it("drops the avatar to its next keyframe while the page is 12 units behind, and resumes there", async () => {
		const { page, calls, answer } = fakePage();
		const video = new PageVideo(page, null, quiet);
		for (let i = 0; i < 12; i++) video.push(1, i ? DELTA : KEY);
		video.push(1, DELTA);
		expect(calls).toHaveLength(12);
		expect(video.dropped).toBe(1);
		answer();
		await Promise.resolve();
		video.push(1, DELTA);
		expect(calls).toHaveLength(12);
		video.push(1, KEY);
		expect(calls).toHaveLength(13);
	});
});

describe("PageVideo.fromCallBinary", () => {
	it("passes untagged PCM to the voice until the call acks the media ask, then splits by tag", () => {
		const { page, calls } = fakePage();
		const video = new PageVideo(page, null, quiet);
		const voice: number[][] = [];
		const hear = (pcm: Uint8Array) => voice.push([...pcm]);
		video.fromCallBinary(Uint8Array.from([1, 2, 3]), hear);
		video.fromCall({ type: "media", video: "h264" });
		video.fromCallBinary(Uint8Array.from([0, 4, 5]), hear);
		video.fromCallBinary(Uint8Array.from([1, ...KEY]), hear);
		video.fromCallBinary(Uint8Array.from([2, ...KEY]), hear);
		video.fromCallBinary(Uint8Array.from([0]), hear);
		expect(voice).toEqual([
			[1, 2, 3],
			[4, 5],
		]);
		expect(calls.map(c => c.slice(0, 25))).toEqual(["window.__urunJoinVideo(1,", "window.__urunJoinVideo(2,"]);
	});
});

describe("PageVideo.fromCall", () => {
	it("follows botVideo once per change", () => {
		const { page, calls } = fakePage();
		const video = new PageVideo(page, null, quiet);
		video.fromCall({ type: "state", mic: "on", camera: "off", botVideo: "on" });
		video.fromCall({ type: "state", mic: "off", camera: "off", botVideo: "on" });
		video.fromCall({ type: "state", mic: "on", camera: "off", botVideo: "off" });
		expect(calls).toEqual(["window.__urunJoinAvatar(true)", "window.__urunJoinAvatar(false)"]);
	});

	it("waits for the screen's first frame before presenting, and a change of mind meanwhile never presents", async () => {
		const { page, calls, answer } = fakePage();
		const steps: string[] = [];
		const video = new PageVideo(page, fakeShare(steps), quiet);
		video.fromCall({ type: "screen", on: true });
		await Promise.resolve();
		expect(calls).toEqual(["window.__urunJoinScreen(true, 5000)"]);
		video.fromCall({ type: "screen", on: false });
		video.fromCall({ type: "screen", on: true });
		video.fromCall({ type: "screen", on: false });
		answer(true);
		await video.settled();
		expect(steps).toEqual([]);
	});

	it("presents on screen on, and on screen off stops presenting before the page ends the shared tracks", async () => {
		const { page, calls, state } = fakePage();
		state.hold = false;
		const steps: string[] = [];
		const video = new PageVideo(page, fakeShare(steps), quiet);
		video.fromCall({ type: "screen", on: true, title: "Docs", source: "window" });
		await video.settled();
		expect(steps).toEqual(["start"]);
		video.fromCall({ type: "screen", on: false });
		await video.settled();
		expect(steps).toEqual(["start", "stop"]);
		expect(calls.at(-1)).toBe("window.__urunJoinScreen(false)");
	});
});
