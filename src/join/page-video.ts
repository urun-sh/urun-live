/**
 * The room's side of the meeting page's camera and shared screen (the page side is
 * vexa/screen-content.ts; presenting is vexa/screen-share.ts):
 *   • Access units from the call go to the page in arrival order, fire-and-forget; while too many are
 *     unanswered the stream drops to its next keyframe, so the page never falls further behind and the
 *     voice (its own path, never dropped) is never late behind video.
 *   • The call's `state` (botVideo) turns the avatar on and off; `screen` (on) presents and stops, one
 *     change at a time in the order asked, waiting (a bounded time) for the screen's first frame so a
 *     presentation never opens black.
 */
import type { Page } from "playwright-core";

import { AVATAR_ON, enableCamera, SCREEN_ON, TAG_AVATAR, TAG_PCM, TAG_SCREEN, VIDEO_PUSH, virtualCameraScript } from "./vexa/screen-content";
import type { ScreenShare } from "./vexa/screen-share";

/** The room's ask, sent when the call's bridge opens: H.264 video and tagged binary frames. The call
 *  acks with the same frame; a call that does not keep sending untagged PCM. */
export const MEDIA_ASK = JSON.stringify({ type: "media", video: "h264" });

/** Avatar units unanswered by the page past this mean the pipe is behind: drop to the next keyframe. */
const MAX_AVATAR_IN_FLIGHT = 12;
/** The screen at 15 fps: about 2 s behind. */
const MAX_SCREEN_IN_FLIGHT = 30;
const FIRST_SCREEN_FRAME_MS = 5_000;

/** A voice played outside the page (not page-media.ts): how long voice written now waits to be heard. */
export interface VoiceClock {
	waitMs(): number;
}

/** True when the Annex-B access unit `unit` holds an IDR slice (NAL type 5). */
export function isKeyframe(unit: Uint8Array): boolean {
	for (let i = 0; i + 3 < unit.length; i++) {
		if (unit[i] === 0 && unit[i + 1] === 0 && unit[i + 2] === 1 && (unit[i + 3] & 0x1f) === 5) return true;
	}
	return false;
}

export class PageVideo {
	#avatarOn = false;
	#screenOn = false;
	#presenting = false;
	/** Presentation changes one at a time, in the order the call asked. */
	#screenChain: Promise<void> = Promise.resolve();
	readonly #inFlight = { [TAG_AVATAR]: 0, [TAG_SCREEN]: 0 };
	readonly #waitKey = { [TAG_AVATAR]: false, [TAG_SCREEN]: false };
	/** The call acked MEDIA_ASK: its binary frames carry a tag byte from here on. */
	#tagged = false;
	dropped = 0;

	/** `share` null: the meeting has no Present this room can drive; the screen is not shown. */
	constructor(
		private readonly page: Page,
		private readonly share: ScreenShare | null,
		private readonly log: (line: string) => void,
		private readonly voice?: VoiceClock,
	) {}

	/** Installs the page side for a bot called `name` on `target` (the page or its context), after
	 *  page-media.ts's script: it wraps that script's voice queue to time the avatar's lips. */
	static install(target: Pick<Page, "addInitScript">, name: string): Promise<void> {
		return target.addInitScript(virtualCameraScript(name));
	}

	/** Turns the meeting camera on (it shows the card until the avatar runs); never rejects. */
	async startCamera(): Promise<void> {
		const on = await enableCamera(this.page, this.log).catch(() => false);
		this.log(on ? "camera on" : "camera did not turn on; the meeting sees no video from me");
	}

	/** One binary frame from the call: its PCM goes to `voice`, access units to the page. */
	fromCallBinary(message: Uint8Array, voice: (pcm: Uint8Array) => void): void {
		const tag = this.#tagged ? message[0] : TAG_PCM;
		const payload = this.#tagged ? message.subarray(1) : message;
		if (payload.length === 0) return;
		if (tag === TAG_PCM) voice(payload);
		else this.push(tag, payload);
	}

	/** One access unit from the call, tagged TAG_AVATAR or TAG_SCREEN. */
	push(tag: number, unit: Uint8Array): void {
		if (tag !== TAG_AVATAR && tag !== TAG_SCREEN) return;
		const limit = tag === TAG_AVATAR ? MAX_AVATAR_IN_FLIGHT : MAX_SCREEN_IN_FLIGHT;
		if (this.#waitKey[tag] || this.#inFlight[tag] >= limit) {
			if (!isKeyframe(unit) || this.#inFlight[tag] >= limit) {
				this.#waitKey[tag] = true;
				this.dropped++;
				return;
			}
			this.#waitKey[tag] = false;
		}
		const waitMs = tag === TAG_AVATAR && this.voice ? Math.round(this.voice.waitMs()) : 0;
		this.#inFlight[tag]++;
		const done = () => {
			this.#inFlight[tag]--;
		};
		const b64 = Buffer.from(unit.buffer, unit.byteOffset, unit.byteLength).toString("base64");
		this.page.evaluate(`window.${VIDEO_PUSH}(${tag},"${b64}",${waitMs})`).then(done, done);
	}

	/** A JSON frame from the call: the `media` ack, `state` (botVideo) and `screen` (on) matter here. */
	fromCall(frame: Record<string, unknown>): void {
		if (frame.type === "media") {
			this.#tagged = frame.video === "h264";
		} else if (frame.type === "state" && (frame.botVideo === "on" || frame.botVideo === "off")) {
			const on = frame.botVideo === "on";
			if (on === this.#avatarOn) return;
			this.#avatarOn = on;
			this.log(`avatar ${on ? "on" : "off"}`);
			this.page.evaluate(`window.${AVATAR_ON}(${on})`).catch(() => {});
		} else if (frame.type === "screen" && typeof frame.on === "boolean") {
			if (frame.on === this.#screenOn) return;
			this.#screenOn = frame.on;
			this.#screenChain = this.#screenChain.then(() => this.#present()).catch(err => this.log(`presenting failed: ${String(err)}`));
		}
	}

	/** Settles once every presentation change asked so far is done. */
	settled(): Promise<void> {
		return this.#screenChain;
	}

	/** Brings the meeting's presentation to the call's latest screen state. */
	async #present(): Promise<void> {
		const want = this.#screenOn;
		if (want === this.#presenting || !this.share) return;
		if (want) {
			const drawn = await this.page.evaluate<boolean>(`window.${SCREEN_ON}(true, ${FIRST_SCREEN_FRAME_MS})`).catch(() => false);
			if (!this.#screenOn) return;
			if (!drawn) this.log("presenting before the screen's first frame arrived");
			this.#presenting = await this.share.start();
			this.log(this.#presenting ? "presenting the shared screen" : "could not start presenting the shared screen");
		} else {
			await this.share.stop();
			await this.page.evaluate(`window.${SCREEN_ON}(false)`).catch(() => {});
			this.#presenting = false;
			this.log("stopped presenting");
		}
		// The call may have changed its mind while the meeting's UI was being worked.
		if (this.#screenOn !== this.#presenting) await this.#present();
	}
}
