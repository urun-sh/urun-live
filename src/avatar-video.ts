/**
 * The avatar's video stream: runs `video/ltx-tap.mjs` under node (WebRTC and Opus decoding stay out
 * of omp's process) and turns its stdout into H.264 access units (passed through from LTX), the avatar's voice
 * (PCM16 mono 24 kHz) and runtime events. Its dependencies live in `video/node_modules` (`npm ci
 * --omit=optional` there); without them the voice call works and only video refuses to start.
 */
import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeBaseUrl } from "./config";

export const LTX_MODEL = "ltx-realtime:nvfp4";

const KIND_EVENT = 2;
const KIND_PCM = 3;
const KIND_H264 = 4;
const VIDEO_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "video");
const TAP = path.join(VIDEO_DIR, "ltx-tap.mjs");

/** A play-only token for the avatar's room (short-lived; the tap sends a fresh one at each refresh). */
export interface AvatarViewerGrant {
	url: string;
	token: string;
	gen: number;
	room: string;
}

export type AvatarEvent =
	| { type: "queued"; position: number | null; depth: number | null }
	| { type: "live" }
	| { type: "controls"; controls: Record<string, unknown> }
	| { type: "status"; status: Record<string, unknown> }
	| { type: "viewer"; grant: AvatarViewerGrant; expiresAt: number | null }
	| { type: "ended"; reason: string; failed: boolean };

export interface AvatarVideoHandlers {
	/** One Annex-B H.264 access unit at LTX's own resolution and rate, the first a keyframe. */
	onH264(accessUnit: Uint8Array): void;
	/** One chunk of the avatar's own voice, in step with its frames. */
	onAudio(pcm: Uint8Array): void;
	onEvent(event: AvatarEvent): void;
}

/** Why video cannot start here, or undefined when it can. */
export function avatarVideoProblem(): string | undefined {
	if (!fs.existsSync(path.join(VIDEO_DIR, "node_modules", "@urun-sh", "openai"))) {
		return `avatar video dependencies are not installed (run npm ci --omit=optional in ${VIDEO_DIR})`;
	}
	return undefined;
}

/** The caller's line while the bot's video is not live yet (queued or starting). Says what the caller can do
 * meanwhile: a video machine can take minutes from zero, and voice works now. */
export function avatarWaitingStatus(): string {
	return "Bot video is still starting and may take several minutes. Voice works meanwhile.";
}

/** The caller's line when nothing more urgent is showing: muted first, then the wait for the bot's video, then the mic state. */
export function idleStatusLine(state: { muted: boolean; videoWaiting: boolean; listening: boolean }): string {
	if (state.muted) return "muted";
	if (state.videoWaiting) return avatarWaitingStatus();
	return state.listening ? "listening" : "connected (text mode)";
}

/** The caller's line when the bot's video stopped on its own. The child's reason (`ltx-tap.mjs`, `screen-pub.mjs`,
 * or `avatar video exited (code)`) is technical, so it maps to a plain cause; anything unknown is a generic line. */
export function avatarEndedStatus(reason: string): string {
	return `Bot video stopped: ${plainVideoCause(reason)}. Voice is still on.`;
}

/** The plain cause for a child's ended reason. Matched on the text the child writes; unknown text gets the fallback. */
export function plainVideoCause(reason: string): string {
	if (/queue_timeout|no video machine|no capacity/i.test(reason)) return "no video machine was free";
	if (/media grant/i.test(reason)) return "the video machine did not send its media";
	if (/time limit/i.test(reason)) return "the video session reached its time limit";
	if (/URUN_LTX_KEY|URUN_LTX_URL|dependencies are not installed/.test(reason)) return "video is not set up on this bot";
	return "the video connection was lost";
}

/** `https://inference.urun.sh` -> `wss://inference.urun.sh/v1/realtime`. */
export function realtimeUrl(baseUrl: string): string {
	const url = new URL(`${normalizeBaseUrl(baseUrl)}/v1/realtime`);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	return url.toString();
}

/** Splits the tap's stdout into its frames: 1 byte kind, 4 bytes big-endian length, payload. */
export class FrameReader {
	#buffer: Buffer = Buffer.alloc(0);

	push(chunk: Uint8Array, handlers: AvatarVideoHandlers): void {
		this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : Buffer.from(chunk);
		while (this.#buffer.length >= 5) {
			const length = this.#buffer.readUInt32BE(1);
			if (this.#buffer.length < 5 + length) return;
			const kind = this.#buffer[0];
			const body = this.#buffer.subarray(5, 5 + length);
			this.#buffer = this.#buffer.subarray(5 + length);
			if (kind === KIND_H264) handlers.onH264(body);
			else if (kind === KIND_PCM) handlers.onAudio(body);
			else if (kind === KIND_EVENT) handlers.onEvent(JSON.parse(body.toString("utf8")) as AvatarEvent);
		}
	}
}

export class AvatarVideo {
	/** No video session starts while this is true: the avatar and Create mode answer with their paused line. */
	static paused = true;

	#child: ChildProcess;
	#ended = false;

	private constructor(child: ChildProcess) {
		this.#child = child;
	}

	/** Starts the tap; frames and events arrive on `handlers` until an `ended` event. */
	static start(credentials: { apiKey: string; baseUrl: string }, handlers: AvatarVideoHandlers): AvatarVideo {
		const child = spawn(process.env.URUN_LIVE_NODE || "node", [TAP], {
			cwd: VIDEO_DIR,
			env: {
				...process.env,
				URUN_LTX_KEY: credentials.apiKey,
				URUN_LTX_URL: realtimeUrl(credentials.baseUrl),
				URUN_LTX_MODEL: LTX_MODEL,
			},
			stdio: ["pipe", "pipe", "ignore"],
		});
		const video = new AvatarVideo(child);
		const reader = new FrameReader();
		const end = (reason: string, failed: boolean): void => {
			if (video.#ended) return;
			video.#ended = true;
			handlers.onEvent({ type: "ended", reason, failed });
		};
		child.stdout?.on("data", (chunk: Buffer) => {
			if (video.#ended) return;
			reader.push(chunk, {
				onAudio: handlers.onAudio,
				onH264: handlers.onH264,
				onEvent: event => {
					if (event.type === "ended") end(event.reason, event.failed);
					else handlers.onEvent(event);
				},
			});
		});
		child.stdin?.on("error", () => {});
		child.on("error", error => end(`avatar video could not start: ${error.message}`, true));
		child.on("exit", code => end(`avatar video exited (${code})`, code !== 0));
		return video;
	}

	get running(): boolean {
		return !this.#ended;
	}

	/** Writes `patch` onto the LTX room's `controls` doc. */
	set(patch: Record<string, unknown>): void {
		if (!this.#ended) this.#child.stdin?.write(`${JSON.stringify({ type: "set", patch })}\n`);
	}

	/** Ends the stream; the tap detaches its viewer and closes the pool hold with 1000. */
	stop(): void {
		if (this.#ended) return;
		this.#ended = true;
		this.#child.stdin?.end(`${JSON.stringify({ type: "stop" })}\n`);
		setTimeout(() => this.#child.kill(), 3_000).unref();
	}
}
